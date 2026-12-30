#!/usr/bin/env python3
"""Local Windows Codex history repair. Inspection never starts Codex or a model."""

import contextlib
import json
import os
from pathlib import Path
import queue
import shutil
import subprocess
import sys
import threading
import uuid

import backups
import repair
import discovery


def active_path(home, value):
    path = Path(value).expanduser()
    if not path.is_absolute():
        path = home / path
    return repair.scoped_history_path(home, path)


def locate(home, identifier):
    return active_path(home, discovery.locate(home, identifier))


def sessions(home):
    return discovery.sessions(home)


# Shared metadata parsing is identical for local and remote targets.
index_rows = discovery.index_rows
database_rows = discovery.database_rows
names = discovery.names
resolve = discovery.resolve


def find_binary():
    explicit = os.environ.get("MAGPIE_CODEX_EXE")
    if explicit:
        path = Path(explicit).expanduser()
        if not path.is_file() or path.suffix.lower() != ".exe":
            raise RuntimeError("MAGPIE_CODEX_EXE 需指向本机 Codex 可执行文件。")
        return path.resolve()
    command = shutil.which("codex.exe")
    if command:
        return Path(command)
    local = Path(os.environ.get("LOCALAPPDATA", str(Path.home() / "AppData/Local")))
    candidates = list((local / "OpenAI/Codex/bin").glob("*/codex.exe"))
    for root in [Path.home() / ".vscode/extensions", Path.home() / ".vscode-insiders/extensions"]:
        candidates.extend(root.glob("openai.chatgpt-*/bin/windows-*/codex.exe"))
    return max(candidates, key=lambda item: item.stat().st_mtime_ns) if candidates else None


