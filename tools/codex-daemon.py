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


class UnmanagedAppServer(RuntimeError):
    """Codex sees a server process, but its identity cannot be safely managed."""
    code = "daemon-unmanaged"


UNMANAGED_APP_SERVER = "app server is running but is not managed by codex app-server daemon"
UNMANAGED_APP_SERVER_HELP = (
    "An app-server is running, but its managed-daemon identity cannot be verified in the selected CODEX_HOME. "
    "The panel will not terminate an unmanaged Codex TUI, VS Code, or --no-daemon process. "
    "If you use Codex Desktop or an IDE over SSH, fully disconnect that remote Codex session first; its SSH bootstrap "
    "may respawn the app-server while connected. Otherwise close the Codex session or editor that owns it, then retry. "
    "If no client is open, wait for the process to exit."
)


def unmanaged_app_server_error(text):
    return UNMANAGED_APP_SERVER in text.lower()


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


def model_ids(rpc, expected_levels=None, capabilities=None):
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
            if expected_levels is not None and model in expected_levels:
                reported = item.get("supportedReasoningEfforts")
                if not isinstance(reported, list) or not all(isinstance(level, dict) for level in reported):
                    raise RuntimeError("Daemon did not report reasoning efforts for " + model)
                if {level.get("reasoningEffort") for level in reported} != expected_levels[model]:
                    raise RuntimeError("Daemon reasoning effort mismatch for " + model)
            # Older clients omit some fields. Check every capability the
            # running client does expose, including explicit empty lists.
            for key, value in (capabilities or {}).get(model, {}).items():
                if key not in item:
                    continue
                actual = item[key]
                if key == 'serviceTiers':
                    actual = [t.get('id') for t in actual or [] if isinstance(t, dict)]
                if actual != value:
                    raise RuntimeError('Daemon %s mismatch for %s' % (key, model))
            ids.add(model)
        cursor = result.get("nextCursor")
        if not cursor:
            return ids
        if cursor in cursors:
            raise RuntimeError("Daemon model pagination repeated a cursor")
        cursors.add(cursor)
        params["cursor"] = cursor
    raise RuntimeError("Daemon model pagination exceeded the verification limit")


def active_threads(home, timeout=5):
    """Return loaded Codex threads that are executing a turn.

    The check is advisory. A missing daemon or an older protocol returns None so
    callers can use the normal daemon command and let Codex handle compatibility.
    """
    try:
        with CodexRpc(home, timeout=timeout) as rpc:
            ids = []
            cursor = None
            for _ in range(100):
                params = {"limit": 1000}
                if cursor:
                    params["cursor"] = cursor
                loaded = rpc.call("thread/loaded/list", params)
                page = loaded.get("data") if isinstance(loaded, dict) else None
                if not isinstance(page, list) or any(not isinstance(value, str) for value in page):
                    return None
                ids.extend(page)
                next_cursor = loaded.get("nextCursor")
                if not next_cursor:
                    break
                if not isinstance(next_cursor, str) or next_cursor == cursor:
                    return None
                cursor = next_cursor
            else:
                return None
            active = []
            for start in range(0, len(ids), 100):
                chunk = [value for value in ids[start:start + 100] if isinstance(value, str)]
                if not chunk:
                    continue
                result = rpc.call("thread/list", {"includedThreadIds": chunk, "limit": len(chunk)})
                threads = result.get("data") if isinstance(result, dict) else None
                if not isinstance(threads, list):
                    return None
                for thread in threads:
                    status = thread.get("status") if isinstance(thread, dict) else None
                    if isinstance(status, dict) and status.get("type") == "active":
                        active.append(thread.get("id"))
            return active
    except (OSError, ConnectionError, TimeoutError, rpc_module.RpcError, ValueError):
        return None


def catalog_ids(home, parsed, levels=None, capabilities=None):
    expected_path = parsed.get("model_catalog_json")
    if not expected_path:
        return None
    catalog = Path(os.path.expanduser(expected_path))
    if not catalog.is_absolute():
        catalog = home / catalog
    entries = json.loads(catalog.read_text(encoding="utf-8")).get("models")
    if not isinstance(entries, list) or any(not isinstance(item, dict) or not isinstance(item.get("slug"), str) for item in entries):
        raise RuntimeError("Configured model catalog is invalid")
    if levels is not None and catalog.name == 'magpie-models.json':
        for item in entries:
            hints = item.get('supported_reasoning_levels')
            if isinstance(hints, list):
                levels[item['slug']] = {level['effort'] for level in hints}
            if capabilities is not None:
                fields = {'input_modalities': 'inputModalities', 'multi_agent_version': 'multiAgentVersion',
                          'default_reasoning_level': 'defaultReasoningEffort'}
                expected = {dest: item[key] for key, dest in fields.items() if item.get(key) is not None}
                if isinstance(item.get('service_tiers'), list):
                    expected['serviceTiers'] = [t['id'] for t in item['service_tiers']]
                capabilities[item['slug']] = expected
    return {item["slug"] for item in entries}


def verify(home, parsed):
    with CodexRpc(home, timeout=5) as rpc:
        config = rpc.call("config/read", {"includeLayers": False}).get("config", {})
        for key in ("model", "model_provider", "model_catalog_json"):
            if key in parsed and config.get(key) != parsed[key]:
                raise RuntimeError("Daemon has not loaded the selected configuration (%s)" % key)
        if not parsed.get("model_catalog_json") and config.get("model_catalog_json"):
            raise RuntimeError("Daemon still references a removed model catalog")
        provider_id = parsed.get("model_provider")
        expected_providers = parsed.get("model_providers") or {}
        actual_providers = config.get("model_providers") or {}
        expected_provider = expected_providers.get(provider_id) if isinstance(expected_providers, dict) else None
        actual_provider = actual_providers.get(provider_id) if isinstance(actual_providers, dict) else None
        if isinstance(expected_provider, dict):
            if not isinstance(actual_provider, dict):
                raise RuntimeError("Daemon has not loaded the selected provider configuration")
            # The endpoint and protocol determine where a T3/IDE request goes.
            # Credential values stay out of diagnostics.
            for key in ("name", "base_url", "wire_api", "requires_openai_auth"):
                if actual_provider.get(key) != expected_provider.get(key):
                    raise RuntimeError("Daemon provider configuration mismatch (%s)" % key)
        levels, capabilities = {}, {}
        expected = catalog_ids(home, parsed, levels, capabilities)
        models = model_ids(rpc, levels, capabilities)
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
    except RuntimeError as error:
        if unmanaged_app_server_error(str(error)):
            raise UnmanagedAppServer(UNMANAGED_APP_SERVER_HELP) from None
        raise
    except subprocess.TimeoutExpired:
        if not target:
            raise
        before = {"status": "running"}
    if force and target is None and before.get("status") == "running":
        # A forced restart may signal only the daemon whose identity was
        # verified above. Do not let the CLI turn an unrelated app-server
        # process into an opaque "not managed" failure (or kill it ourselves).
        raise UnmanagedAppServer(UNMANAGED_APP_SERVER_HELP)
    before_id = identity(home)
    kill_used = force_stop(home, target) if target else False
    action = "start" if target or before.get("status") != "running" else "restart"
    result = cli(home, "app-server", "daemon", action, timeout=45)
    if result.returncode:
        if unmanaged_app_server_error(result.stderr + "\n" + result.stdout):
            raise UnmanagedAppServer(UNMANAGED_APP_SERVER_HELP)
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
