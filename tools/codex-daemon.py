"""Restart and verify only the managed Codex daemon in the selected CODEX_HOME.

Uses local version/config/model RPCs, never a turn or inference request.
"""
import errno
import importlib.util
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import time

_spec = importlib.util.spec_from_file_location("daemon_rpc", Path(__file__).parent / "codex-history-repair/codex_rpc.py")
rpc_module = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(rpc_module)
CodexRpc = rpc_module.CodexRpc


class Unsupported(RuntimeError):
    code = "daemon-unsupported"


class EmptyCatalog(RuntimeError):
    code = "daemon-empty-catalog"


class DaemonUnavailable(RuntimeError):
    """The selected managed daemon has no reachable control socket yet."""


def cli(home, *args, timeout=20):
    return subprocess.run(["bash", "-lic", 'export CODEX_HOME="$1"; shift; exec codex "$@"',
                           "--", str(home), *args], capture_output=True, text=True,
                          encoding="utf-8", errors="replace", timeout=timeout)


def command_error(result):
    lines = [line for line in (result.stderr + "\n" + result.stdout).splitlines()
             if line and not any(text in line for text in (
                 "cannot set terminal process group", "no job control", "UNDICI-EHPA", "trace-warnings"))]
    text = "\n".join(lines)[-1600:]
    text = re.sub(r"(?i)(bearer\s+)\S+", r"\1[redacted]", text)
    text = re.sub(r'''(?i)((?:[\w-]*(?:token|secret|password)|api[_-]?key|authorization)[\w-]*["']?\s*[:=]\s*).+''', r"\1[redacted]", text)
    text = re.sub(r"(https?://)[^\s/@]+:[^\s/@]+@", r"\1[redacted]@", text)
    return "exit %s: %s" % (result.returncode, text or "no diagnostic output")


def version(home, timeout=20):
    result = cli(home, "app-server", "daemon", "version", timeout=timeout)
    if result.returncode:
        diagnostic = result.stderr + "\n" + result.stdout
        message = "Daemon version check failed: " + command_error(result)
        # Missing/refused control sockets mean there is no reachable daemon, not
        # that the CLI cannot start one. Do not hide permissions or other errors,
        # or mistake a socket in another CODEX_HOME for the selected daemon.
        control = str(Path(home) / "app-server-control/app-server-control.sock")
        if ("failed to connect to " + control in diagnostic and
                re.search(r"os error (?:2|111)\b|connection refused", diagnostic, re.I)):
            raise DaemonUnavailable(message)
        raise RuntimeError(message)
    for line in reversed(result.stdout.splitlines()):
        try:
            value = json.loads(line)
            if isinstance(value, dict) and "status" in value:
                return value
        except ValueError:
            pass
    raise RuntimeError("Daemon version check returned no status JSON")


def identity(home):
    try:
        value = json.loads((home / "app-server-daemon/daemon.pid").read_text())
        if isinstance(value, dict) and isinstance(value.get("pid"), int):
            return (value["pid"], value.get("processStartTime"), value.get("processIdentity"))
        if isinstance(value, int):
            return (value,)
    except (OSError, ValueError):
        pass
    return None


