#!/usr/bin/env python3
"""Retain one repair backup per conversation or explicitly clear the backup root."""

import contextlib
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import uuid

try:
    import fcntl
except ImportError:
    fcntl = None


BACKUP_NAME = re.compile(r"(\.pending-)?(\d{8}T\d{6}(?:\.\d{1,6})?Z)-([0-9a-f-]{36})")
BACKUP_FILES = {"original-rollout.jsonl", "sanitized-rollout.jsonl", "session_index.jsonl", "report.json"}


def managed_file(name):
    return (name in BACKUP_FILES
            or re.fullmatch(r"(?:original|sanitized)-segment-[0-9]{4}\.jsonl", name)
            or re.fullmatch(r"(?:state|thread_history)_[A-Za-z0-9_-]+\.sqlite(?:-(?:journal|wal|shm))?", name)
            or re.fullmatch(r"report-[0-9a-f]{32}\.tmp", name))


class CleanupError(RuntimeError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def keep_count(value):
    if type(value) is not int or value != 1:
        raise CleanupError("invalid-policy", "每个会话固定最多保留一份修复备份。")
    return value


def sha(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def metadata(info):
    return [info.st_dev, info.st_ino, info.st_mode, info.st_size, info.st_mtime_ns, info.st_ctime_ns]


def backup_root(codex_home):
    root = Path(codex_home) / "backups/history-repair"
    for part in [root.parent, root]:
        try:
            info = part.lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISDIR(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
            raise CleanupError("unsafe-root", "修复备份路径不是普通目录，停止清理。")
    return root


def inspect_entry(path):
    if os.name == "nt":
        import windows_io
        return windows_io.inspect_entry(path)
    entry = {"name": path.name, "bytes": 0, "threadId": None, "threadName": "", "createdAt": "",
             "action": "keep", "reason": "unrecognized", "_files": []}
    info = path.lstat()
    signature = [metadata(info)]
    match = BACKUP_NAME.fullmatch(path.name)
    if not match:
        entry["fingerprint"] = sha(signature)
        return entry
    try:
        identifier = str(uuid.UUID(match[3]))
        if identifier != match[3]:
            raise ValueError()
        fmt = "%Y%m%dT%H%M%S.%fZ" if "." in match[2] else "%Y%m%dT%H%M%SZ"
        created = datetime.strptime(match[2], fmt).replace(tzinfo=timezone.utc)
    except ValueError:
        entry["fingerprint"] = sha(signature)
        return entry
    entry.update(threadId=identifier, createdAt=created.isoformat())
    entry["_staging"] = bool(match[1])
    if not stat.S_ISDIR(info.st_mode):
        entry["fingerprint"] = sha(signature)
        return entry
    allowed = True
    for file in sorted(path.iterdir()):
        details = file.lstat()
        signature.append([file.name, metadata(details)])
        if not stat.S_ISREG(details.st_mode):
            allowed = False
            continue
        entry["bytes"] += details.st_size
        if not managed_file(file.name):
            allowed = False
        entry["_files"].append([file.name, metadata(details)])
    entry["fingerprint"] = sha(signature)
    if not allowed:
        entry["reason"] = "unexpected-files"
        return entry
    entry["_managed"] = True
    names = {item[0] for item in entry["_files"]}
    if not {"report.json", "original-rollout.jsonl", "sanitized-rollout.jsonl"} <= names:
        entry["reason"] = "incomplete"
        return entry
    report_path = path / "report.json"
    if report_path.stat().st_size > 65536:
        entry["_managed"] = entry["_staging"]
        entry["reason"] = "invalid-report"
        return entry
    descriptor = os.open(report_path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    with os.fdopen(descriptor, "rb") as stream:
        report_bytes = stream.read(65537)
    entry["fingerprint"] = sha([signature, hashlib.sha256(report_bytes).hexdigest()])
    try:
        report = json.loads(report_bytes)
        if not isinstance(report, dict) or report.get("thread_id") != identifier:
            raise ValueError()
    except (ValueError, UnicodeError):
        entry["_managed"] = entry["_staging"]
        entry["reason"] = "invalid-report"
        return entry
    entry["threadName"] = str(report.get("name") or "")[:128]
    entry["_valid"] = True
    entry["reason"] = "retention"
    return entry


def inventory(codex_home, keep=1):
    keep_count(keep)
    root = backup_root(codex_home)
    entries = []
    root_identity = None
    if root.exists():
        root_identity = [root.stat().st_dev, root.stat().st_ino]
        for path in sorted(root.iterdir(), reverse=True):
            try:
                entries.append(inspect_entry(path))
            except (OSError, ValueError):
                match = BACKUP_NAME.fullmatch(path.name)
                entries.append({"name": path.name, "bytes": 0, "threadId": match[3] if match else None, "threadName": "",
                                "createdAt": "", "action": "keep", "reason": "unreadable", "fingerprint": None})
    groups = {}
    for entry in entries:
        if entry.get("_managed"):
            groups.setdefault(entry["threadId"], []).append(entry)
    for group in groups.values():
        group.sort(key=lambda item: item["createdAt"], reverse=True)
        # A complete backup is usable even if applying or verifying it failed.
        retained = next((item for item in group if item.get("_valid") and not item["_staging"]), group[0])
        for entry in group:
            entry.update(action="keep" if entry is retained else "delete",
                         reason="latest" if entry is retained and entry.get("_valid") else "incomplete" if entry is retained else "older")
    candidates = [{"name": entry["name"], "fingerprint": entry["fingerprint"]}
                  for entry in entries if entry["action"] == "delete"]
    snapshot = sha([keep, root_identity, [{key: entry.get(key) for key in
                    ["name", "fingerprint", "action", "reason"]} for entry in entries]])
    return {"root": str(root), "keepPerSession": keep, "snapshot": snapshot, "entries": entries,
            "candidates": candidates, "totalCount": len(entries), "totalBytes": sum(e["bytes"] for e in entries),
            "deleteCount": len(candidates), "deleteBytes": sum(e["bytes"] for e in entries if e["action"] == "delete"),
            "protectedCount": len(entries) - len(candidates)}


def public_plan(plan):
    return {**plan, "entries": [{key: value for key, value in entry.items() if not key.startswith("_")}
                                for entry in plan["entries"]]}


@contextlib.contextmanager
def cleanup_lock(root):
    if os.name == "nt":
        import windows_io
        with contextlib.ExitStack() as stack:
            windows_io.scope(stack, root.parent.parent)
            with windows_io.lock_file(root.parent / ".history-repair-cleanup.lock"):
                yield
        return
    if fcntl is None or not hasattr(os, "O_NOFOLLOW"):
        raise CleanupError("unsupported", "备份删除仅支持远程 Linux。")
    descriptor = os.open(root.parent / ".history-repair-cleanup.lock", os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise CleanupError("busy", "另一项备份清理正在执行，请稍后重试。")
        yield
    finally:
        os.close(descriptor)


def ensure_root(codex_home):
    root = backup_root(codex_home)
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    backup_root(codex_home)
    os.chmod(root, 0o700)
    return root


def sync_directory(path):
    if os.name == "posix":
        descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)


def remove_backup(root_descriptor, entry):
    descriptor = os.open(entry["name"], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root_descriptor)
    removed_bytes = 0
    try:
        try:
            names = sorted(os.listdir(descriptor))
            expected = {name: details for name, details in entry["_files"]}
            if names != sorted(expected) or any(metadata(os.stat(name, dir_fd=descriptor, follow_symlinks=False)) != expected[name] for name in names):
                raise CleanupError("changed", "备份在预览后发生变化，请重新预览。")
            for name in names:
                os.unlink(name, dir_fd=descriptor)
                removed_bytes += expected[name][3]
        finally:
            os.close(descriptor)
        os.rmdir(entry["name"], dir_fd=root_descriptor)
    except (OSError, CleanupError) as error:
        error.removed_bytes = removed_bytes
        raise
    return removed_bytes


def remove_entries(root, entries):
    if os.name == "nt":
        import windows_io
        return windows_io.remove_entries(root, entries)
    deleted, errors, removed_bytes = [], [], 0
    descriptor = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for entry in entries:
            try:
                removed_bytes += remove_backup(descriptor, entry)
                deleted.append(entry["name"])
            except (OSError, CleanupError) as error:
                removed_bytes += getattr(error, "removed_bytes", 0)
                errors.append({"name": entry["name"], "error": str(error)})
                break
        os.fsync(descriptor)
    finally:
        os.close(descriptor)
    return {"deleted": deleted, "deletedCount": len(deleted), "deletedBytes": removed_bytes, "errors": errors}


def enforce_single_locked(codex_home, thread_id, preserve=None):
    """Caller holds cleanup_lock through backup creation, repair and verification."""
    plan = inventory(codex_home)
    group = [entry for entry in plan["entries"] if entry.get("threadId") == thread_id]
    if any(not entry.get("_managed") for entry in group):
        raise CleanupError("unsafe-backup", "该会话包含无法安全识别的备份；未开始修复，请查看备份管理中的异常目录。")
    if preserve is not None and not any(entry["name"] == preserve and entry.get("_valid") for entry in group):
        raise CleanupError("incomplete", "新备份未完整写入，停止修复。")
    entries = [entry for entry in group if (entry["name"] != preserve if preserve else entry["action"] == "delete")]
    result = remove_entries(Path(plan["root"]), entries) if entries else {"deleted": [], "deletedCount": 0, "deletedBytes": 0, "errors": []}
    if result["errors"]:
        raise CleanupError("rotation-failed", "旧备份替换未完成，未写入历史：" + result["errors"][0]["error"])
    return result


def discard_pending(root, path):
    entry = inspect_entry(path)
    if not entry.get("_staging") or not entry.get("_managed"):
        raise CleanupError("unsafe-backup", "未能安全识别本次未完成备份，停止清理。")
    result = remove_entries(root, [entry])
    if result["errors"]:
        raise CleanupError("rotation-failed", "未完成备份清理失败：" + result["errors"][0]["error"])


def prune(codex_home, keep=1, snapshot=None, candidates=None, automatic=False):
    root = backup_root(codex_home)
    keep_count(keep)
    if not root.exists():
        if candidates:
            raise CleanupError("changed", "备份目录已变化，请重新预览。")
        return {"deleted": [], "deletedCount": 0, "deletedBytes": 0, "remainingCount": 0, "remainingBytes": 0, "errors": []}
    with cleanup_lock(root):
        plan = inventory(codex_home, keep)
        if not automatic and (snapshot != plan["snapshot"] or candidates != plan["candidates"]):
            raise CleanupError("changed", "备份在预览后发生变化，未开始删除；请重新预览。")
        result = remove_entries(root, [entry for entry in plan["entries"] if entry["action"] == "delete"])
        remaining = inventory(codex_home, keep)
        return {**result,
                "remainingCount": remaining["totalCount"], "remainingBytes": remaining["totalBytes"]}


def require_tree_support():
    if fcntl is None or not all(hasattr(os, name) for name in ["O_NOFOLLOW", "O_DIRECTORY", "O_PATH"]):
        raise CleanupError("unsupported", "清空备份仅支持远程 Linux。")


def mount_id(descriptor):
    for line in Path(f"/proc/self/fdinfo/{descriptor}").read_text().splitlines():
        if line.startswith("mnt_id:"):
            return int(line.split(":", 1)[1])
    raise CleanupError("unsupported", "无法确认备份目录的挂载边界，停止清空。")


def file_digest(parent_descriptor, name, expected, expected_mount):
    descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent_descriptor)
    try:
        if metadata(os.fstat(descriptor)) != expected:
            raise CleanupError("changed", "备份文件在统计时发生变化，请重新预览。")
        if mount_id(descriptor) != expected_mount:
            raise CleanupError("unsafe-tree", "备份目录包含挂载点，停止清空。")
        digest = hashlib.sha256()
        while True:
            chunk = os.read(descriptor, 1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
        if metadata(os.fstat(descriptor)) != expected:
            raise CleanupError("changed", "备份文件在统计时发生变化，请重新预览。")
        return digest.hexdigest()
    finally:
        os.close(descriptor)


def scan_tree_entry(parent_descriptor, name, root_device, root_mount, depth=0):
    if depth > 64:
        raise CleanupError("unsafe-tree", "备份目录层级过深，停止清空。")
    details = os.stat(name, dir_fd=parent_descriptor, follow_symlinks=False)
    node = {"name": name, "metadata": metadata(details), "bytes": 0, "fileCount": 0, "linkCount": 0}
    if stat.S_ISLNK(details.st_mode):
        node.update(kind="symlink", linkCount=1)
    elif stat.S_ISREG(details.st_mode):
        if details.st_dev != root_device:
            raise CleanupError("unsafe-tree", "备份目录包含其他文件系统的挂载点，停止清空。")
        node.update(kind="file", bytes=details.st_size, fileCount=1, mountId=root_mount,
                    contentHash=file_digest(parent_descriptor, name, node["metadata"], root_mount))
    elif stat.S_ISDIR(details.st_mode):
        if details.st_dev != root_device:
            raise CleanupError("unsafe-tree", "备份目录包含其他文件系统的挂载点，停止清空。")
        node.update(kind="directory", children=[])
        descriptor = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_descriptor)
        try:
            node["mountId"] = mount_id(descriptor)
            if node["mountId"] != root_mount:
                raise CleanupError("unsafe-tree", "备份目录包含挂载点，停止清空。")
            if metadata(os.fstat(descriptor)) != node["metadata"]:
                raise CleanupError("changed", "备份目录在统计时发生变化，请重新预览。")
            node["children"] = [scan_tree_entry(descriptor, child, root_device, root_mount, depth + 1)
                                for child in sorted(os.listdir(descriptor))]
            for key in ["bytes", "fileCount", "linkCount"]:
                node[key] = sum(child[key] for child in node["children"])
            if metadata(os.fstat(descriptor)) != node["metadata"]:
                raise CleanupError("changed", "备份目录在统计时发生变化，请重新预览。")
        finally:
            os.close(descriptor)
    else:
        raise CleanupError("unsafe-tree", "备份目录包含特殊文件，无法安全清空。")
    if metadata(os.stat(name, dir_fd=parent_descriptor, follow_symlinks=False)) != node["metadata"]:
        raise CleanupError("changed", "备份目录在统计时发生变化，请重新预览。")
    return node


def clear_all_inventory(codex_home):
    """Read every entry under the fixed backup root without following links."""
    if os.name == "nt":
        import windows_io
        return windows_io.clear_all_inventory(codex_home)
    require_tree_support()
    root = backup_root(codex_home)
    root_metadata, root_mount, trees = None, None, []
    if root.exists():
        descriptor = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            root_metadata = metadata(os.fstat(descriptor))
            root_mount = mount_id(descriptor)
            trees = [scan_tree_entry(descriptor, name, root_metadata[0], root_mount) for name in sorted(os.listdir(descriptor))]
            if metadata(os.fstat(descriptor)) != root_metadata or metadata(root.lstat()) != root_metadata:
                raise CleanupError("changed", "备份目录在统计时发生变化，请重新预览。")
        finally:
            os.close(descriptor)
    return {"root": str(root), "ready": True, "snapshot": sha(["clear-all-v1", root_metadata, root_mount, trees]),
            "entries": [{key: node[key] for key in ["name", "kind", "bytes", "fileCount", "linkCount"]} for node in trees],
            "totalCount": len(trees), "totalBytes": sum(node["bytes"] for node in trees),
            "fileCount": sum(node["fileCount"] for node in trees), "linkCount": sum(node["linkCount"] for node in trees),
            "_root_metadata": root_metadata, "_root_mount": root_mount, "_trees": trees}


def remove_tree_entry(parent_descriptor, node, result, check_scope):
    """Delete only the scanned entry, using pinned directory descriptors."""
    check_scope()
    name = node["name"]
    if metadata(os.stat(name, dir_fd=parent_descriptor, follow_symlinks=False)) != node["metadata"]:
        raise CleanupError("changed", "备份在预览后发生变化，清空已停止，请重新预览。")
    if node["kind"] == "directory":
        descriptor = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_descriptor)
        try:
            if (metadata(os.fstat(descriptor)) != node["metadata"] or mount_id(descriptor) != node["mountId"]
                    or sorted(os.listdir(descriptor)) != [child["name"] for child in node["children"]]):
                raise CleanupError("changed", "备份在预览后发生变化，清空已停止，请重新预览。")
            def check_directory():
                check_scope()
                if metadata(os.stat(name, dir_fd=parent_descriptor, follow_symlinks=False))[:3] != node["metadata"][:3]:
                    raise CleanupError("changed", "备份目录在清空时发生变化，清空已停止。")

            for child in node["children"]:
                remove_tree_entry(descriptor, child, result, check_directory)
            # Child removals change directory timestamps; the directory identity must stay the same.
            if os.listdir(descriptor) or metadata(os.stat(name, dir_fd=parent_descriptor, follow_symlinks=False))[:3] != node["metadata"][:3]:
                raise CleanupError("changed", "备份在清空时发生变化，请重新预览。")
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
        check_scope()
        os.rmdir(name, dir_fd=parent_descriptor)
    else:
        if node["kind"] == "file":
            if file_digest(parent_descriptor, name, node["metadata"], node["mountId"]) != node["contentHash"]:
                raise CleanupError("changed", "备份文件在清空时发生变化，清空已停止。")
        else:
            descriptor = os.open(name, os.O_PATH | os.O_NOFOLLOW, dir_fd=parent_descriptor)
            try:
                if metadata(os.fstat(descriptor)) != node["metadata"]:
                    raise CleanupError("changed", "备份链接在清空时发生变化，清空已停止。")
            finally:
                os.close(descriptor)
        check_scope()
        os.unlink(name, dir_fd=parent_descriptor)
        result["deletedBytes"] += node["bytes"]
        result["deletedFiles"] += node["fileCount"]
        result["deletedLinks"] += node["linkCount"]


def clear_all(codex_home, snapshot):
    if os.name == "nt":
        import windows_io
        return windows_io.clear_all(codex_home, snapshot)
    require_tree_support()
    root = backup_root(codex_home)
    result = {"deleted": [], "deletedCount": 0, "deletedBytes": 0, "deletedFiles": 0, "deletedLinks": 0, "errors": []}
    if not root.exists():
        if clear_all_inventory(codex_home)["snapshot"] != snapshot:
            raise CleanupError("changed", "备份目录在预览后发生变化，未开始清空，请重新预览。")
        return {**result, "remainingCount": 0, "remainingBytes": 0, "complete": True}
    with cleanup_lock(root):
        plan = clear_all_inventory(codex_home)
        if not isinstance(snapshot, str) or snapshot != plan["snapshot"]:
            raise CleanupError("changed", "备份在预览后发生变化，未开始清空，请重新预览。")
        descriptor = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            if metadata(os.fstat(descriptor)) != plan["_root_metadata"] or mount_id(descriptor) != plan["_root_mount"]:
                raise CleanupError("changed", "备份目录在预览后发生变化，未开始清空，请重新预览。")

            def check_root():
                backup_root(codex_home)
                if metadata(root.lstat())[:3] != plan["_root_metadata"][:3]:
                    raise CleanupError("changed", "备份目录在清空时发生变化，清空已停止。")

            for node in plan["_trees"]:
                try:
                    remove_tree_entry(descriptor, node, result, check_root)
                    result["deleted"].append(node["name"])
                    result["deletedCount"] += 1
                except (OSError, CleanupError) as error:
                    result["errors"].append({"name": node["name"], "error": str(error)})
                    break
            try:
                check_root()
                os.fsync(descriptor)
            except (OSError, CleanupError) as error:
                result["errors"].append({"name": root.name, "error": str(error)})
        finally:
            os.close(descriptor)
        try:
            remaining = clear_all_inventory(codex_home)
            result.update(remainingCount=remaining["totalCount"], remainingBytes=remaining["totalBytes"])
        except (OSError, CleanupError) as error:
            result.update(remainingCount=None, remainingBytes=None)
            result["errors"].append({"name": root.name, "error": str(error)})
        return {**result, "complete": not result["errors"] and result["remainingCount"] == 0}


def main():
    if sys.version_info < (3, 7):
        raise RuntimeError("Python 3.7 or newer is required")
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--codex-home", type=Path, default=Path.home() / ".codex")
    home = parser.parse_args().codex_home.expanduser().resolve()
    request = json.load(sys.stdin)
    home_hash = hashlib.sha256(str(home).encode("utf-8")).hexdigest()
    if request.get("expectedHome") and request["expectedHome"] != home_hash:
        raise CleanupError("changed-home", "备份目录在预览后发生变化，请重新预览。")
    keep = keep_count(request.get("keepPerSession", 1))
    action = request.get("action")
    if action == "preview":
        data = public_plan(inventory(home, keep))
        try:
            data["clearAll"] = {key: value for key, value in clear_all_inventory(home).items() if not key.startswith("_")}
        except (OSError, CleanupError) as error:
            data["clearAll"] = {"ready": False, "error": str(error)}
    elif action in {"prune", "auto"}:
        data = prune(home, keep, request.get("snapshot"), request.get("candidates"), automatic=action == "auto")
    elif action == "clear":
        data = clear_all(home, request.get("snapshot"))
    else:
        raise CleanupError("invalid-action", "未知备份操作。")
    errors = data.get("errors") or []
    data["codexHomeHash"] = home_hash
    print(json.dumps({"ok": not errors, "data": data, "error": errors[0]["error"] if errors else None}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (Exception, KeyboardInterrupt) as error:
        print(json.dumps({"ok": False, "code": getattr(error, "code", "failed"), "error": str(error)}, ensure_ascii=False))
        sys.exit(1)
