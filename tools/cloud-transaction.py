"""A private, short-lived undo journal for the staged cloud Agent adapters."""
import base64
import errno
import json
import os
import stat
import time
from contextlib import contextmanager
from pathlib import Path


MAX_BYTES = 64 * 1024 * 1024


class RecoveryError(ValueError):
    code = "recovery-failed"


class Conflict(RecoveryError):
    code = "recovery-conflict"


class Busy(ValueError):
    code = "operation-busy"


def flush_directory(directory):
    if os.name == "nt":
        return
    fd = os.open(str(directory), os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    try:
        os.fsync(fd)
    except OSError as error:
        # Some filesystems support flushing files but not directories.
        if error.errno not in (errno.EINVAL, errno.ENOTSUP):
            raise
    finally:
        os.close(fd)


def check_private(path, directory=False):
    info = path.lstat()
    valid = stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode) and info.st_nlink == 1
    if not valid or (os.name != "nt" and (info.st_uid != os.geteuid() or info.st_mode & 0o077)):
        raise RecoveryError("Cloud transaction storage must be private and owned by the current user")


def pending_path(home):
    return Path(home) / ".magpie-tunet/cloud-direct.pending.json"


def has_pending(home):
    return os.path.lexists(pending_path(home))


@contextmanager
def lock(home, timeout=10):
    """OS locks are released on exit, including a killed SSH helper."""
    directory = pending_path(home).parent
    directory.mkdir(mode=0o700, exist_ok=True)
    check_private(directory, directory=True)
    path = directory / "cloud-direct.lock"
    if path.is_symlink():
        raise RecoveryError("Refusing a symlink transaction lock")
    flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = os.open(str(path), flags, 0o600)
    try:
        check_private(path)
        if os.name == "nt":
            import msvcrt
            if not os.fstat(fd).st_size:
                os.write(fd, b"\0")
            os.lseek(fd, 0, os.SEEK_SET)
        else:
            import fcntl
        deadline = time.monotonic() + timeout
        while True:
            try:
                if os.name == "nt":
                    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                else:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError as error:
                if error.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                    raise
                if time.monotonic() >= deadline:
                    raise Busy("Another cloud-direct operation is still running") from error
                time.sleep(0.1)
        yield pending_path(home)
    finally:
        os.close(fd)


