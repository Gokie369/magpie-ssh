# Magpie Tunnel Panel API Contract

This document describes the local panel HTTP API and the remote helper boundary. The API is intended for the bundled UI and local automation. It is bound to loopback and requires the panel session token.

## Stable HTTP contract

- Canonical paths use `/api/v1/...`. Existing `/api/...` paths map to the same handlers for compatibility. New clients should use the versioned path.
- Every API request sends `X-Panel-Token`. Supplied `POST` and `PUT` bodies must be JSON objects and are limited to 1 MB. An empty body is treated as `{}`.
- Every API response is JSON and uses one envelope. The page and static assets are served separately.

```json
{ "ok": true, "data": {} }
```

```json
{ "ok": false, "error": { "code": "methodNotAllowed", "message": "...", "requestId": "..." } }
```

- Errors use HTTP status codes. A known path with the wrong method returns 405 and an `Allow` header.
- Responses include `X-Request-Id` and `X-Magpie-Api-Version: 1`. Use the request ID when correlating a client failure with server-side diagnostics.
- The UI's `api()` wrapper adds `/v1` and unwraps `data`. View code should call that wrapper instead of constructing `fetch()` requests.
- API result `data.success` is reserved for operations that can partially succeed across hosts or Agents. An HTTP 200 response can therefore contain `data.success: false` and a per-target result list.
- No response may contain an SSH password or cloud gateway key. Store credentials only through the dedicated configuration paths described below.

## Route groups

All paths below are shown with the canonical `/api/v1` prefix. `{alias}` is one configured SSH alias.

| Area | Methods and paths | Purpose |
| --- | --- | --- |
| State and logs | `GET /state`, `GET /logs`, `POST /logs/clear` | Dashboard state and bounded event log |
| Local sync | `POST /sync/all`, `POST /hosts/{alias}/sync-target`, `POST /hosts/{alias}/sync` | Full Magpie sync, one target retry, or OpenCode sync |
| Cloud settings | `GET /cloud-direct/settings`, `PUT /cloud-direct/settings`, `DELETE /cloud-direct/settings` | Read safe metadata, save Base URL and key, or clear local credentials |
| Cloud direct | `POST /cloud-direct/probe`, `POST /cloud-direct/apply`, `POST /cloud-direct/restore` | Read-only remote connection probe, apply the current catalog, or restore owned configuration |
| Host lifecycle | `POST /hosts`, `DELETE /hosts/{alias}`, `POST /hosts/{alias}/update`, `/auth`, `/start`, `/stop`, `/restart`, `/check`, `/key`, `/test` | Manage SSH hosts and test the local gateway tunnel |
| Native Agent setup | `GET /local/native/{codex|claude}`, `POST /local/native/restore`, `POST /hosts/{alias}/native/{apply|restore}` | Inspect, apply or restore local and remote Agent gateway setup |
| Codex operations | `POST /hosts/{alias}/codex-daemon`, `/codex-repair`; `GET /hosts/{alias}/codex-sessions`, `/codex-backups`; `POST /hosts/{alias}/codex-backups/{preview|cleanup|clear|policy}` | Refresh and repair the Codex daemon and manage bounded history cleanup |
| Local Codex operations | `GET /local/codex-status`, `/local/codex-sessions`; `POST /local/codex-repair`, `/local/codex-backups/{preview|cleanup|clear}` | Local session repair and backup controls |
| Panel controls | `POST /ssh/rescan`, `/magpie/start`, `/all/{start|stop}`, `/external/{pid}/kill`, `/shutdown`; `POST /settings` | SSH discovery, service and panel settings |

The route registry in `server.js` is the executable source of truth. This table groups the endpoints by purpose. Add an endpoint to the registry, this contract, and a route-level test in the same change. Keep route handlers thin and put multi-step behavior in an injected service module.

## Cloud direct request shapes

The Base URL must be HTTPS and the gateway key is an ASCII printable value. There is one supported credential contract. The panel does not expose an authentication selector. Cloud catalog reads and Codex/Claude requests use `Authorization: Bearer`. Antigravity uses the same key with its Gemini protocol. Older clients may still send `auth: "bearer"` or `auth: "apiKey"` during migration. The server ignores that legacy choice and always emits the canonical Bearer request. New clients must omit `auth`.

