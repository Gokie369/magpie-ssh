"""Local and SSH helper: opt-in native CLI config, byte-exact backups, conflict-safe restore.

Read one JSON action from stdin. Never print credentials or complete configuration.
"""
import base64
import copy
import hashlib
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from contextvars import ContextVar
from pathlib import Path
from urllib.parse import urlencode, urlsplit

_spec = importlib.util.spec_from_file_location("magpie_toml", os.path.join(os.path.dirname(__file__), "tools/toml-config.py"))
toml = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(toml)

# Python's Unicode \w covers letters, numbers and underscore, matching the panel.
MODEL = re.compile(r"[\w./:\[\]-]{1,128}")


def digest(raw):
    return hashlib.sha256(raw).hexdigest() if raw is not None else None


def read_bytes(file):
    if os.path.islink(file):
        raise ValueError("Refusing symlink configuration: " + str(file))
    if not os.path.exists(file):
        return None
    if not os.path.isfile(file):
        raise ValueError("Refusing non-regular configuration file")
    with open(file, "rb") as handle:
        return handle.read()


_TRANSACTION = ContextVar("native_configuration_transaction", default=None)


def atomic_write(file, raw):
    transaction = _TRANSACTION.get()
    if transaction is not None:
        return transaction.write(_atomic_write, file, raw)
    return _atomic_write(file, raw)


def _atomic_write(file, raw):
    if os.path.islink(file):
        raise ValueError("Refusing symlink configuration")
    if raw is None:
        try:
            os.unlink(file)
        except FileNotFoundError:
            pass
        return
    directory = os.path.dirname(file)
    os.makedirs(directory, mode=0o700, exist_ok=True)
    if shutil.disk_usage(directory).free < len(raw) + 1024 * 1024:
        raise RuntimeError("Insufficient free disk space for native configuration")
    fd, tmp = tempfile.mkstemp(prefix=".magpie-native-", dir=directory)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(raw)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, file)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


class ConfigurationTransaction:
    """Undo this invocation's writes only. Original backups are never rotated."""

    def __init__(self):
        self.files = {}

    def __enter__(self):
        self.token = _TRANSACTION.set(self)
        return self

    def __exit__(self, *_):
        _TRANSACTION.reset(self.token)

    @staticmethod
    def snapshot(file):
        raw = read_bytes(file)
        return raw, os.stat(file).st_mode & 0o777 if raw is not None else None

    def write(self, writer, file, raw, *args):
        path = os.path.abspath(file)
        current = self.snapshot(path)
        state = self.files.get(path)
        if state is not None and current != state[1]:
            raise ValueError("Configuration changed concurrently; retry the operation")
        writer(file, raw, *args)
        if state is None:
            state = self.files[path] = [current, None]
        state[1] = (raw, os.stat(path).st_mode & 0o777 if raw is not None else None)

    def chmod(self, file, mode):
        path = os.path.abspath(file)
        state = self.files.get(path)
        if state is None or self.snapshot(path) != state[1]:
            raise ValueError("Configuration changed concurrently; retry the operation")
        os.chmod(file, mode)
        state[1] = (state[1][0], os.stat(file).st_mode & 0o777)

    def rollback(self):
        failed = []
        for path, (original, written) in reversed(list(self.files.items())):
            try:
                current = self.snapshot(path)
                if current == original:
                    continue
                if current != written:
                    raise ValueError("Configuration was edited by another process")
                _atomic_write(path, original[0])
                if original[1] is not None:
                    os.chmod(path, original[1])
            except Exception:
                failed.append(os.path.basename(path))
        if failed:
            raise ValueError("Some configuration files could not be rolled back safely: " + ", ".join(failed))


def chmod_config(file, mode):
    transaction = _TRANSACTION.get()
    if transaction is None:
        os.chmod(file, mode)
    else:
        transaction.chmod(file, mode)


def load_json(raw):
    value = json.loads((raw or b"{}").decode("utf-8-sig"))
    if not isinstance(value, dict):
        raise ValueError("Configuration must be a JSON object")
    return value


def permission_default_mode(value):
    if not isinstance(value, dict):
        return None
    permissions = value.get("permissions")
    return permissions.get("defaultMode") if isinstance(permissions, dict) else None


CODEX_EFFORTS = ("none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent")


def codex_reasoning(entry, variants, live_levels, matched, supported, cloud=False):
    hints = {item["effort"]: item for item in entry.get("supported_reasoning_levels", [])}
    # Explicit lists, including an empty list, take precedence over client defaults.
    if live_levels is not None:
        candidates = live_levels
    elif isinstance(variants, dict):
        candidates = [opts.get("reasoningEffort", name) for name, opts in variants.items()
                      if isinstance(opts, dict)]
        # Older panels send only OpenCode variants. Complete a matching Codex
        # preset only when the entire ordinary range agrees with the bundled model.
        standard = [x for x in hints if x not in ("ultra", "persistent")]
        if matched and "max" in standard and set(candidates) == set(standard):
            candidates = list(hints)
    else:
        candidates = [level for level in hints if matched or level not in ("ultra", "persistent")]
    levels = []
    for effort in candidates:
        if effort not in CODEX_EFFORTS or effort in levels:
            continue
        if effort in ("ultra", "persistent") and effort not in supported and not (cloud and live_levels is not None):
            continue
        levels.append(effort)
    entry["supported_reasoning_levels"] = [hints.get(x, {"effort": x, "description": x}) for x in levels]
    if entry.get("default_reasoning_level") not in levels:
        entry["default_reasoning_level"] = levels[0] if levels else None


def apply_codex_capabilities(entry, live, template, templates, limits):
    # Only an exact installed preset can supply model-specific instructions.
    # Never splice remote JSON into the CLI template (notably tools or prompts).
    if not template:
        for key in ('model_messages', 'availability_nux', 'upgrade', 'comp_hash', 'max_context_window',
                    'auto_compact_token_limit', 'service_tiers', 'additional_speed_tiers', 'default_service_tier'):
            entry.pop(key, None)
        entry['base_instructions'] = 'You are Codex, a coding agent.'
        entry['experimental_supported_tools'] = []
    if live.get('default_reasoning_level') in [v['effort'] for v in entry['supported_reasoning_levels']]:
        entry['default_reasoning_level'] = live['default_reasoning_level']
    context = next((v for v in (live.get('context_window'), limits.get('context'),
                                (template or {}).get('context_window'), 128000)
                    if type(v) is int and 1024 <= v <= 10000000))
    entry['context_window'] = context
    maximum = live.get('max_context_window', entry.get('max_context_window'))
    if type(maximum) is int and context <= maximum <= 10000000:
        entry['max_context_window'] = maximum
    elif 'max_context_window' in entry:
        entry['max_context_window'] = context
    compact = live.get('auto_compact_token_limit', entry.get('auto_compact_token_limit'))
    if type(compact) is int and 1024 <= compact < context:
        entry['auto_compact_token_limit'] = compact
    else:
        entry.pop('auto_compact_token_limit', None)
    percent = live.get('effective_context_window_percent')
    if type(percent) is int and 1 <= percent <= 100:
        entry['effective_context_window_percent'] = percent
    for key in ('supports_search_tool', 'supports_parallel_tool_calls', 'supports_reasoning_summaries',
                'supports_reasoning_effort_updates', 'supports_image_detail_original', 'support_verbosity'):
        if isinstance(live.get(key), bool):
            entry[key] = live[key]
    entry.setdefault('supports_parallel_tool_calls', True)
    if live.get('default_verbosity') in ('low', 'medium', 'high'):
        entry['default_verbosity'] = live['default_verbosity']
    elif entry.get('support_verbosity') is False:
        entry['default_verbosity'] = None
    if live.get('multi_agent_version') in ('v1', 'v2') and any(
            t.get('multi_agent_version') == live['multi_agent_version'] for t in templates):
        entry['multi_agent_version'] = live['multi_agent_version']
    inputs = live.get('input_modalities')
    if isinstance(inputs, list) and 'text' in inputs:
        known = {kind for t in templates for kind in t.get('input_modalities', [])}
        entry['input_modalities'] = [k for k in ('text', 'image', 'audio') if k in inputs and (not known or k in known)]
    tiers = live.get('service_tiers')
    if isinstance(tiers, list):
        entry['service_tiers'] = [{'id': t['id'], 'name': t['name'], 'description': t.get('description', '')}
                                  for t in tiers if isinstance(t, dict) and t.get('id') in ('priority', 'ultrafast', 'flex')
                                  and isinstance(t.get('name'), str) and isinstance(t.get('description', ''), str)]
        if not any(t['id'] == 'priority' for t in entry['service_tiers']):
            entry.pop('additional_speed_tiers', None)
        if entry.get('default_service_tier') not in [t['id'] for t in entry['service_tiers']]:
            entry.pop('default_service_tier', None)
    if isinstance(live.get('additional_speed_tiers'), list):
        known = {name for t in templates for name in t.get('additional_speed_tiers', [])}
        entry['additional_speed_tiers'] = [name for name in live['additional_speed_tiers'] if name in known]


