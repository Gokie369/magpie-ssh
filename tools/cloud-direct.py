"""Apply a Cloud Magpie catalog directly to remote Agent configuration files.

This helper is staged to a target server for one invocation. The base URL and
gateway key arrive on stdin and are never placed in argv, a temporary request
file, logs, or the JSON response. Native configuration helpers keep one fixed
original snapshot per Agent, so reapplying the cloud source does not create a
backup chain.
"""

import copy
import hashlib
import importlib.util
import json
import re
import sys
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


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, file_pointer, code, message, new_url, headers):
        return None


def digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def load_native():
    root = Path(__file__).resolve().parent.parent
    spec = importlib.util.spec_from_file_location("magpie_native", root / "native-cli.py")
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
    headers = {"Accept": "application/json", "User-Agent": "magpie-tunet-cloud-direct/1"}
    if anthropic:
        headers["anthropic-version"] = "2023-06-01"
    if auth == "apiKey":
        headers["x-api-key"] = key
    elif auth == "bearer":
        headers["Authorization"] = "Bearer " + key
    else:
        raise ValueError("Invalid cloud Magpie authentication type")
    return headers


def read_json(opener, url, headers):
    request = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with opener.open(request, timeout=15) as response:
            if response.getcode() != 200:
                raise ValueError("Cloud Magpie model catalog request failed (HTTP %s)" % response.getcode())
            raw = response.read(MAX_BODY + 1)
    except urllib.error.HTTPError as error:
        if error.code in (401, 403):
            raise ValueError("Cloud Magpie gateway key was rejected") from error
        raise ValueError("Cloud Magpie model catalog request failed (HTTP %s)" % error.code) from error
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        raise ValueError("Cloud Magpie model catalog is unreachable") from error
    if len(raw) > MAX_BODY:
        raise ValueError("Cloud Magpie model catalog is too large")
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError("Cloud Magpie model catalog is not valid JSON") from error
    if not isinstance(payload, dict):
        raise ValueError("Cloud Magpie model catalog must be a JSON object")
    return payload


def rows_from_payload(payload):
    rows = payload.get("data") if isinstance(payload.get("data"), list) else payload.get("models")
    if not isinstance(rows, list):
        raise ValueError("Cloud Magpie model catalog has no data or models array")
    return rows


def model_rows(opener, endpoint, headers):
    rows = []
    seen = set()
    cursor = None
    cursors = set()
    for _ in range(100):
        url = endpoint
        if cursor:
            url += ("&" if "?" in url else "?") + urllib.parse.urlencode({"after_id": cursor})
        payload = read_json(opener, url, headers)
        page = rows_from_payload(payload)
        for item in page:
            if isinstance(item, str):
                model_id = item
                value = {"id": item, "display_name": item}
            elif isinstance(item, dict):
                model_id = item.get("id") or item.get("slug") or item.get("name")
                value = dict(item)
                if isinstance(model_id, str):
                    value["id"] = model_id
                    value.setdefault("display_name", value.get("name") or model_id)
            else:
                continue
            if not isinstance(model_id, str) or not MODEL.fullmatch(model_id):
                continue
            if model_id in seen:
                continue
            seen.add(model_id)
            rows.append(value)
            if len(rows) > 10000:
                raise ValueError("Cloud Magpie returned too many models")
        if payload.get("has_more") is not True:
            return rows
        next_cursor = payload.get("last_id") or payload.get("after_id")
        if not isinstance(next_cursor, str) or not next_cursor or next_cursor == cursor or next_cursor in cursors:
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
        return []
    result = []
    for value in values:
        value = value.get("effort") if isinstance(value, dict) else value
        if isinstance(value, str) and re.fullmatch(r"[a-z0-9_-]{1,32}", value, re.I) and value not in result:
            result.append(value)
    return result


def match_versioned(base_ids, item):
    candidates = [item.get(key) for key in ("id", "slug", "name") if isinstance(item.get(key), str)]
    for candidate in candidates:
        if candidate in base_ids:
            return candidate
    suffix = set()
    for candidate in candidates:
        for model_id in base_ids:
            if model_id.endswith("/" + candidate) or candidate.endswith("/" + model_id):
                suffix.add(model_id)
    return next(iter(suffix)) if len(suffix) == 1 else None


def safe_codex_capabilities(item):
    allowed = ("default_reasoning_level", "context_window", "max_context_window",
               "auto_compact_token_limit", "effective_context_window_percent",
               "supports_search_tool", "supports_parallel_tool_calls",
               "supports_reasoning_summaries", "supports_reasoning_effort_updates",
               "supports_image_detail_original", "support_verbosity", "default_verbosity",
               "multi_agent_version", "input_modalities", "service_tiers",
               "additional_speed_tiers")
    return {key: copy.deepcopy(item[key]) for key in allowed if key in item}