Settings write:

```json
{ "baseUrl": "https://magpie.example/v1", "apiKey": "optional when a key is already saved" }
```

The read response is metadata only. It contains `baseUrl` and `keySaved`, never the key. An omitted key reuses the protected local key. Saving validates and protects local credentials but does not test the gateway or write a remote Agent file.

Probe request:

```json
{ "aliases": ["server-a"], "baseUrl": "https://magpie.example/v1", "apiKey": "optional when a key is saved" }
```

The panel sends the request to each selected server over SSH stdin. That server reads `/v1/models` from the supplied Base URL. A probe does not save settings, create backups, or write Agent configuration. Each result has `alias`, `success`, `modelCount`, `catalogHash`, or a redacted `error`. The cloud gateway is being tested from the remote host, so DNS, TLS, firewall and key failures are reported for the server that experienced them.

Apply request:

```json
{ "aliases": ["server-a"], "tools": ["codex", "claude"], "baseUrl": "https://magpie.example/v1", "apiKey": "optional when a key is saved" }
```

`tools` may contain `codex`, `claude`, `agy`, and `agy-gateway`, once each. A batch is limited to configured hosts and runs at most three hosts concurrently. Each Agent applies in its own remote transaction. One Agent failure does not stop the next Agent. A restore request contains `aliases` and `tools` and never requires a cloud key.

Cloud direct reads the model catalog once per target host during apply. There is no server push contract and no resident remote updater. To refresh models after the cloud Magpie catalog changes, probe connectivity if needed, then apply again. The Agent's requests continue to the configured cloud Base URL after the panel and SSH tunnel are closed.

## SSH authentication is separate

`POST /hosts/{alias}/auth` selects the SSH connection method. SSH key and password authentication remain supported because this API connects the panel to remote hosts. This is separate from cloud Magpie authentication, which has no selectable mode. SSH passwords are held in process memory and are not written to browser storage or host configuration.

## Lock and failure semantics

- Mutations for one SSH host share a per-host lock. Concurrent operations return 409 with `opBusy`. Local repair and cleanup use a separate local-target lock.
- Multi-host cloud operations take and release the same host locks as host configuration and tunnel operations. Per-host lock conflicts are represented in that host's result so other selected hosts can continue.
- A failure before remote writes is reported as a host error. An Agent failure includes its error and rollback state. The UI must not treat a host as complete when a later daemon refresh or state-save step failed.
- Error text from remote helpers is bounded and must remove known secret values before it reaches this API. Do not place request bodies, private config files or raw stdout/stderr in logs.

## Remote helper envelope

SSH helper requests are JSON sent to a short-lived Python process over standard input. A helper response uses `{ "ok": true, "data": ... }` or `{ "ok": false, "error": "safe message", "errorCode": "optional stable code" }`. That envelope is internal to the panel and is translated into the public HTTP envelope. Helper failures must not print credentials or complete configuration contents.

## Code ownership

| Module | Responsibility |
| --- | --- |
| `lib/http-api.js` | Route matching, method errors, body limits, response envelope, request ID, session gate and route locks |
| `lib/cloud-direct-settings.js` | Protected local Base URL/key storage and compatibility migration |
| `lib/cloud-direct-service.js` | Cloud probe/apply/restore validation, bounded fan-out, result shaping and secret redaction |
| `lib/ssh-config.js` | SSH config parsing and host-pattern resolution |
| `tools/cloud-direct.py` | Remote catalog read, Agent adapters and per-Agent transaction boundary |
| `native-cli.py`, `tools/agy-config.py`, `tools/agy-gateway.py` | Agent-specific config formats, snapshots, conflict checks and restoration |
| `app.js` | UI state and interaction through the single API client |
| `index.html`, `app.css`, `i18n.js` | Semantic page structure, visual system and translated copy |
| `server.js` | Process lifecycle, local Magpie sync orchestration, SSH transport and composition root |

Future extraction from `server.js` should follow bounded domains such as tunnel lifecycle, local model synchronization and Codex repair. Move a domain only when its dependencies are explicit and its existing behavior is protected by tests. Avoid creating a generic framework or remote daemon for operations that the panel can perform on demand.