def write_record(path, record):
    data = json.dumps(record, separators=(",", ":")).encode("ascii")
    if len(data) > MAX_BYTES:
        raise RecoveryError("Cloud transaction record exceeds 64 MiB")
    # One fixed staging name. Only the process holding the lock may use it.
    temporary = path.with_suffix(".tmp")
    fd = os.open(str(temporary), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
        flush_directory(path.parent)
    finally:
        if temporary.exists():
            temporary.unlink()


def read_record(path):
    # A killed writer may leave an incomplete staging file. It never authorized a write.
    temporary = path.with_suffix(".tmp")
    if os.path.lexists(temporary):
        check_private(temporary)
        temporary.unlink()
    if not os.path.lexists(path):
        return None
    check_private(path)
    with path.open("rb") as handle:
        data = handle.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise RecoveryError("Cloud transaction record exceeds 64 MiB")
    try:
        record = json.loads(data.decode("ascii"))
        if (not isinstance(record, dict) or record.get("version") != 1
                or not isinstance(record.get("tool"), str) or record.get("phase") not in ("pending", "committed")):
            raise ValueError()
        return record
    except (ValueError, RecursionError) as error:
        raise RecoveryError("Invalid cloud transaction record") from error


def snapshot(native, path):
    if path.resolve() != path:
        raise RecoveryError("Refusing a redirected configuration path: " + path.name)
    raw = native.read_bytes(path)
    return raw, path.stat().st_mode & 0o777 if raw is not None else None


def fingerprint(native, value):
    return [native.digest(value[0]), value[1]]


def expected_mode(mode):
    if os.name == "nt":
        return 0o666 if mode & 0o200 else 0o444
    return mode & 0o777


def original_snapshot(native, entry):
    encoded = entry["original"]
    raw = base64.b64decode(encoded, validate=True) if encoded is not None else None
    mode = entry["mode"]
    if ((raw is None and mode is not None) or (raw is not None and (type(mode) is not int or not 0 <= mode <= 0o777))
            or native.digest(raw) != entry["hash"]):
        raise ValueError()
    return raw, mode


def recover(native, path, allowed_files):
    """Preflight the whole undo set before restoring any file. Retry safely after interruption."""
    record = read_record(path)
    if record is None:
        return None
    tool = record["tool"]
    if record["phase"] == "committed":
        path.unlink()
        flush_directory(path.parent)
        return None
    changes = []
    try:
        allowed = allowed_files(tool)
        entries = record["files"]
        if not isinstance(entries, dict) or not entries or len(entries) > len(allowed):
            raise ValueError()
        for name, entry in entries.items():
            file = Path(name)
            if file not in allowed or str(file) != name:
                raise ValueError()
            original = original_snapshot(native, entry)
            current = snapshot(native, file)
            if current == original:
                continue
            if fingerprint(native, current) not in (entry["prior"], entry["target"]):
                raise Conflict("Pending cloud operation conflicts with a changed configuration file: " + file.name)
            changes.append((file, current, original))
    except RecoveryError:
        raise
    except (KeyError, TypeError, ValueError) as error:
        raise RecoveryError("Invalid transaction record or Agent home changed") from error

    for file, expected, original in reversed(changes):
        if snapshot(native, file) != expected:
            raise Conflict("Cloud recovery paused after a concurrent change to " + file.name)
        # Apply permissions to the temporary file before replacing the target.
        # Every interrupted restore thus leaves either the old or the new snapshot.
        native._atomic_write(file, *original)
        flush_directory(file.parent)
        if snapshot(native, file) != original:
            raise RecoveryError("Failed to verify restored configuration: " + file.name)
    path.unlink()
    flush_directory(path.parent)
    return tool


class Transaction:
    """Write undo bytes once per path and only digests for intended content."""

    def __init__(self, native, path, tool, allowed):
        self.native = native
        self.path = path
        self.allowed = allowed
        self.record = {"version": 1, "phase": "pending", "tool": tool, "files": {}}
        self.written = {}

    def _change(self, file, target, perform):
        path = Path(os.path.abspath(file))
        if path not in self.allowed:
            raise RecoveryError("Unexpected Agent configuration path: " + path.name)
        current = snapshot(self.native, path)
        prior = fingerprint(self.native, current)
        if path in self.written and self.written[path] != prior:
            raise Conflict("Configuration changed concurrently: " + path.name)
        if current == target:
            self.written[path] = prior
            return
        files = self.record["files"]
        name = str(path)
        if name not in files:
            raw, mode = current
            files[name] = {"original": base64.b64encode(raw).decode("ascii") if raw is not None else None,
                           "mode": mode, "hash": prior[0]}
        intended = fingerprint(self.native, target)
        files[name].update(prior=prior, target=intended)
        write_record(self.path, self.record)
        if snapshot(self.native, path) != current:
            raise Conflict("Configuration changed concurrently: " + path.name)
        perform()
        if snapshot(self.native, path) != target:
            raise Conflict("Configuration changed during write: " + path.name)
        self.written[path] = intended

    def write(self, writer, file, raw, *args):
        mode = expected_mode(args[0] if args else 0o600) if raw is not None else None
        # Some adapters accept pathlib.Path only. Normalize journal keys, not writer arguments.
        self._change(file, (raw, mode), lambda: writer(file, raw, *args))

    def chmod(self, file, mode):
        path = Path(os.path.abspath(file))
        if path not in self.written:
            raise Conflict("Configuration changed before permission update")
        raw, _ = snapshot(self.native, path)
        self._change(file, (raw, expected_mode(mode)), lambda: os.chmod(file, mode))

    def commit(self):
        if not self.record["files"]:
            return
        for path, expected in self.written.items():
            if fingerprint(self.native, snapshot(self.native, path)) != expected:
                raise Conflict("Configuration changed before commit: " + path.name)
        for directory in {Path(name).parent for name in self.record["files"]}:
            flush_directory(directory)
        write_record(self.path, {"version": 1, "phase": "committed", "tool": self.record["tool"]})
        try:
            self.path.unlink()
        except OSError:
            # A committed marker contains no snapshots. Recovery only removes it.
            pass
