"""Windows handles for repair locks and bounded backup deletion (Python 3.7+)."""

import contextlib
import ctypes
from ctypes import wintypes
import hashlib
import json
import os
from pathlib import Path


REPARSE = 0x400
DIRECTORY = 0x10
kernel = ctypes.WinDLL("kernel32", use_last_error=True)


class FileInfo(ctypes.Structure):
    _fields_ = [("attributes", wintypes.DWORD), ("created", wintypes.FILETIME),
                ("accessed", wintypes.FILETIME), ("written", wintypes.FILETIME),
                ("volume", wintypes.DWORD), ("sizeHigh", wintypes.DWORD),
                ("sizeLow", wintypes.DWORD), ("links", wintypes.DWORD),
                ("indexHigh", wintypes.DWORD), ("indexLow", wintypes.DWORD)]


class Overlapped(ctypes.Structure):
    _fields_ = [("internal", ctypes.c_size_t), ("internalHigh", ctypes.c_size_t),
                ("offset", wintypes.DWORD), ("offsetHigh", wintypes.DWORD),
                ("event", wintypes.HANDLE)]


kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
                               wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
kernel.CreateFileW.restype = wintypes.HANDLE
kernel.GetFileInformationByHandle.argtypes = [wintypes.HANDLE, ctypes.POINTER(FileInfo)]
kernel.GetFileInformationByHandle.restype = wintypes.BOOL
kernel.CloseHandle.argtypes = [wintypes.HANDLE]
kernel.CloseHandle.restype = wintypes.BOOL
kernel.ReadFile.argtypes = [wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD,
                            ctypes.POINTER(wintypes.DWORD), wintypes.LPVOID]
kernel.ReadFile.restype = wintypes.BOOL
kernel.SetFilePointerEx.argtypes = [wintypes.HANDLE, ctypes.c_longlong, wintypes.LPVOID, wintypes.DWORD]
kernel.SetFilePointerEx.restype = wintypes.BOOL
kernel.SetFileInformationByHandle.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD]
kernel.SetFileInformationByHandle.restype = wintypes.BOOL
kernel.LockFileEx.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.DWORD,
                              wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(Overlapped)]
kernel.LockFileEx.restype = wintypes.BOOL
kernel.ReplaceFileW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.LPCWSTR,
                                wintypes.DWORD, wintypes.LPVOID, wintypes.LPVOID]
kernel.ReplaceFileW.restype = wintypes.BOOL


def checked(ok):
    if not ok:
        raise ctypes.WinError(ctypes.get_last_error())


def native_path(path):
    value = str(Path(path).absolute())
    return value if value.startswith("\\\\?\\") else "\\\\?\\UNC\\" + value[2:] if value.startswith("\\\\") else "\\\\?\\" + value


def replace_file(source, candidate):
    # ReplaceFile preserves the original Windows DACL and file attributes.
    checked(kernel.ReplaceFileW(native_path(source), native_path(candidate), None, 0, None, None))


class Pin:
    """Never follow reparse points; deny writes and renames until the handle closes."""
    def __init__(self, path, delete=False, lock=False):
        self.path = Path(path)
        self.handle = None
        # exists() follows the junction before we even open the no-follow handle.
        try:
            attributes = self.path.lstat().st_file_attributes
        except FileNotFoundError:
            if not lock:
                raise
            attributes = 0  # OPEN_ALWAYS may create the lock file below.
        access = 0x80 if attributes & (DIRECTORY | REPARSE) else 0x80000000
        if delete:
            access |= 0x10000
        if lock:
            access = 0x80000000 | 0x40000000
        # A lock file permits other lock attempts; all other pins deny write/delete sharing.
        handle = kernel.CreateFileW(native_path(path), access, 3 if lock else 1, None,
                                    4 if lock else 3, 0x02200000, None)
        if handle == wintypes.HANDLE(-1).value:
            checked(False)
        self.handle = handle
        try:
            if lock:
                if self.info()[2] & (DIRECTORY | REPARSE):
                    raise RuntimeError("锁文件不是普通文件，停止操作。")
                overlap = Overlapped()
                checked(kernel.LockFileEx(self.handle, 3, 0, 0xffffffff, 0xffffffff, ctypes.byref(overlap)))
        except BaseException:
            self.close()
            raise

    def info(self):
        details = FileInfo()
        checked(kernel.GetFileInformationByHandle(self.handle, ctypes.byref(details)))
        return [details.volume, details.indexHigh << 32 | details.indexLow, details.attributes,
                details.sizeHigh << 32 | details.sizeLow,
                details.written.dwHighDateTime << 32 | details.written.dwLowDateTime,
                details.created.dwHighDateTime << 32 | details.created.dwLowDateTime]

    def chunks(self):
        checked(kernel.SetFilePointerEx(self.handle, 0, None, 0))
        buffer = ctypes.create_string_buffer(1024 * 1024)
        count = wintypes.DWORD()
        while True:
            checked(kernel.ReadFile(self.handle, buffer, len(buffer), ctypes.byref(count), None))
            if not count.value:
                return
            yield buffer.raw[:count.value]

    def read(self):
        return b"".join(self.chunks())

    def delete(self):
        disposition = wintypes.BOOL(True)
        checked(kernel.SetFileInformationByHandle(self.handle, 4, ctypes.byref(disposition), ctypes.sizeof(disposition)))
        self.close()

    def close(self):
        if self.handle is not None:
            kernel.CloseHandle(self.handle)
            self.handle = None

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()