def clients(exclude=()):
    # Only process metadata is returned, never command lines, environment or credentials.
    script = """$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$rows = @(Get-CimInstance Win32_Process -Filter \"Name = 'codex.exe' OR Name = 'codex-cli.exe'\" | ForEach-Object {
  [PSCustomObject]@{ pid = [int]$_.ProcessId; executable = [string]$_.ExecutablePath }
})
ConvertTo-Json -InputObject $rows -Compress
"""
    result = subprocess.run(["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if result.returncode:
        raise RuntimeError("无法确认本机 Codex 进程状态，停止写入；请检查 Windows 进程查询权限。")
    parsed = json.loads(result.stdout.decode("utf-8-sig"))
    return [{"pid": row["pid"], "client": "vscode" if ".vscode" in row["executable"].lower() else "codex"}
            for row in parsed if row["pid"] not in exclude]


def require_closed(exclude=()):
    running = clients(exclude)
    if running:
        pids = ", ".join(str(row["pid"]) for row in running)
        raise RuntimeError("本地 Codex 客户端仍在运行（PID " + pids + "）。请先结束任务和后台终端，退出 Codex 桌面版、CLI 及 VS Code 的 Codex 扩展，再点修复；不会自动结束这些进程。")


class StdioRpc:
    """Own a short-lived app-server. Only explicit verification may call thread/sample."""
    def __init__(self, home, binary, timeout=30):
        self.timeout, self.identifier = timeout, 0
        self.messages = queue.Queue()
        self.process = subprocess.Popen([str(binary), "app-server", "--listen", "stdio://",
                                         "-c", "analytics.enabled=false"],
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                        env=dict(os.environ, CODEX_HOME=str(home)),
                                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        self.stderr = b""
        def read():
            try:
                for line in self.process.stdout:
                    self.messages.put(json.loads(line))
            except (OSError, ValueError) as error:
                self.messages.put(error)
            finally:
                self.messages.put(EOFError("Codex 本地服务已关闭。"))
        def drain():
            while True:
                chunk = self.process.stderr.read(4096)
                if not chunk:
                    return
                self.stderr = (self.stderr + chunk)[-4096:]
        threading.Thread(target=read, daemon=True).start()
        threading.Thread(target=drain, daemon=True).start()
        try:
            self.call("initialize", {"clientInfo": {"name": "magpie_history_repair", "version": "1.0"},
                                     "capabilities": {"experimentalApi": True}})
            self.send({"method": "initialized", "params": {}})
        except BaseException:
            self.close()
            raise

    def send(self, value):
        self.process.stdin.write((json.dumps(value, ensure_ascii=False) + "\n").encode("utf-8"))
        self.process.stdin.flush()

    def call(self, method, params):
        if method not in {"initialize", "thread/resume", "thread/read", "thread/loaded/list",
                          "thread/backgroundTerminals/list", "thread/turns/list", "thread/sample"}:
            raise RuntimeError("修复工具拒绝调用未知 Codex 方法。")
        self.identifier += 1
        self.send({"id": self.identifier, "method": method, "params": params})
        import time
        deadline = time.monotonic() + self.timeout
        while True:
            try:
                row = self.messages.get(timeout=max(0, deadline - time.monotonic()))
            except queue.Empty:
                raise RuntimeError("本地 Codex 服务请求超时。")
            if isinstance(row, BaseException):
                raise row
            if "method" in row:
                if "id" in row:
                    self.send({"id": row["id"], "error": {"code": -32601, "message": "Repair does not run tools or approvals"}})
                continue
            if row.get("id") == self.identifier:
                if "error" in row:
                    raise RuntimeError(json.dumps(row["error"], ensure_ascii=False))
                return row.get("result", {})

    def close(self):
        try:
            self.process.stdin.close()
            self.process.wait(timeout=5)
        except (OSError, subprocess.TimeoutExpired):
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)
        finally:
            self.process.stdout.close()
            self.process.stderr.close()

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()


def report_for(home, supplied):
    identifier = resolve(home, supplied)
    source = locate(home, identifier)
    history = repair.HistoryPlan(home, source, identifier)
    report = {"thread_id": identifier, "name": names(home).get(identifier, {}).get("name", ""), "counts": history.counts,
              "source_sha256": history.fingerprint("original"), "candidate_sha256": history.fingerprint("candidate"),
              "all_readable_text_preserved": True, "tool_records_preserved": True,
              "compaction_ciphertexts_preserved": True, "all_ciphertexts_preserved": False,
              "mode": "combined", "applied": False, "verification": "not_requested", "target": "local",
              "archived": discovery.archived(home, identifier, source),
              **history.report_fields()}
    return source, history.original, history.candidate, report, history


def apply(home, source, original, candidate, report, verify=False, expected_config=None, history=None):
    require_closed()
    if verify and not find_binary():
        raise RuntimeError("未找到本地 Codex，无法通过原会话验证；请安装 Codex 或取消 API 验证。")
    with backups.cleanup_lock(backups.ensure_root(home)):
        return apply_locked(home, source, original, candidate, report, verify, expected_config, history)


def apply_locked(home, source, original, candidate, report, verify=False, expected_config=None, history=None):
    import windows_io
    require_closed()
    binary = find_binary()
    if verify and not binary:
        raise RuntimeError("未找到本地 Codex，无法通过原会话验证；请安装 Codex 或取消 API 验证。")
    lock_dir = home / "thread-writer-locks"
    lock_dir.mkdir(mode=0o700, exist_ok=True)
    destination = None
    temporary = None
    with contextlib.ExitStack() as stack:
        windows_io.pin_directory(stack, home)
        windows_io.pin_directory(stack, lock_dir)
        # Lock the same entire byte range used by native Windows Codex writers.
        for identifier in sorted(history.lock_ids if history is not None else {report["thread_id"]}):
            stack.enter_context(windows_io.lock_file(lock_dir / (identifier + ".lock")))
        segments = history.segments if history is not None else [{"path": source, "original": original, "candidate": candidate}]
        directories = set()
        for segment in segments:
            for directory in reversed(segment["path"].parents):
                if (directory != home and home in directory.parents and directory not in directories):
                    windows_io.pin_directory(stack, directory)
                    directories.add(directory)
        config = home / "config.toml"
        config_pin = stack.enter_context(windows_io.Pin(config)) if config.exists() else None
        config_before = config_pin.read() if config_pin else None
        if repair.digest(config_before or b"") != expected_config:
            raise RuntimeError("中转配置在检查后发生变化，停止写入，请重新检查。")
        pins = {segment["path"]: stack.enter_context(windows_io.Pin(segment["path"])) for segment in segments}
        if locate(home, report["thread_id"]) != source or any(pins[segment["path"]].read() != segment["original"] for segment in segments):
            raise RuntimeError("会话在检查后发生变化或切换了文件，停止写入，请重新检查。")
        require_closed()
        try:
            destination = repair.backup_data(home, source, original, candidate, report, locked=True, history=history)
            require_closed()
            if locate(home, report["thread_id"]) != source or any(pins[segment["path"]].read() != segment["original"] for segment in segments):
                raise RuntimeError("会话在备份后发生变化，停止写入，请重新检查。")
            if (config.read_bytes() if not config_pin and config.exists() else config_before) != config_before:
                raise RuntimeError("中转配置在备份后发生变化，停止写入，请重新检查。")
            changed = [segment for segment in segments if segment["original"] != segment["candidate"]]
            applied_files = []
            for segment in changed:
                target = segment["path"]
                require_closed()
                temporary = target.with_name(target.name + ".repair-" + uuid.uuid4().hex)
                repair.private_write(temporary, segment["candidate"])
                if pins[target].read() != segment["original"]:
                    raise RuntimeError("会话分段在备份后发生变化，停止后续写入，请重新检查。")
                pins[target].close()
                windows_io.replace_file(target, temporary)
                temporary = None
                applied_files.append(repair.history_path_label(home, target))
                report.update(applied=True, configuration_unchanged=True, reload_required=True,
                              applied_files=applied_files, partial_apply=len(applied_files) != len(changed))
                repair.save_report(destination, report)
        except BaseException as error:
            report["error"] = str(error)
            if destination:
                repair.save_report(destination, report)
            raise
        finally:
            if temporary and temporary.exists():
                temporary.unlink()
    # Release writer and config handles before asking a fresh app-server to reload.
    try:
        if binary and not report.get("archived"):
            require_closed()
            with StdioRpc(home, binary, timeout=55 if verify else 30) as rpc:
                resumed = rpc.call("thread/resume", {"threadId": report["thread_id"], "excludeTurns": True})["thread"]
                if resumed["id"] != report["thread_id"]:
                    raise RuntimeError("本地重新加载后的会话 ID 不匹配。")
                report.update(resumed_thread_id=resumed["id"], resumed_status=resumed["status"], reload_required=False)
                if verify:
                    require_closed(exclude=(rpc.process.pid,))
                    report["verification"] = "pending"
                    repair.save_report(destination, report)
                    repair.require_idle(rpc)
                    turns = rpc.call("thread/turns/list", {"threadId": report["thread_id"], "limit": 1, "sortDirection": "desc"}).get("data", [])
                    if not turns or not turns[0].get("id") or turns[0].get("status") not in {"completed", "failed", "interrupted"}:
                        raise RuntimeError("无法确认已结束的最后一轮，未发送验证请求。")
                    result = rpc.call("thread/sample", {"threadId": report["thread_id"], "expectedTurnId": turns[0]["id"],
                                      "effort": "low", "prompt": "Connection-repair diagnostic only. Reply exactly OK. Do not continue the project task. Do not call tools."})
                    if (result.get("text") or "").strip() != "OK":
                        raise RuntimeError("原会话验证未返回预期的 OK。")
                    report.update(validation={"text": "OK"}, verification="passed")
        report["configuration_unchanged"] = (config.read_bytes() if config.exists() else None) == config_before
        if not report["configuration_unchanged"]:
            raise RuntimeError("重新加载期间配置发生变化，请查看当前 Codex 配置。")
        repair.save_report(destination, report)
    except BaseException as error:
        report["error"] = str(error)
        if report["verification"] == "pending":
            report["verification"] = "failed"
        repair.save_report(destination, report)
        raise


def main():
    if sys.version_info < (3, 7):
        raise RuntimeError("Python 3.7 or newer is required")
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--codex-home", type=Path, required=True)
    home = discovery.resolve_home(parser.parse_args().codex_home)
    request = json.load(sys.stdin)
    action = request.get("action")
    if action == "sessions":
        repair.emit({"sessions": sessions(home), "target": "local", "codexHome": str(home)})
        return
    if action == "status":
        running = clients()
        binary = find_binary()
        repair.emit({"target": "local", "codexHome": str(home), "exists": home.is_dir(),
                     "binaryFound": bool(binary), "clients": running, "writeReady": not running,
                     "verificationAvailable": bool(binary), "platform": sys.platform})
        return
    if action != "repair":
        raise RuntimeError("未知本地修复操作。")
    if any(type(request.get(key, False)) is not bool for key in ["apply", "verify"]) or request.get("verify") and not request.get("apply"):
        raise RuntimeError("修复参数无效。")
    source, original, candidate, report, history = report_for(home, request.get("session"))
    if report["archived"] and request.get("verify"):
        raise RuntimeError("归档会话支持检查与修复；API 验证需要先在 Codex 中恢复会话。")
    config = home / "config.toml"
    report["configuration_sha256"] = repair.digest(config.read_bytes() if config.exists() else b"")
    if request.get("expectedHash") and report["source_sha256"] != request["expectedHash"]:
        raise RuntimeError("会话在检查后发生变化，未备份或写入，请重新检查。")
    if request.get("expectedConfig") and report["configuration_sha256"] != request["expectedConfig"]:
        raise RuntimeError("中转配置在检查后发生变化，未备份或写入，请重新检查。")
    repair.emit(report)
    if not request.get("apply"):
        return
    if not history.changed:
        if backups.backup_root(home).exists():
            require_closed()
            with backups.cleanup_lock(backups.backup_root(home)):
                cleaned = backups.enforce_single_locked(home, report["thread_id"])
                report["backup_retention"] = {**cleaned, "keepPerSession": 1}
            repair.emit(report)
        return
    try:
        apply(home, source, original, candidate, report, request.get("verify", False),
              request.get("expectedConfig") or report["configuration_sha256"],
              history=history if history.preserve_layout else None)
    except BaseException as error:
        report["error"] = str(error)
        repair.emit(report)
        raise
    repair.emit(report)


if __name__ == "__main__":
    try:
        main()
    except (Exception, KeyboardInterrupt) as error:
        print("停止：" + str(error), file=sys.stderr)
        sys.exit(1)