def managed_process(home, proc_root=Path('/proc'), recorded=None):
    """Resolve a strong, same-user Linux process identity before any signal."""
    record = recorded
    if record is None:
        try:
            record = json.loads((home / 'app-server-daemon/daemon.pid').read_text())
        except FileNotFoundError:
            return None
        except (OSError, ValueError) as error:
            raise RuntimeError('Cannot safely force restart: unreadable daemon PID record') from error
    pid = record.get('pid') if isinstance(record, dict) else record
    if type(pid) is not int or pid <= 1 or pid in (os.getpid(), os.getppid()):
        raise RuntimeError('Cannot safely force restart: invalid daemon PID')
    process = proc_root / str(pid)
    try:
        owner = process.stat().st_uid
        stat = (process / 'stat').read_text().rsplit(')', 1)[1].split()
        if stat[0] in ('Z', 'X'):
            return None
        ticks = int(stat[19])
        boot = (proc_root / 'sys/kernel/random/boot_id').read_text().strip()
        args = (process / 'cmdline').read_bytes().split(b'\0')
        executable_path = os.readlink(str(process / 'exe'))
        if executable_path.endswith(' (deleted)'):
            executable_path = executable_path[:-len(' (deleted)')]
        executable = Path(executable_path)
    except FileNotFoundError:
        return None
    except (OSError, ValueError, IndexError) as error:
        raise RuntimeError('Cannot safely force restart: daemon process identity is unavailable') from error
    expected = record.get('processIdentity') if isinstance(record, dict) else None
    if (owner != os.getuid() or not isinstance(expected, dict) or
            expected.get('bootId') != boot or type(expected.get('startTicks')) is not int or
            expected['startTicks'] != ticks):
        raise RuntimeError('Cannot safely force restart: daemon PID ownership or start identity does not match')
    try:
        executable.relative_to(home / 'packages/app-server-daemon')
    except ValueError:
        raise RuntimeError('Cannot safely force restart: executable is outside the selected CODEX_HOME') from None
    if executable.name != 'codex' or len(args) < 2 or args[1] != b'app-server' or b'--managed-daemon' not in args:
        raise RuntimeError('Cannot safely force restart: PID is not the managed Codex app-server')
    return {'pid': pid, 'bootId': boot, 'startTicks': ticks, 'executable': str(executable)}


def force_stop(home, target, grace=3, kill_wait=3):
    """Stop only the captured daemon, escalating TERM to KILL without turn checks."""
    descriptor = None
    try:
        if callable(getattr(os, 'pidfd_open', None)) and callable(getattr(signal, 'pidfd_send_signal', None)):
            try:
                descriptor = os.pidfd_open(target['pid'], 0)
            except ProcessLookupError:
                return False
            except OSError as error:
                if error.errno not in (errno.ENOSYS, errno.EINVAL, errno.EOPNOTSUPP):
                    raise

        def same_process():
            # The daemon may remove its PID file while still draining a turn.
            # Keep tracking the captured process, never a replacement PID record.
            captured = {'pid': target['pid'], 'processIdentity': {
                'bootId': target['bootId'], 'startTicks': target['startTicks']}}
            return managed_process(home, recorded=captured) == target

        def send(signum):
            # Recheck the captured home-bound process identity on every signal.
            # A pidfd also prevents PID reuse between this check and the signal.
            if not same_process():
                return False
            try:
                if descriptor is not None:
                    signal.pidfd_send_signal(descriptor, signum, None, 0)
                else:
                    os.kill(target['pid'], signum)
            except ProcessLookupError:
                return False
            return True

        def wait_stopped(seconds):
            deadline = time.monotonic() + seconds
            while same_process():
                if time.monotonic() >= deadline:
                    return False
                time.sleep(0.05)
            return True

        if not send(signal.SIGTERM) or wait_stopped(grace):
            return False
        if not send(getattr(signal, 'SIGKILL', 9)) or wait_stopped(kill_wait):
            return True
        raise RuntimeError('Managed Codex daemon did not stop after TERM and KILL; a replacement was not started')
    finally:
        if descriptor is not None:
            os.close(descriptor)


def model_ids(rpc):
    ids, cursors = set(), set()
    params = {"limit": 200, "includeHidden": True}
    for _ in range(100):
        result = rpc.call("model/list", params)
        if not isinstance(result.get("data"), list):
            raise RuntimeError("Daemon returned an invalid model list")
        for item in result["data"]:
            model = item.get("model", item.get("id"))
            if not isinstance(model, str):
                raise RuntimeError("Daemon returned an invalid model ID")
            ids.add(model)
        cursor = result.get("nextCursor")
        if not cursor:
            return ids
        if cursor in cursors:
            raise RuntimeError("Daemon model pagination repeated a cursor")
        cursors.add(cursor)
        params["cursor"] = cursor
    raise RuntimeError("Daemon model pagination exceeded the verification limit")


