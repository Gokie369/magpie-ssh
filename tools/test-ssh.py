"""Run isolated regressions on an SSH host using only an explicit source allowlist.

No user configuration, histories, credentials, Git metadata or runtime files are
transferred. The remote temporary directory is removed when the command exits.
"""
import argparse
import base64
import io
from pathlib import Path
import re
import subprocess
import tarfile


def test_files():
    files = ["server.js", "server.test.js", "i18n.js", "index.html", "app.css", "app.js", "native-cli.py", "native-cli.test.py",
             "lib/panel-events.js", "lib/panel-events.test.js",
             "lib/http-api.js", "lib/http-api.test.js", "lib/ssh-config.js", "lib/ssh-config.test.js",
             "lib/cloud-direct-service.js", "lib/cloud-direct-service.test.js",
             "lib/cloud-direct-settings.js", "lib/cloud-direct-settings.test.js",
             "tools/cloud-direct.py", "tools/cloud-direct.test.py", "tools/cloud-transaction.py", "tools/test-ssh.py",
             "package.json", ".gitignore", "tools/test.js", "tools/config.test.py", "tools/toml-config.py", "tools/sync-opencode.py",
             "tools/codex-daemon.py", "tools/codex-daemon.test.py", "tools/agy-config.py", "tools/agy-config.test.py",
             "tools/agy-gateway.py", "tools/agy-gateway.test.py", "tools/agy-magpie-acp.mjs", "tools/agy-magpie-acp.test.mjs",
             "tools/sync-t3-antigravity.mjs", "tools/sync-t3-antigravity.test.mjs"]
    files += ["tools/codex-history-repair/" + name for name in [
        "repair.py", "repair.test.py", "backups.py", "backups.test.py", "local.py", "local.test.py",
        "codex_rpc.py", "windows_io.py", "windows_test_paths.py", "discovery.py", "lineage.integration.py"]]
    files += ["tools/vendor/tomli/" + name for name in [
        "__init__.py", "_parser.py", "_re.py", "_types.py", "LICENSE"]]
    return files


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("alias")
    parser.add_argument("--native", action="store_true", help="Also replay synthetic history against a localhost-only endpoint")
    arguments = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", arguments.alias):
        parser.error("Use a literal SSH alias")
    root = Path(__file__).resolve().parent.parent
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        for name in test_files():
            archive.add(str(root / name), arcname=name, recursive=False)
    payload = base64.b64encode(buffer.getvalue()).decode("ascii")
    native = """
binary=$(bash -lic 'command -v codex' 2>/dev/null | tail -n 1)
[ -n "$binary" ] || { echo 'Codex executable required for --native' >&2; exit 1; }
python3 -B tools/codex-history-repair/lineage.integration.py --binary "$binary" --temp-parent "$d"
""" if arguments.native else ""
    script = """set -e
umask 077
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT HUP INT TERM
printf '%s' 'PAYLOAD' | base64 -d | tar -xz -C "$d"
cd "$d"
unset CODEX_HOME MAGPIE_NATIVE_HOME
bash -lic 'cd "$1"; unset CODEX_HOME MAGPIE_NATIVE_HOME; node tools/test.js' -- "$d"
NATIVE
""".replace("PAYLOAD", payload).replace("NATIVE\n", native)
    result = subprocess.run(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", arguments.alias, "sh -s"], input=script.encode("utf-8"))
    raise SystemExit(result.returncode)


if __name__ == "__main__":
    main()