@contextlib.contextmanager
def lock_file(path):
    try:
        pin = Pin(path, lock=True)
    except OSError as error:
        if error.winerror in {32, 33}:
            raise RuntimeError("会话或修复备份正在被其他进程使用，请先关闭对应 Codex 客户端后重试。")
        raise
    with pin:
        yield


def pin_directory(stack, path):
    pin = stack.enter_context(Pin(path))
    if pin.info()[2] & REPARSE or not pin.info()[2] & DIRECTORY:
        raise RuntimeError("目录包含重解析点或路径不是普通目录，停止操作。")
    return pin


def scope(stack, home):
    import backups
    root = backups.backup_root(home)
    # Pinned ancestors cannot be replaced by junctions while child names are used.
    for path in [Path(home), root.parent, root]:
        if path.exists():
            pin_directory(stack, path)
    return root


def scan_node(path, stack, pins, delete=False, depth=0):
    if depth > 64 or len(pins) >= 50000:
        raise RuntimeError("备份目录过大或层级过深，停止清理。")
    pin = stack.enter_context(Pin(path, delete=delete))
    pins[str(path)] = pin
    info = pin.info()
    node = {"name": path.name, "metadata": info, "bytes": 0, "fileCount": 0, "linkCount": 0}
    if info[2] & REPARSE:
        node.update(kind="symlink", linkCount=1)
    elif info[2] & DIRECTORY:
        node.update(kind="directory", children=[scan_node(path / name, stack, pins, delete, depth + 1)
                                                for name in sorted(os.listdir(str(path)))])
        for key in ["bytes", "fileCount", "linkCount"]:
            node[key] = sum(child[key] for child in node["children"])
    else:
        digest = hashlib.sha256()
        for chunk in pin.chunks():
            digest.update(chunk)
        node.update(kind="file", bytes=info[3], fileCount=1, contentHash=digest.hexdigest())
    if pin.info() != info:
        raise RuntimeError("备份在统计时发生变化，请重新预览。")
    return node


def tree_plan(home, stack, delete=False):
    import backups
    root = scope(stack, home)
    pins, trees, identity = {}, [], None
    if root.exists():
        root_pin = stack.enter_context(Pin(root))
        identity = root_pin.info()
        trees = [scan_node(root / name, stack, pins, delete) for name in sorted(os.listdir(str(root)))]
        if root_pin.info() != identity:
            raise RuntimeError("备份目录在统计时发生变化，请重新预览。")
    plan = {"root": str(root), "ready": True, "snapshot": backups.sha(["clear-all-windows-v1", identity, trees]),
            "entries": [{key: node[key] for key in ["name", "kind", "bytes", "fileCount", "linkCount"]} for node in trees],
            "totalCount": len(trees), "totalBytes": sum(node["bytes"] for node in trees),
            "fileCount": sum(node["fileCount"] for node in trees), "linkCount": sum(node["linkCount"] for node in trees)}
    return plan, trees, pins


def clear_all_inventory(home):
    with contextlib.ExitStack() as stack:
        return tree_plan(home, stack)[0]