def catalog_from_cloud(base_url, key, auth):
    opener = urllib.request.build_opener(NoRedirect())
    openai = openai_base(base_url)
    root = protocol_root(base_url)
    generic = model_rows(opener, openai + "/models", auth_headers(key, auth))
    if not generic:
        raise ValueError("Cloud Magpie returned no usable models")

    # Anthropic-compatible gateways sometimes paginate a different complete
    # catalog. Merge it when available, while keeping OpenAI as the fallback.
    try:
        anthropic = model_rows(opener, openai + "/models", auth_headers(key, auth, anthropic=True))
    except ValueError:
        anthropic = []
    rows = merge_rows(generic, anthropic)

    versioned = []
    try:
        versioned_payload = read_json(opener, openai + "/models?" + urllib.parse.urlencode({"client_version": CODEX_VERSION}),
                                      {**auth_headers(key, auth), "User-Agent": "codex_cli_rs/" + CODEX_VERSION})
        versioned = rows_from_payload(versioned_payload)
    except ValueError:
        versioned = []
    base_ids = {item["id"] for item in rows}
    by_id = {item["id"]: item for item in rows}
    for item in versioned:
        if not isinstance(item, dict):
            continue
        model_id = match_versioned(base_ids, item)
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
        if efforts:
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
    claude_models = [{key: item[key] for key in ("id", "display_name", "description")
                     if isinstance(item.get(key), str) and item[key]} for item in rows]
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
        if secret:
            message = message.replace(secret, "[redacted]")
    return message[:800]


def apply_one(native, home, tool, catalog, request):
    common = {"action": "apply", "tool": tool, "model": choose_model(tool, catalog["models"], request.get(tool + "Model") or request.get("model")),
              "force": bool(request.get("force"))}
    if tool == "codex":
        common["direct"] = {"provider": "magpie-cloud", "baseUrl": catalog["openaiBase"],
                               "apiKey": request["apiKey"], "auth": request["auth"],
                               "models": catalog["models"], "metadata": catalog["metadata"],
                               "codexLevels": catalog["codexLevels"],
                               "codexCapabilities": catalog["codexCapabilities"]}
    elif tool == "claude":
        common["direct"] = {"provider": "magpie-cloud", "baseUrl": catalog["protocolRoot"],
                               "apiKey": request["apiKey"], "auth": request["auth"],
                               "syncClaudeCatalog": True, "claudeModels": catalog["claudeModels"]}
    elif tool == "agy":
        common["action"] = "agy-cloud"
        common.update(extra=catalog["models"], metadata=catalog["metadata"],
                      gateway={"baseUrl": catalog["protocolRoot"], "apiKey": request["apiKey"]})
    else:
        common["action"] = "agy-gateway-cloud"
        common.update(extra=catalog["models"], metadata=catalog["metadata"],
                      gateway={"baseUrl": catalog["protocolRoot"], "apiKey": request["apiKey"]})
    return native.dispatch(common, home)


def restore_one(native, home, tool, request):
    return native.dispatch({"action": "restore", "tool": tool, "force": bool(request.get("force"))}, home)


def run(request):
    if not isinstance(request, dict):
        raise ValueError("Invalid cloud-direct request")
    operation = request.get("operation", "apply")
    tools = requested_tools(request.get("tools"))
    home = request.get("home")
    if not isinstance(home, str) or not home:
        home = None
    native = load_native()
    if operation == "restore":
        results = []
        for tool in tools:
            try:
                results.append({"tool": tool, "ok": True, "data": restore_one(native, home, tool, request)})
            except Exception as error:
                message = scrub_error(error, [request.get("apiKey")])
                if "No active" in message:
                    results.append({"tool": tool, "ok": True, "skipped": True})
                else:
                    results.append({"tool": tool, "ok": False, "error": message})
        return {"operation": operation, "success": all(item["ok"] for item in results), "results": results}

    base = normalize_base(request.get("baseUrl"))
    key = request.get("apiKey")
    auth = request.get("auth", "bearer")
    if not isinstance(key, str) or not PRINTABLE.fullmatch(key):
        raise ValueError("Invalid cloud Magpie gateway key")
    if auth not in ("bearer", "apiKey"):
        raise ValueError("Invalid cloud Magpie authentication type")
    catalog = catalog_from_cloud(base, key, auth)
    results = []
    applied = []
    for tool in tools:
        try:
            value = apply_one(native, home, tool, catalog, request)
            results.append({"tool": tool, "ok": True, "data": value})
            applied.append(tool)
        except Exception as error:
            results.append({"tool": tool, "ok": False, "error": scrub_error(error, [key, base])})
            # A partial direct switch is more dangerous than a failed one.
            # Restore only the tools changed by this invocation.
            for previous in reversed(applied):
                try:
                    restore_one(native, home, previous, request)
                    for item in results:
                        if item.get("tool") == previous:
                            item["rolledBack"] = True
                except Exception as rollback_error:
                    for item in results:
                        if item.get("tool") == previous:
                            item["rollbackError"] = scrub_error(rollback_error, [key, base])
            break
    return {"operation": operation, "success": all(item["ok"] for item in results),
            "modelCount": len(catalog["models"]), "catalogHash": catalog["catalogHash"],
            "results": results}


def main():
    try:
        request = json.load(sys.stdin)
        data = run(request)
        print(json.dumps({"ok": True, "data": data}, ensure_ascii=False))
    except Exception as error:
        print(json.dumps({"ok": False, "error": scrub_error(error, [])}, ensure_ascii=False))


if __name__ == "__main__":
    main()
