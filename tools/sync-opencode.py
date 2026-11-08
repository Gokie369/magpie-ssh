"""Replace the panel-owned provider; preserve unrelated configuration and bytes on no-op."""
import json
import os
import shutil
import sys
import tempfile


def sync(file, section, provider, authoritative=True):
    if section not in ("provider", "providers") or not isinstance(provider, dict):
        raise ValueError("Invalid provider payload")
    if os.path.islink(file):
        raise ValueError("Refusing linked OpenCode configuration")
    original = None
    config = {}
    if os.path.exists(file):
        with open(file, "rb") as stream:
            original = stream.read()
        if original.strip():
            config = json.loads(original.decode("utf-8-sig"))
    elif os.path.exists(file + "c"):
        raise ValueError("opencode.jsonc exists; refusing to shadow it. Merge manually first.")
    if not isinstance(config, dict):
        raise ValueError("OpenCode configuration must be an object")
    for name in ("provider", "providers"):
        if name in config and not isinstance(config[name], dict):
            raise ValueError("OpenCode providers must be objects")
    old = next((config[name]["magpie"] for name in (section, "providers", "provider")
                if isinstance(config.get(name), dict) and "magpie" in config[name]), {})
    old_models = old.get("models", {}) if isinstance(old, dict) else {}
    if not isinstance(old_models, dict) or not isinstance(provider.get("models", {}), dict):
        raise ValueError("OpenCode models must be objects")
    if not authoritative and isinstance(old, dict) and "models" in old:
        provider = dict(provider, models=old_models)
    models = provider.get("models", {})
    result = {"changed": False, "count": len(models), "added": len(set(models) - set(old_models)),
              "removed": len(set(old_models) - set(models))}
    other = "provider" if section == "providers" else "providers"
    if config.get(section, {}).get("magpie") == provider and "magpie" not in config.get(other, {}):
        return result
    config.setdefault("$schema", "https://opencode.ai/config.json")
    config.setdefault(section, {})["magpie"] = provider
    if other in config:
        config[other].pop("magpie", None)
    directory = os.path.dirname(file)
    os.makedirs(directory, mode=0o700, exist_ok=True)
    raw = (json.dumps(config, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    if shutil.disk_usage(directory).free < len(raw) + len(original or b"") + 1024 * 1024:
        raise RuntimeError("Insufficient free disk space for configuration and backup")
    if original is not None:
        atomic_write(file + ".magpie-panel.bak", original)
    atomic_write(file, raw)
    return dict(result, changed=True)


def atomic_write(file, raw):
    fd, temporary = tempfile.mkstemp(prefix=".magpie-", dir=os.path.dirname(file))
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, file)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


if __name__ == "__main__":
    try:
        if sys.version_info < (3, 7):
            raise RuntimeError("Python 3.7 or newer is required")
        request = json.load(sys.stdin)
        file = os.path.expanduser("~/.config/opencode/opencode.json")
        print(json.dumps(sync(file, request["section"], request["provider"], request.get("authoritative", True))))
    except Exception as error:
        print(type(error).__name__ + ": configuration synchronization failed" if isinstance(error, ValueError) else str(error), file=sys.stderr)
        sys.exit(1)
