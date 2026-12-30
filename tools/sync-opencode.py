"""Replace the panel-owned provider; preserve unrelated configuration and bytes on no-op."""
import json
import os
import shutil
import sys
import tempfile


def rewrite_model_refs(value, old_provider, new_provider):
    changed = False
    if isinstance(value, dict):
        for key, item in list(value.items()):
            if key in ("model", "small_model") and isinstance(item, str) and item.startswith(old_provider + "/"):
                value[key] = new_provider + item[len(old_provider):]
                changed = True
            elif isinstance(item, (dict, list)) and rewrite_model_refs(item, old_provider, new_provider):
                changed = True
    elif isinstance(value, list):
        for item in value:
            if rewrite_model_refs(item, old_provider, new_provider):
                changed = True
    return changed


def is_magpie_provider_name(value):
    """Recognize names written by older panel releases regardless of casing."""
    return isinstance(value, str) and value.strip().casefold() in ("magpie", "magpie cloud")


def sync(file, section, provider, authoritative=True, legacy_provider=None, provider_name="magpie", legacy_provider_name=None):
    if (section not in ("provider", "providers") or not isinstance(provider, dict)
            or not isinstance(provider_name, str) or not provider_name or len(provider_name) > 64):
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
    other = "provider" if section == "providers" else "providers"
    other_section = config.get(other, {})
    old = config.get(section, {}).get(provider_name, other_section.get(provider_name, {}) if legacy_provider is None else {})
    if provider_name != 'magpie' and old and (not isinstance(old, dict) or old.get('name') != provider.get('name')):
        raise ValueError('OpenCode provider name is already used by another configuration')
    legacy_owned = False
    if legacy_provider_name and legacy_provider_name != provider_name:
        for name in ("provider", "providers"):
            legacy = config.get(name, {}).get(legacy_provider_name) if isinstance(config.get(name), dict) else None
            if legacy is None:
                continue
            if not isinstance(legacy, dict) or not is_magpie_provider_name(legacy.get('name')):
                raise ValueError('OpenCode legacy provider is not managed by Magpie')
            legacy_owned = True
    old_models = old.get("models", {}) if isinstance(old, dict) else {}
    if not isinstance(old_models, dict) or not isinstance(provider.get("models", {}), dict):
        raise ValueError("OpenCode models must be objects")
    if legacy_provider is not None:
        if (section != 'providers' or not isinstance(legacy_provider, dict)
                or not isinstance(legacy_provider.get('models'), dict)):
            raise ValueError('Invalid OpenCode legacy provider')
        if authoritative and legacy_provider['models'].keys() != provider.get('models', {}).keys():
            raise ValueError('OpenCode provider inventories differ')
        # Offline, retain each schema's own model options and variants.
        previous = other_section.get(provider_name, {})
        if not authoritative and isinstance(previous, dict) and 'models' in previous:
            if not isinstance(previous['models'], dict):
                raise ValueError('Invalid OpenCode legacy models')
            legacy_provider = dict(legacy_provider, models=previous['models'])
    if not authoritative and isinstance(old, dict) and "models" in old:
        provider = dict(provider, models=old_models)
    models = provider.get("models", {})
    result = {"changed": False, "count": len(models), "added": len(set(models) - set(old_models)),
              "removed": len(set(old_models) - set(models))}
    other_unchanged = (provider_name not in other_section if legacy_provider is None
                       else other_section.get(provider_name) == legacy_provider)
    refs_changed = rewrite_model_refs(config, legacy_provider_name, provider_name) if legacy_owned else False
    if config.get(section, {}).get(provider_name) == provider and other_unchanged and not legacy_owned and not refs_changed:
        return result
    config.setdefault("$schema", "https://opencode.ai/config.json")
    config.setdefault(section, {})[provider_name] = provider
    if legacy_provider is not None:
        config.setdefault('provider', {})[provider_name] = legacy_provider
    elif other in config:
        config[other].pop(provider_name, None)
    if legacy_owned:
        for name in ("provider", "providers"):
            section_value = config.get(name)
            if isinstance(section_value, dict):
                section_value.pop(legacy_provider_name, None)
    directory = os.path.dirname(file)
    os.makedirs(directory, mode=0o700, exist_ok=True)
    raw = (json.dumps(config, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    if shutil.disk_usage(directory).free < len(raw) + 1024 * 1024:
        raise RuntimeError("Insufficient free disk space for configuration")
    try:
        os.unlink(file + ".magpie-panel.bak")
    except FileNotFoundError:
        pass
    atomic_write(file, raw)
    return dict(result, changed=True or refs_changed)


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
        print(json.dumps(sync(file, request["section"], request["provider"], request.get("authoritative", True),
                              request.get('legacyProvider'), request.get('providerName', 'magpie'), request.get('legacyProviderName'))))
    except Exception as error:
        print(type(error).__name__ + ": configuration synchronization failed" if isinstance(error, ValueError) else str(error), file=sys.stderr)
        sys.exit(1)