def catalog_ids(home, parsed):
    expected_path = parsed.get("model_catalog_json")
    if not expected_path:
        return None
    catalog = Path(os.path.expanduser(expected_path))
    if not catalog.is_absolute():
        catalog = home / catalog
    entries = json.loads(catalog.read_text(encoding="utf-8")).get("models")
    if not isinstance(entries, list) or any(not isinstance(item, dict) or not isinstance(item.get("slug"), str) for item in entries):
        raise RuntimeError("Configured model catalog is invalid")
    return {item["slug"] for item in entries}


def verify(home, parsed):
    with CodexRpc(home, timeout=5) as rpc:
        config = rpc.call("config/read", {"includeLayers": False}).get("config", {})
        for key in ("model", "model_provider", "model_catalog_json"):
            if key in parsed and config.get(key) != parsed[key]:
                raise RuntimeError("Daemon has not loaded the selected configuration (%s)" % key)
        if not parsed.get("model_catalog_json") and config.get("model_catalog_json"):
            raise RuntimeError("Daemon still references a removed model catalog")
        models = model_ids(rpc)
    expected = catalog_ids(home, parsed)
    matched = None
    if expected is not None:
        if expected != models:
            raise RuntimeError("Daemon catalog mismatch: expected %d, received %d (%d missing, %d extra)" %
                               (len(expected), len(models), len(expected - models), len(models - expected)))
        matched = True
    return {"modelCount": len(models), "catalogMatches": matched}


def restart(codex_home, parsed, ready_timeout=15, force=False):
    home = Path(codex_home).resolve()
    # Current native Codex rejects an empty custom catalog. Check before stopping
    # a healthy daemon; keep the authoritative disk inventory and ask for resync.
    if catalog_ids(home, parsed) == set():
        raise EmptyCatalog("Codex cannot load an empty model catalog; restart was not attempted. Sync a non-empty gateway inventory first.")
    help_result = cli(home, "app-server", "daemon", "--help")
    if help_result.returncode or not re.search(r"^\s+restart\s", help_result.stdout, re.M):
        if "unrecognized subcommand" in help_result.stderr or help_result.returncode == 0:
            raise Unsupported("This Codex CLI does not support daemon restart")
        raise RuntimeError("Daemon discovery failed: " + command_error(help_result))
    target = managed_process(home) if force else None
    try:
        before = version(home, timeout=5 if force else 20)
    except DaemonUnavailable:
        before = {"status": "running" if target else "stopped"}
    except subprocess.TimeoutExpired:
        if not target:
            raise
        before = {"status": "running"}
    before_id = identity(home)
    kill_used = force_stop(home, target) if target else False
    action = "start" if target or before.get("status") != "running" else "restart"
    result = cli(home, "app-server", "daemon", action, timeout=45)
    if result.returncode:
        raise RuntimeError("Daemon %s failed: " % action + command_error(result))
    deadline = time.monotonic() + ready_timeout
    while True:
        try:
            # Socket creation and version RPC readiness can lag behind a successful
            # start/restart. Include them in the same bounded readiness check as
            # config and catalog verification, rather than failing immediately.
            after = version(home, timeout=max(1, min(20, deadline - time.monotonic())))
            if after.get("status") != "running":
                raise RuntimeError("%s command exited successfully, but the daemon is not running" % action.title())
            after_id = identity(home)
            if before.get("status") == "running" and before_id is not None and after_id == before_id:
                raise RuntimeError("Restart command exited successfully, but the managed process did not change")
            checked = verify(home, parsed)
            break
        except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired) as error:
            if time.monotonic() >= deadline:
                raise RuntimeError("Daemon %s completed but readiness verification failed: " % action + str(error)) from None
            time.sleep(0.5)
    # Keep the panel's restart-request completion flag; report how an absent
    # daemon was recovered separately. Neither flag bypasses live verification.
    return dict(checked, restarted=True, verified=True,
                started=before.get('status') != 'running', forced=bool(target), killUsed=kill_used,
                cliVersion=after.get("cliVersion"), appServerVersion=after.get("appServerVersion"),
                processChanged=before_id != after_id if before_id and after_id else None)
