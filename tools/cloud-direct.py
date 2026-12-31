"""Apply a Cloud Magpie catalog directly to remote Agent configuration files.

This helper is staged to a target server for one invocation. The base URL and
gateway key arrive on stdin and are never placed in argv, a temporary request
file, logs, or the JSON response. Native configuration helpers keep one fixed
original snapshot per Agent, so reapplying the cloud source does not create a
backup chain.
"""

import hashlib
import importlib.util
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

MODEL = re.compile(r"[\w./:\[\]-]{1,128}", re.UNICODE)
PRINTABLE = re.compile(r"[!-~]{1,4096}\Z")
BASE = re.compile(r"https://[A-Za-z0-9.-]+(?::[0-9]+)?(?:/[A-Za-z0-9._~/-]*)?\Z")
TOOLS = ("codex", "claude", "agy", "agy-gateway")
CODEX_VERSION = "0.180.0"
MAX_BODY = 16 * 1024 * 1024
MAX_TOTAL_BODY = 32 * 1024 * 1024
MAX_MODELS = 10000
MAX_PAGES = 20
EFFORTS = ("none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, file_pointer, code, message, new_url, headers):
        return None


def digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def load_native():
    root = Path(__file__).resolve().parent.parent
    spec = importlib.util.spec_from_file_location("magpie_native", str(root / "native-cli.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def normalize_base(value):
    if not isinstance(value, str) or len(value) > 512 or not BASE.fullmatch(value):
        raise ValueError("Invalid cloud Magpie HTTPS base URL")
    parsed = urllib.parse.urlsplit(value)
    if (not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment
            or parsed.port == 0 or parsed.hostname.lower() in {"localhost", "127.0.0.1", "0.0.0.0"}
            or any(part in (".", "..") for part in parsed.path.split("/"))
            or re.search(r"/(?:models|responses|messages|chat/completions|v1beta)(?:/.*)?$", parsed.path, re.I)):
        raise ValueError("Invalid cloud Magpie HTTPS base URL")
    return value.rstrip("/")


def openai_base(root):
    return root if re.search(r"/v1$", root, re.I) else root + "/v1"


def protocol_root(root):
    return re.sub(r"/v1$", "", root, flags=re.I)


def auth_headers(key, auth="bearer", anthropic=False):
    if not isinstance(key, str) or not PRINTABLE.fullmatch(key):
        raise ValueError("Invalid cloud Magpie gateway key")
    # "apiKey" is accepted only so an older panel request can be migrated.
    # Cloud direct always uses the interoperable Authorization Bearer scheme.
    if auth not in ("bearer", "apiKey"):
        raise ValueError("Invalid cloud Magpie authentication type")
    headers = {"Accept": "application/json", "User-Agent": "magpie-tunet-cloud-direct/1"}
    if anthropic:
        headers["anthropic-version"] = "2023-06-01"
    headers["Authorization"] = "Bearer " + key
    return headers


def read_json(opener, url, headers, budget=None):
    request = urllib.request.Request(url, headers=headers, method="GET")
    try:
        remaining = budget[0] - time.monotonic() if budget else 12
        if remaining <= 0:
            raise TimeoutError()
        with opener.open(request, timeout=min(remaining, 6)) as response:
            if response.getcode() != 200:
                raise ValueError("Cloud Magpie model catalog request failed (HTTP %s)" % response.getcode())
            limit = min(MAX_BODY, budget[1]) if budget else MAX_BODY
            reader = getattr(response, "read1", response.read)
            raw = bytearray()
            while len(raw) <= limit:
                if budget and time.monotonic() >= budget[0]:
                    raise TimeoutError()
                chunk = reader(min(65536, limit + 1 - len(raw)))
                if not chunk:
                    break
                raw.extend(chunk)
            if budget:
                budget[1] -= len(raw)
    except urllib.error.HTTPError as error:
        if error.code in (401, 403):
            raise ValueError("Cloud Magpie gateway key was rejected") from error
        raise ValueError("Cloud Magpie model catalog request failed (HTTP %s)" % error.code) from error
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        raise ValueError("Cloud Magpie model catalog is unreachable") from error
    if len(raw) > limit:
        raise ValueError("Cloud Magpie model catalog is too large")
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError) as error:
        raise ValueError("Cloud Magpie model catalog is not valid JSON") from error
    if not isinstance(payload, dict):
        raise ValueError("Cloud Magpie model catalog must be a JSON object")
    return payload


def rows_from_payload(payload):
    rows = payload.get("data") if isinstance(payload.get("data"), list) else payload.get("models")
    if not isinstance(rows, list):
        raise ValueError("Cloud Magpie model catalog has no data or models array")
    return rows


def valid_model(value):
    return (isinstance(value, str) and MODEL.fullmatch(value)
            and all(part not in ("", ".", "..") for part in value.split("/")))


def safe_label(value, key):
    return (value if isinstance(value, str) and 0 < len(value) <= 256 and value.isprintable()
            and not (key and key in value) else None)


def model_rows(opener, endpoint, headers, budget=None, key=None):
    rows = {}
    cursor = None
    cursors = set()
    for _ in range(MAX_PAGES):
        url = endpoint
        if cursor:
            url += ("&" if "?" in url else "?") + urllib.parse.urlencode({"after_id": cursor})
        payload = read_json(opener, url, headers, budget)
        page = rows_from_payload(payload)
        if len(page) > MAX_MODELS:
            raise ValueError("Cloud Magpie returned too many models")
        last_model = None
        for item in page:
            if isinstance(item, str):
                model_id = item
                value = {"id": item, "display_name": item}
            elif isinstance(item, dict):
                model_id = item.get("id") or item.get("slug") or item.get("name")
                value = item
            else:
                continue
            if not valid_model(model_id) or (key and (key == model_id or len(key) >= 8 and key in model_id)):
                continue
            last_model = model_id
            entry = rows.setdefault(model_id, {"id": model_id})
            for name in ("display_name", "magpie_label", "name", "description", "slug"):
                label = safe_label(value.get(name), key)
                if label is not None:
                    entry[name] = label
            levels = effort_names(value)
            if levels is not None:
                entry["supported_reasoning_levels"] = levels
            entry.update(safe_codex_capabilities(value, key))
            output = safe_int(value.get("max_output_tokens")) or safe_int(value.get("output_limit"))
            if output:
                entry["max_output_tokens"] = output
            if len(rows) > MAX_MODELS:
                raise ValueError("Cloud Magpie returned too many models")
        if payload.get("has_more") is not True:
            return list(rows.values())
        next_cursor = payload.get("last_id") or payload.get("after_id") or last_model
        if (not isinstance(next_cursor, str) or not 1 <= len(next_cursor) <= 512 or not next_cursor.isprintable()
                or next_cursor in cursors):
            raise ValueError("Cloud Magpie returned an invalid model pagination cursor")
        cursors.add(next_cursor)
        cursor = next_cursor
    raise ValueError("Cloud Magpie model catalog exceeded the pagination limit")


def merge_rows(*groups):
    by_id = {}
    for group in groups:
        for item in group:
            model_id = item.get("id") if isinstance(item, dict) else None
            if not isinstance(model_id, str) or not MODEL.fullmatch(model_id):
                continue
            current = by_id.get(model_id, {"id": model_id, "display_name": model_id})
            current.update({key: value for key, value in item.items() if value is not None})
            current["id"] = model_id
            current.setdefault("display_name", model_id)
            by_id[model_id] = current
    return [by_id[key] for key in sorted(by_id, key=str.casefold)]


def safe_int(value, minimum=1, maximum=10_000_000):
    return value if type(value) is int and minimum <= value <= maximum else None


def effort_names(item):
    values = item.get("supported_reasoning_levels")
    if not isinstance(values, list):
        values = item.get("reasoning_levels")
    if not isinstance(values, list):
        return [] if item.get("reasoning") is False else None
    result = []
    for value in values:
        value = value.get("effort") if isinstance(value, dict) else value
        value = value.lower() if isinstance(value, str) else None
        if value in EFFORTS and value not in result:
            result.append(value)
    return result


def match_versioned(base_ids, suffixes, item):
    candidates = [item.get(key) for key in ("id", "slug", "name") if isinstance(item.get(key), str)]
    for candidate in candidates:
        if candidate in base_ids:
            return candidate
    matched = set()
    for candidate in candidates:
        matched.update(suffixes.get(candidate, ()))
        matched.update(part for part in model_suffixes(candidate) if part in base_ids)
    return next(iter(matched)) if len(matched) == 1 else None


def model_suffixes(model_id):
    parts = model_id.split("/")
    return ("/".join(parts[index:]) for index in range(1, len(parts)))


def safe_codex_capabilities(item, secret=None):
    result = {}
    for field in ("context_window", "max_context_window", "auto_compact_token_limit"):
        value = safe_int(item.get(field), 1024)
        if value is not None:
            result[field] = value
    context_length = safe_int(item.get("context_length"), 1024)
    if context_length is not None:
        result.setdefault("context_window", context_length)
    percent = safe_int(item.get("effective_context_window_percent"), 1, 100)
    if percent is not None:
        result["effective_context_window_percent"] = percent
    for field in ("supports_search_tool", "supports_parallel_tool_calls", "supports_reasoning_summaries",
                  "supports_reasoning_effort_updates", "supports_image_detail_original", "support_verbosity"):
        if type(item.get(field)) is bool:
            result[field] = item[field]
    for field, options in (("default_reasoning_level", EFFORTS), ("default_verbosity", ("low", "medium", "high")),
                           ("multi_agent_version", ("v1", "v2"))):
        value = item.get(field)
        if isinstance(value, str) and value.lower() in options:
            result[field] = value.lower()
    modalities = item.get("modalities")
    inputs = item.get("input_modalities", modalities.get("input") if isinstance(modalities, dict) else None)
    if isinstance(inputs, list) and "text" in inputs:
        result["input_modalities"] = [name for name in ("text", "image", "audio") if name in inputs]
    if isinstance(item.get("service_tiers"), list):
        tiers = {}
        for tier in item["service_tiers"]:
            if isinstance(tier, dict) and tier.get("id") in ("priority", "ultrafast", "flex"):
                name = safe_label(tier.get("name"), secret) or tier["id"]
                tiers[tier["id"]] = {"id": tier["id"], "name": name,
                                     "description": safe_label(tier.get("description"), secret) or ""}
        result["service_tiers"] = list(tiers.values())
    if isinstance(item.get("additional_speed_tiers"), list):
        result["additional_speed_tiers"] = [tier for tier in ("fast", "ultrafast") if tier in item["additional_speed_tiers"]]
    return result


def catalog_from_cloud(base_url, key, auth):
    opener = urllib.request.build_opener(NoRedirect())
    openai = openai_base(base_url)
    root = protocol_root(base_url)
    budget = [time.monotonic() + 30, MAX_TOTAL_BODY]
    generic = model_rows(opener, openai + "/models", auth_headers(key, auth), budget, key)
    if not generic:
        raise ValueError("Cloud Magpie returned no usable models")

    # Anthropic-compatible gateways sometimes paginate a different complete
    # catalog. Merge it when available, while keeping OpenAI as the fallback.
    try:
        anthropic = model_rows(opener, openai + "/models?limit=1000", auth_headers(key, auth, anthropic=True), budget, key)
    except ValueError:
        anthropic = []
    rows = merge_rows(generic, anthropic)
    if len(rows) > MAX_MODELS:
        raise ValueError("Cloud Magpie returned too many models")

    versioned = []
    try:
        versioned = model_rows(opener, openai + "/models?" + urllib.parse.urlencode({"client_version": CODEX_VERSION}),
                               {**auth_headers(key, auth), "User-Agent": "codex_cli_rs/" + CODEX_VERSION}, budget, key)
    except ValueError:
        versioned = []
    base_ids = {item["id"] for item in rows}
    suffixes = {}
    for item in base_ids:
        for part in model_suffixes(item):
            suffixes.setdefault(part, set()).add(item)
    by_id = {item["id"]: item for item in rows}
    for item in versioned:
        if not isinstance(item, dict):
            continue
        model_id = match_versioned(base_ids, suffixes, item)
        if model_id:
            merged = dict(by_id[model_id])
            merged.update({key: value for key, value in item.items() if value is not None})
            merged["id"] = model_id
            by_id[model_id] = merged

    rows = [by_id[key] for key in sorted(by_id, key=str.casefold)]
    models = [item["id"] for item in rows]
    metadata = {}
    codex_levels = {}
    codex_capabilities = {}
    for item in rows:
        model_id = item["id"]
        efforts = effort_names(item)
        if efforts is not None:
            codex_levels[model_id] = efforts
        caps = safe_codex_capabilities(item)
        if caps:
            codex_capabilities[model_id] = caps
        info = {}
        context = safe_int(item.get("context_window")) or safe_int(item.get("max_context_window"))
        output = safe_int(item.get("max_output_tokens"))
        if context or output:
            info["limit"] = {key: value for key, value in (("context", context), ("output", output)) if value}
        if efforts:
            info["variants"] = {level: {"reasoningEffort": level} for level in efforts}
        if info:
            metadata[model_id] = info
    claude_models = [dict(id=item["id"], display_name=item.get("display_name") or item.get("magpie_label")
                          or item.get("name") or item["id"], **({"description": item["description"]} if item.get("description") else {}))
                     for item in rows]
    return {"models": models, "metadata": metadata, "codexLevels": codex_levels,
            "codexCapabilities": codex_capabilities, "claudeModels": claude_models,
            "catalogHash": digest(json.dumps(rows, ensure_ascii=False, sort_keys=True)),
            "baseUrl": base_url, "openaiBase": openai, "protocolRoot": root}


def choose_model(kind, models, requested=None):
    if isinstance(requested, str) and requested in models:
        return requested
    patterns = {"codex": (r"codex|gpt",), "claude": (r"claude|anthropic",),
                "agy": (r"gemini|agy",), "agy-gateway": (r"gemini|agy",)}
    for model_id in models:
        if any(re.search(pattern, model_id, re.I) for pattern in patterns.get(kind, ())):
            return model_id
    return models[0]


def requested_tools(value):
    if value is None:
        return list(TOOLS)
    if not isinstance(value, list) or not value or len(value) > len(TOOLS):
        raise ValueError("Invalid cloud-direct Agent selection")
    result = []
    for item in value:
        if item not in TOOLS or item in result:
            raise ValueError("Invalid cloud-direct Agent selection")
        result.append(item)
    return result


def scrub_error(error, secrets):
    message = str(error)
    for secret in secrets:
        if isinstance(secret, str) and secret:
            message = message.replace(secret, "[redacted]")
    return message[:800]


def load_transactions():
    path = Path(__file__).with_name("cloud-transaction.py")
    spec = importlib.util.spec_from_file_location("cloud_transaction", str(path))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def agent_files(native, home, tool):
    """Only replay paths owned by the recorded adapter in the current home."""
    root = Path(home)
    if tool in ("codex", "claude"):
        codex_home = native.resolve_codex_home(home)
        state = Path(native.state_directory(home, tool, codex_home))
        files = {Path(native.paths(home, tool, codex_home)), state / (tool + ".json"),
                 state / (tool + ".original.bak")}
        if tool == "codex":
            files.add(Path(codex_home) / "magpie-cloud-models.json")
        else:
            files.update((root / ".claude/cache/gateway-models.json", root / ".t3/caches/claudeAgent.json",
                          root / ".t3/userdata/claude-magpie-catalog-sync.json"))
        return files
    if tool not in ("agy", "agy-gateway"):
        raise ValueError("Invalid transaction Agent")
    adapter = native.agy_adapter(tool)
    files = {*t3_paths(home), adapter.record_at(root)}
    if tool == "agy":
        for relative in (*adapter.PROFILES, adapter.SETTINGS, adapter.USER_SETTINGS):
            files.update((root / relative, adapter.backup_at(root, relative)))
    else:
        files.update((root / adapter.CONFIG_REL, adapter.backup_at(root)))
    return files


T3_CLOUD_FILE = ".t3/userdata/antigravity-magpie-cloud.json"
T3_STATE_FILE = ".t3/userdata/antigravity-magpie-cloud.panel.json"
T3_BACKUP_FILE = ".t3/userdata/antigravity-magpie-cloud.original.bak"


def t3_paths(home):
    root = Path(home or os.path.expanduser("~")).resolve()
    return tuple(root / name for name in (T3_CLOUD_FILE, T3_STATE_FILE, T3_BACKUP_FILE))


def t3_read_json(native, file):
    raw = native.read_bytes(str(file))
    if raw is None:
        return {}
    try:
        value = json.loads(raw.decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError("T3 cloud bridge configuration is not valid JSON") from error
    if not isinstance(value, dict):
        raise ValueError("T3 cloud bridge configuration must be a JSON object")
    return value


def t3_bridge_status(native, home):
    try:
        managed = bool(native.t3_agy_managed(home))
    except (OSError, ValueError):
        managed = False
    cloud = False
    if managed:
        try:
            cloud = bool(native.t3_agy_cloud(home))
        except (OSError, ValueError):
            cloud = False
    return {"managed": managed, "cloud": cloud}


def t3_bridge_apply(native, home, request):
    status = t3_bridge_status(native, home)
    if not status["managed"]:
        return {**status, "changed": False}
    cloud_file, state_file, backup_file = t3_paths(home)
    current = native.read_bytes(str(cloud_file))
    state = t3_read_json(native, state_file)
    active = state.get("active") is True
    if active and native.digest(current) != state.get("appliedHash"):
        raise ValueError("T3 cloud bridge configuration changed after activation; refusing overwrite")
    if not active:
        original_exists = current is not None
        if original_exists:
            native.atomic_write(str(backup_file), current)
        state = {"originalExists": original_exists,
                 "originalHash": native.digest(current),
                 "originalMode": (os.stat(cloud_file).st_mode & 0o777) if original_exists else 0o600,
                 "backup": str(backup_file)}
    base = protocol_root(normalize_base(request["baseUrl"]))
    config = {"baseUrl": base, "apiKey": request["apiKey"]}
    encoded = (json.dumps(config, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    changed = current != encoded
    if changed:
        native.atomic_write(str(cloud_file), encoded)
    state.update(active=True, appliedHash=native.digest(encoded))
    native.atomic_write(str(state_file), (json.dumps(state, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8"))
    return {"managed": True, "cloud": True, "changed": changed}


def t3_bridge_restore(native, home, request):
    status = t3_bridge_status(native, home)
    if not status["managed"]:
        return {**status, "changed": False, "skipped": True}
    cloud_file, state_file, backup_file = t3_paths(home)
    state = t3_read_json(native, state_file)
    if state.get("active") is not True:
        return {"managed": True, "cloud": False, "changed": False, "skipped": True}
    current = native.read_bytes(str(cloud_file))
    if native.digest(current) != state.get("appliedHash") and not request.get("force"):
        raise ValueError("T3 cloud bridge configuration changed after activation; refusing restore")
    if state.get("originalExists"):
        original = native.read_bytes(str(backup_file))
        if original is None or native.digest(original) != state.get("originalHash"):
            raise ValueError("T3 cloud bridge original snapshot is missing or changed")
        native.atomic_write(str(cloud_file), original)
        native.chmod_config(str(cloud_file), state.get("originalMode", 0o600))
    else:
        native.atomic_write(str(cloud_file), None)
    state["active"] = False
    native.atomic_write(str(state_file), (json.dumps(state, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8"))
    return {"managed": True, "cloud": False, "changed": True}


def agent_status(native, home, tool):
    if tool in ("codex", "claude"):
        return native.dispatch({"action": "cli-status", "tool": tool}, home)
    return native.agy_adapter(tool).status(home)


def apply_one(native, home, tool, catalog, request):
    requested = request.get(tool + "Model") or request.get("model")
    if not requested:
        # A catalog refresh should not reset the model selected in the Agent.
        current = agent_status(native, home, tool)
        if current.get("cloud"):
            requested = current.get("model")
    common = {"action": "apply", "tool": tool, "model": choose_model(tool, catalog["models"], requested),
              "force": bool(request.get("force"))}
    if tool == "codex":
        common["direct"] = {"provider": "magpie-cloud", "baseUrl": catalog["openaiBase"],
                            "apiKey": request["apiKey"], "models": catalog["models"], "metadata": catalog["metadata"],
                            "codexLevels": catalog["codexLevels"], "codexCapabilities": catalog["codexCapabilities"]}
    elif tool == "claude":
        common["direct"] = {"provider": "magpie-cloud", "baseUrl": catalog["protocolRoot"],
                            "apiKey": request["apiKey"], "syncClaudeCatalog": True, "claudeModels": catalog["claudeModels"]}
    else:
        common.update(action=tool + "-cloud", extra=catalog["models"], metadata=catalog["metadata"],
                      gateway={"baseUrl": catalog["protocolRoot"], "apiKey": request["apiKey"]})
    value = native.dispatch(common, home)
    if tool in ("agy", "agy-gateway"):
        value = dict(value)
        value["t3Bridge"] = t3_bridge_apply(native, home, request)
    return value


def restore_one(native, home, tool, request):
    value = native.dispatch({"action": "restore", "tool": tool, "force": bool(request.get("force")),
                             "cloudOnly": True}, home)
    if tool in ("agy", "agy-gateway") and not value.get("skipped"):
        # Both adapters use the same T3 bridge. Keep it while the other is still direct.
        peer = "agy-gateway" if tool == "agy" else "agy"
        if not native.agy_adapter(peer).status(home).get("cloud"):
            value = dict(value)
            value["t3Bridge"] = t3_bridge_restore(native, home, request)
    return value


def error_code(error, fallback):
    # Older Agent adapters still raise plain ValueError. Translate their stable
    # messages here so API consumers do not have to parse localized text.
    if getattr(error, "code", None):
        return error.code
    message = str(error).lower()
    if "gateway key was rejected" in message:
        return "gateway-auth"
    if "--settings" in message or "not installed" in message or "codex model schema" in message:
        return "cli-unsupported"
    if any(text in message for text in ("changed after activation", "changed concurrently", "refusing overwrite",
                                        "missing or changed", "backup changed")):
        return "config-changed"
    return fallback


def run_agents(native, home, tools, operation, catalog, request):
    tx = load_transactions()
    secrets = [request.get("apiKey"), request.get("baseUrl")]
    results = []

    def allowed(tool):
        return agent_files(native, home, tool)

    with tx.lock(home) as path:
        recovered = tx.recover(native, path, allowed)
        for index, tool in enumerate(tools):
            phase = "config-write" if operation == "apply" else "config-restore"
            try:
                transaction = tx.Transaction(native, path, tool, allowed(tool))
                with native.configuration_transaction(transaction):
                    value = (apply_one(native, home, tool, catalog, request) if operation == "apply"
                             else restore_one(native, home, tool, request))
                    phase = "commit-failed"
                    transaction.commit()
                result = {"tool": tool, "ok": True, "data": value}
                if value.get("skipped") and not value.get("t3Bridge", {}).get("changed"):
                    result["skipped"] = True
            except Exception as error:
                result = {"tool": tool, "ok": False, "errorCode": error_code(error, phase),
                          "error": scrub_error(error, secrets)}
                try:
                    if tx.recover(native, path, allowed):
                        result["rolledBack"] = True
                except Exception as rollback_error:
                    result["rollbackError"] = scrub_error(rollback_error, secrets)
                    result["rollbackErrorCode"] = error_code(rollback_error, "rollback-failed")
                    results.append(result)
                    # Never replace the only undo record with a later Agent's writes.
                    results.extend({"tool": blocked, "ok": False, "notRun": True, "errorCode": "recovery-blocked",
                                    "error": "Resolve the previous Agent's rollback conflict before retrying"}
                                   for blocked in tools[index + 1:])
                    break
            results.append(result)
    response = {"operation": operation, "success": all(item["ok"] for item in results), "results": results}
    if recovered:
        response["recoveredTool"] = recovered
    return response


def restore_from_host(home, request):
    """The server card restores just one Agent and keeps its original response shape."""
    native = load_native()
    tool = requested_tools([request.get("tool")])[0]
    # Read the target's state, since the panel can have an old cached mode.
    if not agent_status(native, home, tool).get("cloud") and not load_transactions().has_pending(home):
        return native.dispatch(request, home)
    report = run_agents(native, home, [tool], "restore", None, request)
    entry = report["results"][0]
    if not entry["ok"]:
        raise ValueError(entry.get("rollbackError") or entry["error"])
    if entry.get("skipped"):
        # An interrupted initial apply may just have been undone. Do not
        # restore an unrelated tunnel configuration underneath that apply.
        current = agent_status(native, home, tool)
        if report.get("recoveredTool") == tool and not current.get("active"):
            return {"restored": True, "native": current}
        raise ValueError("Configuration recovered or changed. Refresh the remote status and retry.")
    return entry["data"]


def read_catalog(request):
    base = normalize_base(request.get("baseUrl"))
    key = request.get("apiKey")
    # Older panels supplied an auth selector. Every catalog request now uses Bearer.
    if not isinstance(key, str) or not PRINTABLE.fullmatch(key):
        raise ValueError("Invalid cloud Magpie gateway key")
    if request.get("auth", "bearer") not in ("bearer", "apiKey"):
        raise ValueError("Invalid cloud Magpie authentication type")
    try:
        return catalog_from_cloud(base, key, "bearer")
    except ValueError as error:
        error.code = error_code(error, "catalog-read")
        raise


def run(request):
    if not isinstance(request, dict):
        raise ValueError("Invalid cloud-direct request")
    operation = request.get("operation", "apply")
    if operation not in ("apply", "restore", "probe"):
        raise ValueError("Invalid cloud-direct operation")
    home = request.get("home")
    if not isinstance(home, str) or not home:
        home = os.path.expanduser("~")
    home = str(Path(home).expanduser().resolve())
    if request.get("action") == "restore":
        return restore_from_host(home, request)
    if operation == "probe":
        catalog = read_catalog(request)
        return {"operation": "probe", "success": True,
                "modelCount": len(catalog["models"]), "catalogHash": catalog["catalogHash"]}
    tools = requested_tools(request.get("tools"))
    catalog = read_catalog(request) if operation == "apply" else None
    response = run_agents(load_native(), home, tools, operation, catalog, request)
    if catalog:
        response.update(modelCount=len(catalog["models"]), catalogHash=catalog["catalogHash"], modelIds=catalog["models"])
    return response


def main():
    request = {}
    try:
        request = json.load(sys.stdin)
        data = run(request)
        print(json.dumps({"ok": True, "data": data}, ensure_ascii=False))
    except Exception as error:
        secrets = [request.get("apiKey"), request.get("baseUrl")] if isinstance(request, dict) else []
        print(json.dumps({"ok": False, "error": scrub_error(error, secrets),
                          "errorCode": error_code(error, "recovery-failed" if isinstance(error, OSError) else "invalid-request")},
                         ensure_ascii=False))


if __name__ == "__main__":
    main()