def codex_catalog(home, model, extra=None, metadata=None, codex_home=None, authoritative=False,
                  codex_levels=None, capabilities=None, filename="magpie-models.json"):
    """Register magpie model ids so Codex's /model picker can select them."""
    try:
        proc = subprocess.run(
            ["bash", "-lic", 'export CODEX_HOME="$1"; codex debug models --bundled', "--",
             codex_home or os.path.join(home, ".codex")],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30, check=False,
        )
        data = json.loads(proc.stdout)
        templates = data.get("models", [])
    except Exception:
        templates = []
    if not templates:
        cache = os.path.join(codex_home or os.path.join(home, ".codex"), "models_cache.json")
        try:
            with open(cache, encoding="utf-8") as handle:
                templates = json.load(handle).get("models", [])
        except Exception:
            raise ValueError("Cannot load Codex model schema; catalog unchanged")
    templates = [m for m in templates if isinstance(m, dict) and isinstance(m.get("slug"), str)]
    if not templates:
        raise ValueError("Cannot load Codex model schema; catalog unchanged")
    by_slug = {m["slug"]: m for m in templates}
    supported = {level["effort"] for m in templates for level in m.get("supported_reasoning_levels", [])
                 if isinstance(level, dict) and isinstance(level.get("effort"), str)}
    # Selection belongs in config.toml. Inserting it first on apply changed
    # every following priority on the next authoritative sync.
    wanted = list(dict.fromkeys(s for s in extra or [] if isinstance(s, str) and MODEL.fullmatch(s)))
    if not authoritative and model and model not in wanted:
        wanted.insert(0, model)
    entries = []
    for priority, slug in enumerate(wanted):
        template = by_slug.get(slug) or by_slug.get(slug.rsplit("/", 1)[-1])
        entry = copy.deepcopy(template or templates[0])
        entry["slug"] = slug
        entry["display_name"] = slug + " (magpie)"
        cloud = filename == "magpie-cloud-models.json"
        entry["description"] = "Routed through the cloud Magpie gateway" if cloud else "Routed through the local magpie gateway"
        entry["visibility"] = "list"
        entry["supported_in_api"] = True
        entry["priority"] = priority
        info = (metadata or {}).get(slug, {})
        if not isinstance(info, dict):
            info = {}
        codex_reasoning(entry, info.get("variants"), (codex_levels or {}).get(slug), template is not None, supported, cloud)
        limits = info.get("limit")
        live = (capabilities or {}).get(slug, {})
        apply_codex_capabilities(entry, live if isinstance(live, dict) else {}, template, templates,
                                 limits if isinstance(limits, dict) else {})
        entries.append(entry)
    if filename not in ("magpie-models.json", "magpie-cloud-models.json"):
        raise ValueError("Invalid Codex catalog filename")
    target = os.path.join(codex_home or os.path.join(home, ".codex"), filename)
    os.makedirs(os.path.dirname(target), mode=0o700, exist_ok=True)
    content = (json.dumps({"models": entries}, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    if read_bytes(target) != content:
        atomic_write(target, content)
    return target


def codex_config(raw, port, model, catalog_path=None):
    """Keep the existing provider id so Codex keeps the same conversation space.

    Only the selected provider's endpoint/auth is redirected to the tunnel.
    """
    text = (raw or b"").decode("utf-8-sig")
    parsed = toml.loads(text)
    provider = parsed.get("model_provider", "OpenAI")
    if not isinstance(provider, str) or not provider or any(ord(char) < 32 for char in provider):
        raise ValueError("Invalid Codex provider ID")
    existing = parsed.get("model_catalog_json")
    if catalog_path and existing and os.path.expanduser(existing) != catalog_path:
        raise ValueError("Existing model_catalog_json needs manual merge")
    changes = {("model_provider",): provider, ("model",): model}
    if catalog_path:
        changes[("model_catalog_json",)] = catalog_path
    settings = {"name": "magpie", "base_url": "http://127.0.0.1:%d/v1" % port,
                "wire_api": "responses", "requires_openai_auth": False,
                "experimental_bearer_token": "magpie", "env_key": None,
                "env_key_instructions": None, "http_headers": None, "env_http_headers": None}
    changes.update({("model_providers", provider, key): value for key, value in settings.items()})
    return toml.update(text, changes).encode("utf-8")


DIRECT_PROVIDER = "panel_direct"
DIRECT_CLAUDE_ENV = ("ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
                     "ANTHROPIC_SMALL_FAST_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL",
                     "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL",
                     "ANTHROPIC_CUSTOM_HEADERS", "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
                     "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY")
CLAUDE_DIRECT_MANAGED_ENV = DIRECT_CLAUDE_ENV
CLAUDE_MODEL_ENV = frozenset(("ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL",
                              "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL",
                              "ANTHROPIC_DEFAULT_FABLE_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"))


def claude_managed_hash(raw):
    """Hash connection settings, leaving normal Claude model selection editable."""
    config = load_json(raw)
    env = config.get("env") if isinstance(config.get("env"), dict) else {}
    managed = {"env": {key: env.get(key) for key in CLAUDE_DIRECT_MANAGED_ENV if key not in CLAUDE_MODEL_ENV},
               "apiKeyHelper": config.get("apiKeyHelper")}
    return digest(json.dumps(managed, sort_keys=True, ensure_ascii=False).encode("utf-8"))


def claude_direct_state(raw, record):
    """Read the active direct Claude endpoint without returning credentials."""
    try:
        config = load_json(raw)
    except Exception:
        return {"provider": None, "baseUrl": None, "managedMatch": False}
    env = config.get("env") if isinstance(config.get("env"), dict) else {}
    managed_hash = record.get("managedHash")
    if managed_hash:
        managed_match = claude_managed_hash(raw) == managed_hash
    else:
        auth = record.get("auth")
        auth_key = "ANTHROPIC_API_KEY" if auth == "apiKey" else "ANTHROPIC_AUTH_TOKEN"
        other_key = "ANTHROPIC_AUTH_TOKEN" if auth == "apiKey" else "ANTHROPIC_API_KEY"
        managed_match = (env.get("ANTHROPIC_BASE_URL") == record.get("baseUrl") and
                         env.get("ANTHROPIC_MODEL") == record.get("model") and
                         isinstance(env.get(auth_key), str) and not env.get(other_key))
    return {
        "provider": record.get("provider") if isinstance(record.get("provider"), str) else None,
        "baseUrl": env.get("ANTHROPIC_BASE_URL") if isinstance(env.get("ANTHROPIC_BASE_URL"), str) else None,
        "managedMatch": managed_match,
    }


def direct_config(raw, tool, model, direct, allow_existing_provider=False):
    if not isinstance(direct, dict) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", direct.get("provider", "")):
        raise ValueError("Invalid direct provider")
    url = direct.get("baseUrl", "")
    parsed = urlsplit(url)
    if (not re.fullmatch(r"https://[A-Za-z0-9.-]+(?::[0-9]+)?(?:/[A-Za-z0-9._~/-]*)?", url)
            or not parsed.hostname or parsed.port == 0 or len(url) > 512
            or re.search(r"/(?:responses|messages|chat/completions)/*$", parsed.path, re.I)
            or any(part in (".", "..") for part in parsed.path.split("/"))):
        raise ValueError("Invalid direct HTTPS base URL")
    key = direct.get("apiKey", "")
    if not re.fullmatch(r"[!-~]{1,4096}", key) or key == "magpie":
        raise ValueError("Invalid direct API key")
    if tool == "codex":
        text = (raw or b"").decode("utf-8-sig")
        config = toml.loads(text)
        if DIRECT_PROVIDER in config.get("model_providers", {}) and not allow_existing_provider:
            raise ValueError("Existing panel_direct provider needs manual merge")
        # Keep previous providers and their auth separate from the direct connection.
        if direct.get("auth") not in ("apiKey", "bearer"):
            raise ValueError("Invalid Codex authentication type")
        provider = {"name": direct["provider"], "base_url": url, "wire_api": "responses",
                    "requires_openai_auth": False}
        if direct["auth"] == "apiKey":
            provider["http_headers"] = {"x-api-key": key}
        else:
            provider["experimental_bearer_token"] = key
        changes = {("model_provider",): DIRECT_PROVIDER, ("model",): model,
                   ("model_catalog_json",): direct.get("catalogPath"), ("openai_base_url",): None,
                   ("model_providers", DIRECT_PROVIDER): provider}
        return toml.update(text, changes).encode("utf-8")
    if direct.get("auth") not in ("apiKey", "bearer"):
        raise ValueError("Invalid Claude authentication type")
    config = load_json(raw)
    env = config.setdefault("env", {})
    if not isinstance(env, dict):
        raise ValueError("Claude env must be an object")
    for name in DIRECT_CLAUDE_ENV:
        env.pop(name, None)
    config.pop("apiKeyHelper", None)
    env.update(ANTHROPIC_BASE_URL=url, ANTHROPIC_MODEL=model)
    env["ANTHROPIC_API_KEY" if direct["auth"] == "apiKey" else "ANTHROPIC_AUTH_TOKEN"] = key
    config["model"] = model
    if direct.get("syncClaudeCatalog"):
        env["CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY"] = "1"
    return (json.dumps(config, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def codex_managed_hash(raw, full_provider=False):
    """Only integration fields, excluding the user's model and other CLI settings."""
    parsed = toml.loads((raw or b"").decode("utf-8-sig"))
    provider = parsed.get("model_provider")
    settings = parsed.get("model_providers", {}).get(provider, {})
    keys = ("name", "base_url", "wire_api", "requires_openai_auth", "experimental_bearer_token",
            "env_key", "env_key_instructions", "http_headers", "env_http_headers")
    managed = {"provider": provider, "catalog": parsed.get("model_catalog_json"),
               "settings": settings if full_provider and isinstance(settings, dict) else
               {key: settings[key] for key in keys if key in settings}}
    if full_provider and parsed.get("openai_base_url") is not None:
        managed["openaiBaseUrl"] = parsed.get("openai_base_url")
    return digest(json.dumps(managed, sort_keys=True, ensure_ascii=False).encode("utf-8"))


def codex_direct_state(raw, record, codex_home=None):
    """Read the active direct provider from disk without exposing credentials."""
    try:
        parsed = toml.loads((raw or b"").decode("utf-8-sig"))
    except Exception:
        return {"providerId": None, "provider": None, "baseUrl": None, "managedMatch": False}
    provider_id = parsed.get("model_provider")
    providers = parsed.get("model_providers", {})
    provider = providers.get(provider_id, {}) if isinstance(providers, dict) else {}
    if not isinstance(provider, dict):
        provider = {}
    managed_hash = record.get("managedHash")
    auth = record.get("auth")
    headers = provider.get("http_headers")
    auth_shape = (auth == "bearer" and isinstance(provider.get("experimental_bearer_token"), str)
                  and bool(provider.get("experimental_bearer_token"))) or (
                  auth == "apiKey" and isinstance(headers, dict) and isinstance(headers.get("x-api-key"), str)
                  and bool(headers.get("x-api-key")))
    provider_match = (provider_id == record.get("managedProvider") and
                      provider.get("name") == record.get("provider") and
                      provider.get("base_url") == record.get("baseUrl") and
                      provider.get("wire_api") == "responses" and
                      provider.get("requires_openai_auth") is False and auth_shape)
    catalog_match = True
    if record.get("provider") == "magpie-cloud":
        catalog = parsed.get("model_catalog_json")
        if codex_home is None:
            catalog_match = isinstance(catalog, str) and bool(catalog)
        else:
            expected = os.path.join(os.path.realpath(codex_home), "magpie-cloud-models.json")
            try:
                catalog_match = (isinstance(catalog, str) and
                                 os.path.realpath(os.path.expanduser(catalog)) == expected)
            except (OSError, ValueError):
                catalog_match = False
    hash_match = (not managed_hash or
                  codex_managed_hash(raw, record.get("mode") == "direct") == managed_hash)
    # Hashes can faithfully describe a broken legacy config, so also validate
    # the provider Codex actually selects and the cloud catalog it should load.
    managed_match = bool(provider_match and catalog_match and hash_match)
    return {
        "providerId": provider_id if isinstance(provider_id, str) else None,
        "provider": provider.get("name") if isinstance(provider.get("name"), str) else None,
        "baseUrl": provider.get("base_url") if isinstance(provider.get("base_url"), str) else None,
        "managedMatch": managed_match,
    }


CODEX_PROVIDER_FIELDS = ("name", "base_url", "wire_api", "requires_openai_auth", "experimental_bearer_token",
                        "env_key", "env_key_instructions", "http_headers", "env_http_headers")
CLAUDE_ENV_FIELDS = ("ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_MODEL",
                     "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
                     "CLAUDE_CODE_MAX_OUTPUT_TOKENS")


def restore_codex_managed_fields(current, original, record):
    current_text = (current or b"").decode("utf-8-sig")
    current_parsed = toml.loads(current_text)
    baseline = toml.loads((original or b"").decode("utf-8-sig"))
    provider = record.get("managedProvider") or baseline.get("model_provider") or "OpenAI"
    current_providers = current_parsed.get("model_providers", {})
    original_providers = baseline.get("model_providers", {})
    current_provider = current_providers.get(provider, {}) if isinstance(current_providers, dict) else {}
    original_provider = original_providers.get(provider, {}) if isinstance(original_providers, dict) else {}
    if not isinstance(current_provider, dict):
        current_provider = {}
    if not isinstance(original_provider, dict):
        original_provider = {}
    changes = {
        ("model_provider",): baseline.get("model_provider"),
        ("model",): baseline.get("model"),
        ("model_catalog_json",): baseline.get("model_catalog_json"),
    }
    if record.get("mode") == "direct":
        changes[("openai_base_url",)] = baseline.get("openai_base_url")
        if set(current_providers) == {DIRECT_PROVIDER} and "model_providers" not in baseline:
            changes[("model_providers",)] = None
        elif DIRECT_PROVIDER in current_providers:
            changes[("model_providers", DIRECT_PROVIDER)] = None
        return toml.update(current_text, changes).encode("utf-8")
    if (provider in current_providers and provider not in original_providers
            and not set(current_provider).difference(CODEX_PROVIDER_FIELDS)):
        # Removing the last dotted key also removes its implicit table in TOML.
        table = ("model_providers",) if len(current_providers) == 1 and "model_providers" not in baseline else ("model_providers", provider)
        changes[table] = None
    else:
        changes.update({("model_providers", provider, key): original_provider.get(key) for key in CODEX_PROVIDER_FIELDS
                        if key in current_provider or key in original_provider})
    return toml.update(current_text, changes).encode("utf-8")


def restore_claude_managed_fields(current, original, record):
    config = load_json(current)
    baseline = load_json(original) if original is not None else {}
    current_env = config.setdefault("env", {})
    original_env = baseline.get("env", {})
    if not isinstance(current_env, dict) or not isinstance(original_env, dict):
        raise ValueError("Claude env must be an object for safe field-level restore")
    direct = record.get("mode") == "direct"
    for key in DIRECT_CLAUDE_ENV if direct else CLAUDE_ENV_FIELDS:
        if key in ('CLAUDE_CODE_MAX_OUTPUT_TOKENS', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'):
            # Only old activations owned these keys. Do not undo a user's edits.
            legacy = '32768' if key == 'CLAUDE_CODE_MAX_OUTPUT_TOKENS' else '1'
            owned = not record.get('nativeClaudeDefaults') or (
                key == 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC' and record.get('legacyTrafficManaged'))
            if not owned or current_env.get(key) != legacy:
                continue
        if key in original_env:
            current_env[key] = original_env[key]
        else:
            current_env.pop(key, None)
    if not baseline.get("env") and not current_env:
        config.pop("env", None)

    if "model" in baseline:
        config["model"] = baseline["model"]
    else:
        config.pop("model", None)

    if direct:
        if "apiKeyHelper" in baseline:
            config["apiKeyHelper"] = baseline["apiKeyHelper"]
        else:
            config.pop("apiKeyHelper", None)
        return (json.dumps(config, indent=2, ensure_ascii=False) + "\n").encode("utf-8")

    permissions = config.get("permissions")
    original_permissions = baseline.get("permissions")
    if permissions is not None and not isinstance(permissions, dict):
        raise ValueError("Claude permissions must be an object for safe field-level restore")
    if isinstance(permissions, dict):
        if isinstance(original_permissions, dict) and "defaultMode" in original_permissions:
            permissions["defaultMode"] = original_permissions["defaultMode"]
        else:
            permissions.pop("defaultMode", None)
        if not permissions and not isinstance(original_permissions, dict):
            config.pop("permissions", None)

    current_settings = config.get("modelSettings")
    original_settings = baseline.get("modelSettings")
    if current_settings is not None and not isinstance(current_settings, dict):
        raise ValueError("Claude modelSettings must be an object for safe field-level restore")
    if original_settings is not None and not isinstance(original_settings, dict):
        raise ValueError("Original Claude modelSettings is not an object")
    model_names = record.get("managedModels") or ([record.get("model")] if record.get("model") else [])
    if current_settings is None and isinstance(original_settings, dict) and model_names:
        current_settings = config.setdefault("modelSettings", {})
    if current_settings is not None:
        for model in model_names:
            if not isinstance(model, str) or not MODEL.fullmatch(model):
                continue
            entry = current_settings.get(model)
            if entry is not None and not isinstance(entry, dict):
                raise ValueError("Claude modelSettings entry must be an object for safe field-level restore")
            original_entry = original_settings.get(model, {}) if isinstance(original_settings, dict) else {}
            if not isinstance(original_entry, dict):
                original_entry = {}
            if 'managedWindows' in record and (model not in record['managedWindows'] or not entry or
                                               entry.get('autoCompactWindow') != record['managedWindows'][model]):
                continue
            if "autoCompactWindow" in original_entry:
                current_settings.setdefault(model, {})["autoCompactWindow"] = original_entry["autoCompactWindow"]
            elif isinstance(entry, dict):
                entry.pop("autoCompactWindow", None)
                if not entry and (not isinstance(original_settings, dict) or model not in original_settings):
                    current_settings.pop(model, None)
        if not current_settings and not isinstance(original_settings, dict):
            config.pop("modelSettings", None)
    return (json.dumps(config, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def codex_catalog_compatible(raw, record, codex_home):
    if digest(raw) == record.get("appliedHash"):
        return True
    expected = record.get("managedHash")
    if not expected:
        # Older activations saved only a whole-file hash. Reconstruct their
        # managed fields from the verified original; never bless the user's edits
        # as the new restore baseline just to let a catalog-only sync proceed.
        if "originalExists" not in record or not record.get("port") or not record.get("model"):
            return False
        source = read_bytes(record["backup"]) if record["originalExists"] else None
        if digest(source) != record.get("originalHash"):
            return False
        expected = codex_managed_hash(codex_config(source, record["port"], record["model"],
                                                   os.path.join(codex_home, "magpie-models.json")))
    return codex_managed_hash(raw) == expected


class ClaudeCacheError(ValueError):
    code = "claude-cache"


def discover_claude_models(port):
    # Claude-compatible gateways may expose the complete Magpie catalog.
    # The Claude client sends the selected ID through the Anthropic protocol,
    # so filtering by the display name would silently hide valid routes.
    import http.client
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        connection.request("GET", "/v1/models?limit=1000", headers={
            "User-Agent": "claude-cli/2.1.354 (external, cli)",
            "Authorization": "Bearer magpie", "anthropic-version": "2023-06-01",
        })
        response = connection.getresponse()
        if response.status != 200:
            raise ValueError("Claude model discovery failed (HTTP %s)" % response.status)
        limit = 16 * 1024 * 1024
        raw = response.read(limit + 1)
        if len(raw) > limit:
            raise ValueError("Oversized Claude catalog")
        payload = json.loads(raw)
    finally:
        connection.close()
    if not isinstance(payload, dict) or payload.get("has_more") or not isinstance(payload.get("data"), list):
        raise ValueError("Incomplete Claude gateway catalog")
    models = []
    for item in payload["data"]:
        name = item.get("id") if isinstance(item, dict) else None
        if not isinstance(name, str) or not MODEL.fullmatch(name):
            raise ValueError("Invalid Claude gateway model alias")
        models.append({key: item[key] for key in ("id", "display_name", "description")
                       if isinstance(item.get(key), str) and item[key]})
    return models


def sync_claude_cache(home, port, expected_count, discovered_models=None):
    # Only maintain an existing Claude cache bound to this exact tunnel.
    directory = os.path.join(home, ".claude", "cache")
    file = os.path.join(directory, "gateway-models.json")
    if os.path.realpath(directory) != os.path.abspath(directory) or os.path.islink(file):
        return None, False
    raw = read_bytes(file)
    if raw is None:
        return None, False
    cache = load_json(raw)
    expected_base = "http://127.0.0.1:%d" % port
    if ((cache.get("baseUrl") != expected_base and not cache.get("magpiePanelManaged"))
            or not isinstance(cache.get("models"), list)):
        return None, False
    if not expected_count:
        return None, False
    models = discovered_models if discovered_models is not None else discover_claude_models(port)
    ids = [item["id"] for item in models]
    if not models or len(set(ids)) != len(ids):
        raise ValueError("Claude gateway catalog is empty or contains duplicate IDs; previous cache retained")
    previous = cache["models"]
    if (len(previous) == len(models) and all(isinstance(m, dict) and isinstance(m.get("id"), str) for m in previous)
            and {m["id"]: m for m in previous} == {m["id"]: m for m in models}):
        return len(models), False
    if read_bytes(file) != raw:
        raise ValueError("Claude updated its cache concurrently; retry sync")
    cache.update(baseUrl=expected_base, models=models, fetchedAt=int(time.time() * 1000), magpiePanelManaged=True)
    atomic_write(file, json.dumps(cache, ensure_ascii=False).encode("utf-8"))
    if load_json(read_bytes(file)).get("models") != models:
        raise ValueError("Claude model cache verification failed")
    return len(models), True


class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Do not forward gateway credentials to an endpoint redirect target."""
    def redirect_request(self, request, file_pointer, code, message, headers, new_url):
        return None


def discover_direct_claude_models(direct):
    """Read a complete Claude-compatible catalog from a cloud direct endpoint."""
    base = str(direct.get("baseUrl", "")).rstrip("/")
    if not re.search(r"/v1$", base, re.I):
        base += "/v1"
    headers = {"Accept": "application/json", "anthropic-version": "2023-06-01",
               "User-Agent": "claude-cli/2.1.354 (external, cli)"}
    if direct.get("auth") == "apiKey":
        headers["x-api-key"] = direct.get("apiKey", "")
    else:
        headers["Authorization"] = "Bearer " + direct.get("apiKey", "")
    opener = urllib.request.build_opener(NoRedirectHandler())
    models = []
    seen = set()
    cursor = None
    seen_cursors = set()
    try:
        for _ in range(100):
            query = {"limit": 1000}
            if cursor:
                query["after_id"] = cursor
            request = urllib.request.Request(base + "/models?" + urlencode(query), headers=headers)
            try:
                with opener.open(request, timeout=12) as response:
                    status_code = response.getcode()
                    if status_code != 200:
                        raise ValueError("Claude direct model discovery failed (HTTP %s)" % status_code)
                    raw = response.read(16 * 1024 * 1024 + 1)
            except urllib.error.HTTPError as error:
                raise ValueError("Claude direct model discovery failed (HTTP %s)" % error.code) from error
            if len(raw) > 16 * 1024 * 1024:
                raise ValueError("Claude direct model discovery returned an oversized catalog")
            payload = json.loads(raw.decode("utf-8"))
            if not isinstance(payload, dict) or not isinstance(payload.get("data"), list):
                raise ValueError("Claude direct model discovery returned an incomplete catalog")
            page_ids = []
            for item in payload["data"]:
                if not isinstance(item, dict):
                    raise ValueError("Claude direct model discovery returned an invalid model entry")
                model_id = item.get("id") or item.get("name")
                if not isinstance(model_id, str) or not MODEL.fullmatch(model_id):
                    raise ValueError("Claude direct model discovery returned an invalid model ID")
                if model_id in seen:
                    raise ValueError("Claude direct model discovery returned a duplicate model ID")
                seen.add(model_id)
                page_ids.append(model_id)
                models.append({key: item[key] for key in ("id", "display_name", "description")
                               if isinstance(item.get(key), str) and item[key]})
                if len(models) > 10000:
                    raise ValueError("Claude direct model discovery returned too many models")
            if payload.get("has_more") is not True:
                break
            next_cursor = payload.get("last_id") or payload.get("after_id") or (page_ids[-1] if page_ids else None)
            if not isinstance(next_cursor, str) or not next_cursor or next_cursor in seen_cursors or next_cursor == cursor:
                raise ValueError("Claude direct model discovery returned an invalid pagination cursor")
            seen_cursors.add(next_cursor)
            cursor = next_cursor
        else:
            raise ValueError("Claude direct model discovery exceeded the pagination limit")
    except urllib.error.URLError as error:
        raise ValueError("Claude direct model discovery failed") from error
    except (TimeoutError, OSError) as error:
        raise ValueError("Claude direct model discovery failed") from error
    if not models:
        raise ValueError("Claude direct model discovery returned no models")
    return models


def prepare_direct_claude_cache(home, base_url, models, allow_managed_migration=False):
    directory = os.path.join(home, ".claude", "cache")
    file = os.path.join(directory, "gateway-models.json")
    if os.path.realpath(directory) != os.path.abspath(directory) or os.path.islink(file):
        raise ValueError("Refusing symlink Claude model cache")
    raw = read_bytes(file)
    cache = load_json(raw) if raw is not None else {}
    if not isinstance(cache.get("models", []), list):
        raise ValueError("Claude model cache is invalid")
    if (raw is not None and cache.get("baseUrl") != base_url
            and not cache.get("magpiePanelManaged") and not allow_managed_migration):
        raise ValueError("Claude model cache belongs to another source; refusing overwrite")
    if (raw is not None and cache.get("baseUrl") == base_url and cache.get("models") == models
            and cache.get("magpiePanelManaged") is True):
        encoded = raw
    else:
        updated = dict(cache, baseUrl=base_url, models=models, fetchedAt=int(time.time() * 1000), magpiePanelManaged=True)
        encoded = json.dumps(updated, ensure_ascii=False).encode("utf-8")
    return {"file": file, "previous": raw, "encoded": encoded, "count": len(models),
            "changed": raw != encoded, "baseUrl": base_url, "models": models}


def prepare_t3_claude_cache(home, models):
    """Prepare a T3 Claude provider catalog without changing user model preferences."""
    file = os.path.join(home, ".t3", "caches", "claudeAgent.json")
    state_file = os.path.join(home, ".t3", "userdata", "claude-magpie-catalog-sync.json")
    if not os.path.exists(file):
        return None
    raw = read_bytes(file)
    cache = load_json(raw)
    if not isinstance(cache, dict) or not isinstance(cache.get("models"), list):
        raise ValueError("T3 Claude model cache is invalid")
    normalized = []
    seen = set()
    for item in models:
        model_id = item.get("id") if isinstance(item, dict) else None
        if not isinstance(model_id, str) or not MODEL.fullmatch(model_id) or model_id in seen:
            raise ValueError("Claude gateway catalog contains an invalid or duplicate model ID")
        seen.add(model_id)
        name = item.get("display_name") if isinstance(item.get("display_name"), str) else model_id
        normalized.append({"slug": model_id, "name": name})
    if not normalized:
        raise ValueError("Claude gateway catalog is empty")

    state_raw = read_bytes(state_file)
    state = load_json(state_raw) if state_raw is not None else {}
    managed_ids = set(state.get("modelIds") or []) if isinstance(state, dict) else set()
    current_by_id = {}
    preserved = []
    for item in cache["models"]:
        if not isinstance(item, dict):
            raise ValueError("T3 Claude model cache contains an invalid entry")
        model_id = item.get("slug") or item.get("id")
        if not isinstance(model_id, str):
            preserved.append(item)
            continue
        if model_id in managed_ids and model_id not in seen:
            continue
        current_by_id[model_id] = item
        preserved.append(item)
    for item in normalized:
        model_id = item["slug"]
        existing = current_by_id.get(model_id)
        if model_id in managed_ids or existing is None:
            current_by_id[model_id] = item
            if existing is not None:
                preserved = [candidate for candidate in preserved
                             if (candidate.get("slug") or candidate.get("id")) != model_id]
                preserved.append(item)
        else:
            # Preserve a user's custom metadata for an already registered model.
            current_by_id[model_id] = existing
    for item in normalized:
        model_id = item["slug"]
        if not any((candidate.get("slug") or candidate.get("id")) == model_id for candidate in preserved):
            preserved.append(item)
    updated = dict(cache)
    updated["models"] = preserved
    encoded = json.dumps(updated, ensure_ascii=False).encode("utf-8")
    next_state = {"modelIds": [item["slug"] for item in normalized],
                  "syncedAt": int(time.time() * 1000)}
    state_encoded = (state_raw if isinstance(state, dict) and state.get("modelIds") == next_state["modelIds"]
                     else json.dumps(next_state, ensure_ascii=False).encode("utf-8"))
    changed = raw != encoded or state_raw != state_encoded
    return {"file": file, "previous": raw, "encoded": encoded,
            "stateFile": state_file, "statePrevious": state_raw,
            "stateEncoded": state_encoded, "count": len(normalized),
            "changed": changed, "models": normalized}


def restore_file_bytes(file, raw):
    atomic_write(file, raw)


def commit_t3_claude_cache(plan):
    if plan is None:
        return None, False
    if not plan["changed"]:
        return plan["count"], False
    try:
        atomic_write(plan["file"], plan["encoded"])
        atomic_write(plan["stateFile"], plan["stateEncoded"])
        verified = load_json(read_bytes(plan["file"]))
        ids = {item.get("slug") for item in verified.get("models", [])
               if isinstance(item, dict) and isinstance(item.get("slug"), str)}
        if not {item["slug"] for item in plan["models"]}.issubset(ids):
            raise ValueError("T3 Claude model cache verification failed")
    except Exception:
        try:
            restore_file_bytes(plan["file"], plan["previous"])
            restore_file_bytes(plan["stateFile"], plan["statePrevious"])
        except Exception as rollback_error:
            raise ValueError("T3 Claude cache update failed and rollback could not be fully verified") from rollback_error
        raise
    return plan["count"], True


def claude_gateway_matches(raw, record):
    env = load_json(raw).get("env")
    return (isinstance(env, dict) and env.get("ANTHROPIC_BASE_URL") == "http://127.0.0.1:%s" % record.get("port")
            and env.get("ANTHROPIC_AUTH_TOKEN") == "magpie" and "ANTHROPIC_API_KEY" not in env
            and env.get("CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY") == "1")


def migrate_claude_defaults(raw, record):
    """Undo legacy overrides only while both files still match the panel's hashes."""
    if record.get('nativeClaudeDefaults') or 'originalExists' not in record or digest(raw) != record.get('appliedHash'):
        return raw
    original = read_bytes(record['backup']) if record['originalExists'] else None
    if digest(original) != record.get('originalHash'):
        raise ValueError('Backup changed; refusing Claude defaults migration')
    baseline, config = load_json(original), load_json(raw)
    env = config.get('env', {})
    key = 'CLAUDE_CODE_MAX_OUTPUT_TOKENS'
    if env.get(key) == '32768':
        if key in baseline.get('env', {}):
            env[key] = baseline['env'][key]
        else:
            env.pop(key)
    # Never enable network traffic on an automatic sync. Keep ownership for restore.
    record['legacyTrafficManaged'] = env.get('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC') == '1'
    tracked = record.setdefault('managedWindows', {})
    for name in record.get('managedModels') or [record.get('model')]:
        entry = config.get('modelSettings', {}).get(name, {})
        previous = baseline.get('modelSettings', {}).get(name, {})
        if 'autoCompactWindow' in previous:
            entry['autoCompactWindow'] = previous['autoCompactWindow']
            tracked.pop(name, None)
        elif 'autoCompactWindow' in entry:
            tracked[name] = entry['autoCompactWindow']
    record['nativeClaudeDefaults'] = True
    if config == load_json(raw):
        return raw
    return (json.dumps(config, indent=2, ensure_ascii=False) + '\n').encode('utf-8')


def claude_config(raw, port, model, window=None, windows=None, bypass=False,
                  original_default_mode=None, restore_bypass=False, catalog_record=None, managed_windows=None):
    config = load_json(raw)
    try:
        window = max(100000, min(1000000, int(window)))
    except (TypeError, ValueError):
        window = 400000
    # Claude Code reads the compaction window per model; a top-level key is ignored.
    settings = config.get("modelSettings", {})
    if not isinstance(settings, dict):
        raise ValueError("Claude modelSettings must be an object")
    entries = {model: window}
    for name, value in (windows or {}).items():
        if isinstance(name, str) and MODEL.fullmatch(name):
            try:
                value = int(value)
            except (TypeError, ValueError):
                continue
            if 100000 <= value <= 1000000:
                entries[name] = value
    for name, value in entries.items():
        entry = settings.get(name, {})
        if not isinstance(entry, dict):
            raise ValueError("Claude modelSettings entry must be an object")
        # Only update thresholds that the panel set and the user hasn't changed.
        if catalog_record is not None and name in (catalog_record.get('managedModels') or [catalog_record.get('model')]):
            tracked = catalog_record.get('managedWindows', {})
            if name not in tracked or entry.get('autoCompactWindow') != tracked[name]:
                continue  # User preference, deletion or an edited legacy file with no per-field baseline.
        elif 'autoCompactWindow' in entry:
            continue
        # Leave room for generation and prompt growth before reaching the upstream limit.
        reserve = max(50000, min(80000, int(value * 0.2)))
        entry["autoCompactWindow"] = max(100000, value - reserve)
        settings[name] = entry
        config['modelSettings'] = settings
        if managed_windows is not None:
            managed_windows[name] = entry['autoCompactWindow']
    env = config.setdefault("env", {})
    if not isinstance(env, dict):
        raise ValueError("Claude env must be an object")
    if catalog_record is not None:
        # Claude's picker writes its own alias in "model". Only move our default.
        if config.get("model") == catalog_record.get("model"):
            config["model"] = model
        env["ANTHROPIC_MODEL"] = model
        if config == load_json(raw):
            return raw
        return (json.dumps(config, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    env.pop("ANTHROPIC_API_KEY", None)
    env.update({
        "ANTHROPIC_BASE_URL": "http://127.0.0.1:%d" % port,
        "ANTHROPIC_AUTH_TOKEN": "magpie",
        "ANTHROPIC_MODEL": model,
        "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY": "1",
    })
    config["model"] = model
    permissions = config.get("permissions")
    if bypass:
        if permissions is None:
            permissions = config.setdefault("permissions", {})
        if not isinstance(permissions, dict):
            raise ValueError("Claude permissions must be an object")
        permissions["defaultMode"] = "bypassPermissions"
    elif restore_bypass and permissions is not None:
        if not isinstance(permissions, dict):
            raise ValueError("Claude permissions must be an object")
        if original_default_mode is None:
            permissions.pop("defaultMode", None)
        else:
            permissions["defaultMode"] = original_default_mode
    return (json.dumps(config, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def paths(home, tool, codex_home=None):
    return os.path.join(codex_home or os.path.join(home, ".codex"), "config.toml") if tool == "codex" else os.path.join(home, ".claude/settings.json")


def state_directory(home, tool, codex_home):
    directory = os.path.join(home, ".config/magpie-panel/native")
    if tool == "codex" and codex_home != os.path.realpath(os.path.join(home, ".codex")):
        directory = os.path.join(directory, digest(codex_home.encode("utf-8"))[:16])
    return directory


def bridge_files(home):
    root = Path(home).resolve()
    userdata = root / ".t3" / "userdata"
    if userdata.resolve() != userdata:
        raise ValueError("Refusing symlink T3 settings directory")
    return (userdata / "settings.json", userdata / "antigravity-magpie-cloud.json",
            root / ".t3/tools/antigravity-magpie/bin/agy")


def t3_agy_managed(home):
    settings, _, binary = bridge_files(home)
    if not binary.is_file():
        return False
    config = load_json(read_bytes(settings))
    providers = config.get("providerInstances") or config.get("providers")
    provider = providers.get("antigravity") if isinstance(providers, dict) else None
    if not isinstance(provider, dict) or provider.get("driver") != "antigravity" or provider.get("enabled") is not True:
        return False
    cfg = provider.get("config")
    path = cfg.get("binaryPath") if isinstance(cfg, dict) else None
    return isinstance(path, str) and os.path.normcase(os.path.abspath(path)) == os.path.normcase(str(binary))


def t3_agy_cloud(home):
    if not t3_agy_managed(home):
        return False
    _, file, _ = bridge_files(home)
    value = load_json(read_bytes(file))
    return (isinstance(value.get("baseUrl"), str) and isinstance(value.get("apiKey"), str)
            and value.get("auth") in ("bearer", "apiKey"))


def status(home, tool, state_dir, codex_home=None):
    file = paths(home, tool, codex_home)
    read_error = False
    try:
        raw = read_bytes(file)
    except Exception:
        raw = None
        read_error = True
    record_file = os.path.join(state_dir, tool + ".json")
    record = load_json(read_bytes(record_file))
    active = record.get("active", False)
    model = record.get("model")
    parse_error = read_error
    direct_state = {"providerId": None, "provider": None, "baseUrl": None, "managedMatch": True}
    if active and tool == "codex":
        try:
            parsed = toml.loads((raw or b"").decode("utf-8-sig"))
            model = parsed.get("model", model)
        except Exception:
            parsed = {}
            parse_error = True
    changed = bool(active and digest(raw) != record.get("appliedHash"))
    direct = active and record.get("mode") == "direct"
    if direct and tool == "codex":
        direct_state = codex_direct_state(raw, record, codex_home)
    if direct and tool == "claude":
        direct_state = claude_direct_state(raw, record)
    managed_mismatch = bool(direct and tool in ("codex", "claude") and not direct_state["managedMatch"])
    if direct and tool == "claude":
        try:
            model = load_json(raw).get("model", model)
        except Exception:
            parse_error = True
    try:
        if tool == "codex" and record.get("managedHash"):
            compatible = codex_managed_hash(raw, record.get("mode") == "direct") == record.get("managedHash")
        else:
            compatible = (codex_catalog_compatible(raw, record, codex_home) if tool == "codex"
                          else claude_gateway_matches(raw, record))
    except Exception:
        compatible = False
        parse_error = True
    conflict = (parse_error or managed_mismatch or (changed and not direct and not compatible))
    cloud = direct and record.get("provider") == "magpie-cloud"
    provider_name = direct_state["provider"] or (record.get("provider") if direct else None)
    base_url = direct_state["baseUrl"] or (record.get("baseUrl") if direct else None)
    return {
        "active": bool(active),
        "mode": "direct" if direct else "gateway" if active else "original",
        "cloud": bool(cloud),
        **({"provider": provider_name, "baseUrl": base_url, "auth": record["auth"],
            "configurationMismatch": managed_mismatch} if direct else {}),
        "changed": changed,
        "conflict": conflict,
        "canRestore": bool(active and not conflict and (cloud or digest(raw) == record.get("appliedHash"))),
        "file": file,
        "port": record.get("port") if active else None,
        "model": model if active else None,
        "backup": record.get("backup") if active else None,
    }


def rolling_backup(file, raw):
    """Remove any legacy rolling or timestamped panel backups without creating new ones."""
    base = os.path.basename(file) + ".magpie-panel."
    directory = os.path.dirname(file)
    try:
        for name in os.listdir(directory):
            if name == os.path.basename(file) + ".magpie-panel.bak" or (
                name.startswith(base) and name.endswith(".bak") and re.search(r"\.before-(?:restore|update)\.\d+\.bak$", name)
            ):
                try:
                    os.unlink(os.path.join(directory, name))
                except OSError:
                    pass
    except OSError:
        pass
    return None


def dispatch(request, home=None):
    home = home or os.path.expanduser("~")
    codex_home = os.path.realpath(os.path.expanduser(request.get("codexHome") or os.environ.get("CODEX_HOME") or os.path.join(home, ".codex")))
    action = request.get("action")
    if action == "cli-status":
        tool = request.get("tool")
        if tool not in ("codex", "claude"):
            raise ValueError("Invalid CLI")
        return status(home, tool, state_directory(home, tool, codex_home), codex_home)
    if action == "sync-batch":
        requests = request.get("requests")
        if not isinstance(requests, list) or len(requests) > 16:
            raise ValueError("Invalid native sync batch")
        results = []
        for item in requests:
            if not isinstance(item, dict):
                results.append({"ok": False, "action": "", "error": "Invalid sync action"})
                continue
            try:
                results.append({"ok": True, "action": item.get("action", ""),
                                "syncTarget": item.get("syncTarget"), "data": dispatch(item, home)})
            except Exception as error:
                results.append({"ok": False, "action": item.get("action", ""), "error": str(error),
                                "syncTarget": item.get("syncTarget"), "errorCode": getattr(error, "code", None)})
        return {"results": results}
    agy_spec = importlib.util.spec_from_file_location('magpie_agy', os.path.join(os.path.dirname(__file__), 'tools/agy-config.py'))
    agy = importlib.util.module_from_spec(agy_spec)
    agy_spec.loader.exec_module(agy)
    agygw_spec = importlib.util.spec_from_file_location('magpie_agygw', os.path.join(os.path.dirname(__file__), 'tools/agy-gateway.py'))
    agygw = importlib.util.module_from_spec(agygw_spec)
    agygw_spec.loader.exec_module(agygw)
    if request.get('tool') == 'agy' or action in ('agy-catalog', 'agy-cloud'):
        return agy.dispatch(request, home, _TRANSACTION.get())
    if request.get('tool') == 'agy-gateway' or action in ('agy-gateway-catalog', 'agy-gateway-cloud'):
        return agygw.dispatch(request, home, _TRANSACTION.get())
    if action in ("opencode-catalog", "opencode-cloud"):
        spec = importlib.util.spec_from_file_location("sync_opencode", os.path.join(os.path.dirname(__file__), "tools/sync-opencode.py"))
        helper = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(helper)
        return helper.sync(os.path.join(home, ".config/opencode/opencode.json"), request.get("section"),
                           request.get("provider"), request.get("authoritative", True), request.get("legacyProvider"),
                           request.get("providerName", "magpie"), request.get("legacyProviderName"))
    if action == "daemon-restart":
        parsed = toml.loads((read_bytes(paths(home, "codex", codex_home)) or b"").decode("utf-8-sig"))
        spec = importlib.util.spec_from_file_location("codex_daemon", os.path.join(os.path.dirname(__file__), "tools/codex-daemon.py"))
        daemon = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(daemon)
        if request.get("automatic") and not request.get("force"):
            active = daemon.active_threads(codex_home)
            if active:
                return {"deferred": True, "activeThreads": len(active)}
        return daemon.restart(codex_home, parsed, force=bool(request.get('force')))
    if action == "status":
        result = {tool: status(home, tool, state_directory(home, tool, codex_home), codex_home) for tool in ("codex", "claude")}
        result['agy'] = agy.status(home)
        result['agy-gateway'] = agygw.status(home)
        try:
            result['t3AgyCloud'] = t3_agy_cloud(home)
        except (ValueError, OSError):
            # A present but edited bridge configuration must not be refreshed by a tunnel sync.
            result['t3AgyCloud'] = os.path.lexists(os.path.join(home, '.t3/userdata/antigravity-magpie-cloud.json'))
        return result
    if action == "claude-catalog":
        state_dir = state_directory(home, "claude", codex_home)
        file = paths(home, "claude", codex_home)
        raw = read_bytes(file)
        record_file = os.path.join(state_dir, "claude.json")
        record = load_json(read_bytes(record_file))
        if not record.get("active") or record.get("mode") == "direct":
            return {"skipped": True, "native": status(home, "claude", state_dir, codex_home)}
        edited = digest(raw) != record.get("appliedHash")
        if edited and not claude_gateway_matches(raw, record):
            raise ValueError("Configuration changed after activation; refusing Claude catalog update")
        models = list(dict.fromkeys(request.get("extra") or []))
        if any(not isinstance(m, str) or not MODEL.fullmatch(m) for m in models):
            raise ValueError("Invalid model")
        current_model = record.get("model") or ""
        fallback_model = request.get("model") or ""
        model = current_model if (current_model and (not models or current_model in models)) else (fallback_model or (models[0] if models else current_model))
        if not isinstance(model, str) or not MODEL.fullmatch(model):
            raise ValueError("Invalid model")
        port = record.get("port")
        if not isinstance(port, int) or isinstance(port, bool) or not 1024 <= port <= 65535:
            raise ValueError("Invalid port")
        window = request.get("contextWindow")
        limits = ((request.get("metadata") or {}).get(model) or {}).get("limit") or {}
        try:
            window = int(limits.get("context")) or window
        except (TypeError, ValueError):
            pass
        source = migrate_claude_defaults(raw, record)
        managed_windows = dict(record.get('managedWindows', {}))
        updated = claude_config(source, port, model, window, request.get("windows"), catalog_record=record,
                                managed_windows=managed_windows)
        changed = updated != raw
        if changed:
            if read_bytes(file) != raw:
                raise ValueError("Configuration changed after activation; refusing concurrent Claude update")
            atomic_write(file, updated)
            # Keep the restore guard if we merged into an externally edited file.
            if not edited:
                record["appliedHash"] = digest(updated)
            record['managedWindows'] = managed_windows
            managed = set(record.get("managedModels") or [current_model])
            managed.update(name for name in (request.get("windows") or {}) if MODEL.fullmatch(name))
            record.update({"model": model, "managedModels": sorted(managed | {model})})
            atomic_write(record_file, json.dumps(record).encode("utf-8"))
        t3_models = None
        t3_cache_file = os.path.join(home, ".t3", "caches", "claudeAgent.json")
        if os.path.exists(t3_cache_file):
            t3_models = discover_claude_models(port)
        try:
            cache_count, refreshed = sync_claude_cache(home, port, len(models), t3_models)
        except Exception as error:
            raise ClaudeCacheError("Claude gateway cache verification failed: %s" % error) from error
        t3_plan = prepare_t3_claude_cache(home, t3_models or []) if t3_models is not None else None
        t3_cache_count, t3_cache_changed = commit_t3_claude_cache(t3_plan)
        return {"changed": changed or refreshed or t3_cache_changed, "model": model, "count": len(models),
                "cacheCount": cache_count, "cacheChanged": refreshed,
                "t3CacheCount": t3_cache_count, "t3CacheChanged": t3_cache_changed,
                "native": status(home, "claude", state_dir, codex_home)}
    if action == "catalog":
        state_dir = state_directory(home, "codex", codex_home)
        model = request.get("model", "")
        file = paths(home, "codex", codex_home)
        raw = read_bytes(file)
        parsed = toml.loads((raw or b"").decode("utf-8-sig"))
        record_file = os.path.join(state_dir, "codex.json")
        record = load_json(read_bytes(record_file))
        # Sync checks live activation state, not the panel's cached host card.
        if record.get("mode") == "direct" or (request.get("activeOnly") and not record.get("active")):
            return {"skipped": True, "native": status(home, "codex", state_dir, codex_home)}
        if record.get("active") and not codex_catalog_compatible(raw, record, codex_home):
            raise ValueError("Configuration changed after activation; refusing catalog update")
        # A catalog refresh must preserve a model the user changed directly in
        # config.toml. The panel sets updateModel only when its model setting is
        # the source of truth for this write.
        requested_model = model
        model = parsed.get("model") or model
        if request.get("updateModel") and requested_model:
            model = requested_model
        if not isinstance(model, str) or not MODEL.fullmatch(model):
            raise ValueError("Invalid model")
        catalog = os.path.join(codex_home, "magpie-models.json")
        updated = raw
        if record.get("active"):
            provider = parsed.get("model_provider")
            if not provider:
                raise ValueError("Cannot identify active Codex provider")
            existing = parsed.get("model_catalog_json")
            if existing and os.path.expanduser(existing) != catalog:
                raise ValueError("Existing model_catalog_json needs manual merge")
            if existing != catalog or parsed.get("model_providers", {}).get(provider, {}).get("name") != "magpie":
                updated = toml.update(raw.decode("utf-8-sig"), {
                    ("model_catalog_json",): catalog, ("model_providers", provider, "name"): "magpie"}).encode("utf-8")
            if request.get("updateModel") and parsed.get("model") != model:
                updated = toml.update(updated.decode("utf-8-sig"), {("model",): model}).encode("utf-8")
            if updated != raw and digest(raw) != record.get("appliedHash"):
                raise ValueError("Configuration changed after activation; refusing config migration")
        previous = read_bytes(catalog)
        catalog = codex_catalog(home, model, request.get("extra"), request.get("metadata"), codex_home,
                                request.get("authoritative", False), request.get("codexLevels"), request.get("codexCapabilities"))
        if record.get("active") and updated != raw:
            if read_bytes(file) != raw:
                raise ValueError("Configuration changed after activation; refusing concurrent config migration")
            rolling_backup(file, raw)
            atomic_write(file, updated)
            record["appliedHash"] = digest(updated)
            record["managedHash"] = codex_managed_hash(updated)
            atomic_write(record_file, json.dumps(record).encode("utf-8"))
        return {"catalog": catalog, "changed": previous != read_bytes(catalog),
                "count": len(load_json(read_bytes(catalog)).get("models", [])),
                "native": status(home, "codex", state_dir, codex_home)}
    tool = request.get("tool")
    if tool not in ("codex", "claude") or action not in ("apply", "restore"):
        raise ValueError("Invalid native CLI action")
    state_dir = state_directory(home, tool, codex_home)
    file = paths(home, tool, codex_home)
    raw = read_bytes(file)
    record_file = os.path.join(state_dir, tool + ".json")
    record_raw = read_bytes(record_file)
    record = load_json(record_raw)
    cloud_active = bool(record.get("active") and record.get("mode") == "direct" and record.get("provider") == "magpie-cloud")
    if action == "restore" and request.get("cloudOnly") and not cloud_active:
        return {"skipped": True}
    if action == "apply" and request.get("requireCloudRestore") and cloud_active and not request.get("direct"):
        raise ValueError("Restore the cloud Magpie configuration before enabling the SSH tunnel")
    force = bool(request.get("force"))
    if record.get("active") and digest(raw) != record.get("appliedHash") and not force:
        managed_fields_unchanged = False
        if action == "apply" or (action == "restore" and request.get("cloudOnly") and cloud_active):
            if tool == "codex":
                managed_fields_unchanged = (codex_direct_state(raw, record, codex_home)["managedMatch"] if record.get("mode") == "direct"
                                            else codex_catalog_compatible(raw, record, codex_home))
            elif tool == "claude" and record.get("mode") == "direct" and record.get("managedHash"):
                managed_fields_unchanged = claude_managed_hash(raw) == record.get("managedHash")
            elif tool == "claude" and record.get("mode") != "direct":
                managed_fields_unchanged = claude_gateway_matches(raw, record)
        if not managed_fields_unchanged:
            raise ValueError("Configuration changed after activation; refusing overwrite. Merge the backup manually.")
    os.makedirs(state_dir, mode=0o700, exist_ok=True)
    os.chmod(state_dir, 0o700)
    if action == "restore":
        if not record.get("active"):
            raise ValueError("No active native configuration to restore")
        original = read_bytes(record["backup"]) if record.get("originalExists") else None
        if record.get("originalExists") and (original is None or digest(original) != record.get("originalHash")):
            raise ValueError("Backup missing or changed; refusing restore")
        conflicted = raw is not None and (digest(raw) != record.get("appliedHash") or bool(record.get("preservedEdits")))
        current_mode = os.stat(file).st_mode & 0o777 if raw is not None else 0o600
        if raw is not None and record.get("mode") != "direct":
            rolling_backup(file, raw)
        if conflicted and raw is not None:
            if tool == "codex":
                restored = restore_codex_managed_fields(raw, original, record)
            else:
                restored = restore_claude_managed_fields(raw, original, record)
            # TOML comments are meaningful user content even when no managed
            # keys remain. Keep a comment-only config instead of unlinking it.
            has_content = bool(restored.strip()) if tool == "codex" else bool(load_json(restored))
            if has_content:
                atomic_write(file, restored)
                mode = record.get("originalMode", 0o600) if record.get("originalExists") else current_mode
                chmod_config(file, mode)
            elif os.path.exists(file):
                restore_file_bytes(file, None)
        elif original is None:
            if os.path.exists(file):
                restore_file_bytes(file, None)
        else:
            atomic_write(file, original)
            chmod_config(file, record.get("originalMode", 0o600))
        record["active"] = False
        record.pop("mode", None)
        atomic_write(record_file, json.dumps(record).encode("utf-8"))
        return {"restored": True, "preservedUserChanges": conflicted, "file": file}
    port = request.get("port")
    model = request.get("model", "")
    direct = request.get("direct")
    if "direct" in request:
        if not isinstance(direct, dict) or not direct:
            raise ValueError("Invalid direct provider")
        port = None
    elif not isinstance(port, int) or isinstance(port, bool) or not 1024 <= port <= 65535:
        raise ValueError("Invalid port")
    if not isinstance(model, str) or not MODEL.fullmatch(model):
        raise ValueError("Invalid model")
    if record.get("active"):
        # Strip the previous mode's managed settings before switching, preserving unrelated edits.
        source = read_bytes(record["backup"]) if record.get("originalExists") else None
        if digest(source) != record.get("originalHash"):
            raise ValueError("Backup changed; refusing overwrite")
        if raw is not None and (record.get("preservedEdits") or digest(raw) != record.get("appliedHash")):
            restore_fields = restore_codex_managed_fields if tool == "codex" else restore_claude_managed_fields
            source = restore_fields(raw, source, record)
            record["preservedEdits"] = True
    else:
        source = raw
    bypass = bool(request.get("bypass"))
    original_default = permission_default_mode(load_json(source)) if tool == "claude" and source is not None else None
    if tool == "claude" and "originalDefaultMode" not in record:
        baseline = (read_bytes(record["backup"]) if record.get("originalExists") else None) if record.get("active") else source
        if record.get("active") and digest(baseline) != record.get("originalHash"):
            raise ValueError("Backup changed; refusing permission migration")
        record["originalDefaultMode"] = permission_default_mode(load_json(baseline)) if baseline else None
    restore_bypass = tool == "claude" and not bypass and (
        bool(record.get("bypassApplied")) or original_default == "bypassPermissions")
    window = request.get("contextWindow")
    limits = ((request.get("metadata") or {}).get(model) or {}).get("limit") or {}
    try:
        window = int(limits.get("context")) or window
    except (TypeError, ValueError):
        pass
    catalog_path = os.path.join(codex_home, "magpie-models.json") if tool == "codex" else None
    managed_windows = {}
    direct_claude_models = None
    direct_claude_cache = None
    direct_t3_claude_cache = None
    direct_codex_catalog_changed = False
    if direct:
        if tool == "codex" and direct.get("models") is not None:
            models = direct.get("models")
            if (not isinstance(models, list) or len(models) > 10000 or
                    any(not isinstance(item, str) or not MODEL.fullmatch(item) for item in models)):
                raise ValueError("Invalid direct Codex model catalog")
            cloud_catalog = os.path.join(codex_home, "magpie-cloud-models.json")
            previous_cloud_catalog = read_bytes(cloud_catalog)
            direct["catalogPath"] = codex_catalog(
                home, model, models, direct.get("metadata"), codex_home, True,
                direct.get("codexLevels"), direct.get("codexCapabilities"), "magpie-cloud-models.json")
            direct_codex_catalog_changed = previous_cloud_catalog != read_bytes(cloud_catalog)
        if tool == "claude" and direct.get("syncClaudeCatalog"):
            # cloud-direct.py has already read and validated the complete
            # catalog. Reuse it so Claude, Codex and Antigravity all receive
            # the same model set. The fallback keeps the older direct API
            # compatible when a caller does not provide the catalog.
            supplied = direct.get("claudeModels")
            if supplied is not None:
                if (not isinstance(supplied, list) or len(supplied) > 10000):
                    raise ValueError("Invalid Claude direct model catalog")
                direct_claude_models = []
                seen_claude = set()
                for item in supplied:
                    if not isinstance(item, dict):
                        raise ValueError("Invalid Claude direct model entry")
                    model_id = item.get("id") or item.get("name")
                    if not isinstance(model_id, str) or not MODEL.fullmatch(model_id) or model_id in seen_claude:
                        raise ValueError("Invalid or duplicate Claude direct model ID")
                    seen_claude.add(model_id)
                    entry = {"id": model_id}
                    for key in ("display_name", "description"):
                        if isinstance(item.get(key), str) and item[key]:
                            entry[key] = item[key]
                    direct_claude_models.append(entry)
                if not direct_claude_models:
                    raise ValueError("Claude direct model catalog is empty")
            else:
                direct_claude_models = discover_direct_claude_models(direct)
            claude_ids = [item["id"] for item in direct_claude_models]
            if model not in claude_ids:
                model = next((item for item in claude_ids if re.search(r"claude|anthropic", item, re.I)), claude_ids[0])
            direct["model"] = model
            direct_claude_cache = prepare_direct_claude_cache(
                home, direct["baseUrl"], direct_claude_models,
                allow_managed_migration=bool(record.get("active")))
            direct_t3_claude_cache = prepare_t3_claude_cache(home, direct_claude_models)
        updated = direct_config(source, tool, model, direct,
                                allow_existing_provider=record.get("active") and record.get("mode") == "direct")
    elif tool == "codex":
        updated = codex_config(source, port, model, catalog_path)
    else:
        updated = claude_config(source, port, model, window, request.get("windows"), bypass,
                                record.get("originalDefaultMode"), restore_bypass, managed_windows=managed_windows)
    if not record.get("active"):
        backup = os.path.join(state_dir, tool + ".original.bak")
        if source is not None:
            atomic_write(backup, source)
        # Remove older timestamped originals; the record points at the fixed file.
        for name in ([] if direct else os.listdir(state_dir)):
            if name.startswith(tool + ".original.") and name.endswith(".bak") and name != tool + ".original.bak":
                try:
                    os.unlink(os.path.join(state_dir, name))
                except OSError:
                    pass
        record = {"originalExists": source is not None, "originalHash": digest(source), "backup": backup,
                  "originalMode": os.stat(file).st_mode & 0o777 if source is not None else 0o600,
                  "originalDefaultMode": original_default, "bypassApplied": False}
    elif raw is not None and not direct and record.get("mode") != "direct":
        rolling_backup(file, raw)
    if tool == "codex" and not direct:
        codex_catalog(home, model, request.get("extra"), request.get("metadata"), codex_home,
                      codex_levels=request.get("codexLevels"), capabilities=request.get("codexCapabilities"))
    if read_bytes(file) != raw:
        raise ValueError("Configuration changed after activation; refusing concurrent update")
    record["mode"] = "direct" if direct else "gateway"
    for key in ("provider", "baseUrl", "auth", "managedModels", "managedWindows", "nativeClaudeDefaults", "legacyTrafficManaged"):
        record.pop(key, None)
    if direct:
        record.update(provider=direct["provider"], baseUrl=direct["baseUrl"], auth=direct.get("auth", "bearer"))
    record["bypassApplied"] = tool == "claude" and bypass
    record.update({"active": True, "appliedHash": digest(updated), "port": port, "model": model})
    if tool == "codex":
        record["managedHash"] = codex_managed_hash(updated, bool(direct))
        record["managedProvider"] = toml.loads(updated.decode("utf-8-sig")).get("model_provider")
    elif tool == "claude" and direct:
        record["managedHash"] = claude_managed_hash(updated)
    elif not direct:
        record.update(nativeClaudeDefaults=True, managedWindows=managed_windows)
        managed_models = set(record.get("managedModels") or [])
        managed_models.add(model)
        for name in (request.get("windows") or {}):
            if isinstance(name, str) and MODEL.fullmatch(name):
                managed_models.add(name)
        record["managedModels"] = sorted(managed_models)
    # Direct cloud Claude owns two files. Preflight both and roll both back if
    # either update or verification fails, so a failed sync cannot leave a new
    # endpoint paired with an old model cache.
    if direct_claude_cache is not None:
        record_encoded = json.dumps(record).encode("utf-8")
        try:
            if updated != raw:
                atomic_write(file, updated)
            if direct_claude_cache["changed"]:
                atomic_write(direct_claude_cache["file"], direct_claude_cache["encoded"])
            verified = load_json(read_bytes(direct_claude_cache["file"]))
            if verified.get("baseUrl") != direct_claude_cache["baseUrl"] or verified.get("models") != direct_claude_cache["models"]:
                raise ValueError("Claude direct model cache verification failed")
            if direct_t3_claude_cache is not None and direct_t3_claude_cache["changed"]:
                atomic_write(direct_t3_claude_cache["file"], direct_t3_claude_cache["encoded"])
                atomic_write(direct_t3_claude_cache["stateFile"], direct_t3_claude_cache["stateEncoded"])
                t3_verified = load_json(read_bytes(direct_t3_claude_cache["file"]))
                t3_ids = {item.get("slug") for item in t3_verified.get("models", [])
                          if isinstance(item, dict) and isinstance(item.get("slug"), str)}
                if not {item["slug"] for item in direct_t3_claude_cache["models"]}.issubset(t3_ids):
                    raise ValueError("T3 Claude model cache verification failed")
            atomic_write(record_file, record_encoded)
        except Exception as error:
            if _TRANSACTION.get() is not None:
                raise  # The caller rolls back all agents, including this one's partial writes.
            rollback_failed = False
            rollback_files = [(file, raw), (direct_claude_cache["file"], direct_claude_cache["previous"])]
            if direct_t3_claude_cache is not None:
                rollback_files.extend(((direct_t3_claude_cache["file"], direct_t3_claude_cache["previous"]),
                                       (direct_t3_claude_cache["stateFile"], direct_t3_claude_cache["statePrevious"])))
            rollback_files.append((record_file, record_raw))
            for rollback_file, previous in rollback_files:
                try:
                    restore_file_bytes(rollback_file, previous)
                except Exception:
                    rollback_failed = True
            message = ("Cloud Claude sync failed and rollback could not be fully verified" if rollback_failed
                       else "Cloud Claude sync failed; the previous configuration was restored")
            raise ValueError(message) from error
    else:
        # Save recoverable metadata first; a failed config write is detected as a hash conflict.
        atomic_write(record_file, json.dumps(record).encode("utf-8"))
        atomic_write(file, updated)
    cache_count = None
    cache_changed = False
    t3_cache_count = None
    t3_cache_changed = False
    if direct_claude_cache is not None:
        cache_count, cache_changed = direct_claude_cache["count"], direct_claude_cache["changed"]
    if direct_t3_claude_cache is not None:
        t3_cache_count, t3_cache_changed = direct_t3_claude_cache["count"], direct_t3_claude_cache["changed"]
    return {"applied": True, "changed": updated != raw or cache_changed or t3_cache_changed or direct_codex_catalog_changed, "file": file, "backup": record["backup"], "port": port, "model": model,
            "cacheCount": cache_count, "cacheChanged": cache_changed,
            "t3CacheCount": t3_cache_count, "t3CacheChanged": t3_cache_changed,
            "catalogChanged": direct_codex_catalog_changed,
            "count": cache_count, "native": status(home, tool, state_dir, codex_home)}


if __name__ == "__main__":
    try:
        if sys.version_info < (3, 7):
            raise RuntimeError("Python 3.7 or newer is required on the remote server")
        home = os.environ.get("MAGPIE_NATIVE_HOME") or None
        print(json.dumps({"ok": True, "data": dispatch(json.load(sys.stdin), home)}, ensure_ascii=False))
    except Exception as error:
        # Do not echo the full file or request (both can contain credentials).
        print(json.dumps({"ok": False, "error": str(error), "errorCode": getattr(error, "code", None)}, ensure_ascii=False))
        sys.exit(1)