def inspect_entry(path):
    import backups
    from datetime import datetime, timezone
    import re
    import uuid
    entry = {"name": path.name, "bytes": 0, "threadId": None, "threadName": "", "createdAt": "",
             "action": "keep", "reason": "unrecognized", "_files": []}
    with contextlib.ExitStack() as stack:
        pins = {}
        tree = scan_node(path, stack, pins)
        entry.update(fingerprint=backups.sha(tree), _win_tree=tree)
        match = backups.BACKUP_NAME.fullmatch(path.name)
        if not match:
            return entry
        try:
            identifier = str(uuid.UUID(match[3]))
            if identifier != match[3]:
                return entry
            fmt = "%Y%m%dT%H%M%S.%fZ" if "." in match[2] else "%Y%m%dT%H%M%SZ"
            entry.update(threadId=identifier, createdAt=datetime.strptime(match[2], fmt).replace(tzinfo=timezone.utc).isoformat(),
                         _staging=bool(match[1]))
        except ValueError:
            return entry
        if tree["kind"] != "directory":
            return entry
        children = tree["children"]
        entry["bytes"] = tree["bytes"]
        if any(child["kind"] != "file" or not backups.managed_file(child["name"]) for child in children):
            entry["reason"] = "unexpected-files"
            return entry
        entry["_managed"] = True
        if not {"report.json", "original-rollout.jsonl", "sanitized-rollout.jsonl"} <= {child["name"] for child in children}:
            entry["reason"] = "incomplete"
            return entry
        try:
            report_pin = pins[str(path / "report.json")]
            if report_pin.info()[3] > 65536:
                raise ValueError()
            report = json.loads(report_pin.read())
            if not isinstance(report, dict) or report.get("thread_id") != identifier:
                raise ValueError()
        except (ValueError, UnicodeError):
            entry.update(_managed=entry["_staging"], reason="invalid-report")
            return entry
        entry.update(threadName=str(report.get("name") or "")[:128], _valid=True, reason="retention")
        return entry


def delete_node(path, node, pins, result):
    pin = pins[str(path)]
    if pin.info() != node["metadata"]:
        raise RuntimeError("备份在清理时发生变化，已停止。")
    if node["kind"] == "directory":
        if sorted(os.listdir(str(path))) != [child["name"] for child in node["children"]]:
            raise RuntimeError("备份在清理时增加了文件，已停止。")
        for child in node["children"]:
            delete_node(path / child["name"], child, pins, result)
        if os.listdir(str(path)):
            raise RuntimeError("备份目录仍有文件，已停止。")
    pin.delete()
    if node["kind"] != "directory":
        result["deletedBytes"] += node["bytes"]
        result["deletedFiles"] += node["fileCount"]
        result["deletedLinks"] += node["linkCount"]


def empty_result():
    return {"deleted": [], "deletedCount": 0, "deletedBytes": 0, "deletedFiles": 0, "deletedLinks": 0, "errors": []}


def remove_entries(root, entries):
    import backups
    result = empty_result()
    with contextlib.ExitStack() as stack:
        scope(stack, root.parent.parent)
        for entry in entries:
            try:
                with contextlib.ExitStack() as files:
                    pins = {}
                    node = scan_node(root / entry["name"], files, pins, delete=True)
                    if backups.sha(node) != entry["fingerprint"]:
                        raise RuntimeError("备份在预览后发生变化，请重新预览。")
                    delete_node(root / entry["name"], node, pins, result)
                    result["deleted"].append(entry["name"])
                    result["deletedCount"] += 1
            except (OSError, RuntimeError) as error:
                result["errors"].append({"name": entry["name"], "error": str(error)})
                break
    return result


def clear_all(home, snapshot):
    import backups
    root = backups.backup_root(home)
    result = empty_result()
    if not root.exists():
        if clear_all_inventory(home)["snapshot"] != snapshot:
            raise backups.CleanupError("changed", "备份目录已变化，请重新预览。")
        return {**result, "remainingCount": 0, "remainingBytes": 0, "complete": True}
    with backups.cleanup_lock(root):
        with contextlib.ExitStack() as stack:
            plan, trees, pins = tree_plan(home, stack, delete=True)
            if plan["snapshot"] != snapshot:
                raise backups.CleanupError("changed", "备份在预览后发生变化，未开始清空，请重新预览。")
            for node in trees:
                try:
                    delete_node(root / node["name"], node, pins, result)
                    result["deleted"].append(node["name"])
                    result["deletedCount"] += 1
                except (OSError, RuntimeError) as error:
                    result["errors"].append({"name": node["name"], "error": str(error)})
                    break
        try:
            remaining = clear_all_inventory(home)
            result.update(remainingCount=remaining["totalCount"], remainingBytes=remaining["totalBytes"])
        except (OSError, RuntimeError) as error:
            result.update(remainingCount=None, remainingBytes=None)
            result["errors"].append({"name": root.name, "error": str(error)})
    return {**result, "complete": not result["errors"] and result["remainingCount"] == 0}
