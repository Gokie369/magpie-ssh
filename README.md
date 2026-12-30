# magpie SSH Tunnel Panel

English | [简体中文](README.zh-CN.md)

A small Windows web panel for managing SSH reverse tunnels from a local [magpie](https://github.com/yetone/magpie) gateway to one or more Linux/Unix servers. It uses the native `ssh`, `codex`, and `claude` commands; it does not install or maintain wrapper packages.

## What it does

The panel creates this forwarding path for each server:

```text
remote 127.0.0.1:<remote-port>  <-- SSH reverse tunnel -->  local 127.0.0.1:<local-magpie-port>
```

This lets a CLI running on the remote server use the magpie instance running on your Windows machine. Servers can be started independently or together, and interrupted tunnels reconnect with backoff.

## Requirements

### Windows machine

- Windows 10 or Windows 11.
- Node.js 18 or newer: <https://nodejs.org/>
- The Windows OpenSSH client (`ssh`, `ssh-keygen`, and `scp` are normally included with Windows).
- magpie, running locally or available for the panel to start: <https://github.com/yetone/magpie>

### Remote server

- Linux or another Unix-like SSH server.
- SSH access and a user with a home directory.
- `curl` for the connection check and inference test.
- `python3` 3.7 or newer for synchronization, native configuration and history repair. The TOML parser is bundled; pip and additional Python packages are not required.
- `bash` is recommended for discovering CLI installations and for the optional Codex daemon restart button.

## Download and start

Download the repository as a ZIP from GitHub, extract it, and double-click `start-hidden.vbs` for a completely windowless start, or `start.bat` if you want a console that shows the log. Or clone it with Git:

```powershell
git clone https://github.com/Gokie369/magpie-ssh.git
cd magpie-ssh
wscript start-hidden.vbs
```

The panel listens only on `http://127.0.0.1:3480` and normally opens that address automatically. There are no npm packages to install.

### Start without a console window

`start-hidden.vbs` launches the same backend with no visible cmd/PowerShell window. Its output is written to `%LOCALAPPDATA%\magpie-ssh-panel\panel.log` (UTF-8, kept under 1 MB by dropping the oldest lines), so startup errors are still diagnosable. Use **Quit panel** in the web UI or double-click `stop-hidden.vbs` to stop it; Ctrl+C is not available in hidden mode.

`start.bat` / `stop.bat` remain available for troubleshooting and show a console window. A desktop shortcut should point to `wscript.exe "<folder>\start-hidden.vbs"` (or directly to `start-hidden.vbs`) to stay hidden.

Server selections, ports and local settings are stored in `%LOCALAPPDATA%\magpie-ssh-panel\hosts.json`, outside the code repository. An older `hosts.json` next to the panel is migrated on startup and removed only after the new file is saved successfully. Passwords are never written to this file. On Linux, runtime data uses `${XDG_STATE_HOME:-~/.local/state}/magpie-ssh-panel/`.

The event list survives restarts in a capped `events.jsonl` in the same user data directory. It stores event types, server aliases, numeric counts and known CLI names; error text, conversation names, model replies and credentials are omitted. Detailed messages remain in process memory for the current run. Panel-owned SSH processes have bounded shutdown and timeout handling, with forced termination of a stuck local child when needed. Concurrent magpie start requests share one launch.

## Quick start

1. Start magpie and confirm that its local API is listening on port `3425`, or set the port in **Settings**.
2. Open the panel and choose **Add server**.
3. Select a discovered alias under **Servers from local SSH configuration**. The panel scans `~/.ssh/config` and its `Include` files, including multiple files, wildcard paths and paths with spaces; **Rescan local SSH** refreshes the list. Discovery does not execute `Match exec` or proxy commands, or read private key contents. Actual connections use system OpenSSH and its original configuration, including jump hosts and other options.
4. For a new alias, enter the address, user, SSH port and optional local private key path; these are saved to local `~/.ssh/config`. Choose a remote tunnel port, normally `3425`.
5. Choose **Local key / SSH agent** or **Server password**. Key mode uses configured `IdentityFile` entries, default keys and the agent; load passphrase-protected keys into the agent first. Password mode connects directly without installing a key. Passwords stay only in panel process memory for connections and reconnects; they are cleared on exit and must be entered again under **Connection method** after restarting the panel. **Set up key login** remains a separate explicit action for generating a dedicated key and installing its public key.
6. Turn on the server switch. Use **Check** to verify the remote HTTP path and **Test gateway model** to make a small inference request through the gateway.
7. Optionally enable automatic start for the tunnel and automatic magpie configuration synchronization in Settings.

Different physical servers may use the same remote port. Different users on the same physical server share the same remote port space, so they need different ports. The tunnel binds both ends to loopback; it is not a public reverse proxy.

The first SSH connection uses OpenSSH `StrictHostKeyChecking=accept-new`: a new fingerprint is recorded, but a changed fingerprint is rejected. Verify the server address and fingerprint in security-sensitive environments.

Local SSH files, private keys and passwords are never included in configuration sync to servers or in repository content. Discovery results are served only by the loopback panel. Runtime configuration, the password helper and new logs live in the user data directory outside the checkout. Git also ignores `hosts*.json`, `.ssh/`, environment files, private key files, logs, database snapshots and local exports. Source and tests use fictional server and conversation examples.

## Direct provider connections on this PC or a server

Direct mode changes one CLI on one machine. Codex or Claude Code sends inference requests directly to the provider without going through Magpie or the reverse tunnel. Other clients keep their own settings. The panel edits CLI configuration and leaves the installed Magpie application intact.

1. If Magpie manages the local CLI, disconnect it in Magpie or select a native model first. Close the client and its persistent backend. Use Python 3.7 or later, available as `python` on Windows or `python3` on the server.
2. Choose a CLI under **Direct on this PC**, or select **Direct** for that CLI on a server card. Pick a compatible provider or enter an HTTPS base URL without credentials. Codex uses the Responses API, usually with a base ending in `/v1`. Claude Code uses the Anthropic API with `x-api-key` or Bearer authentication. Omit the full `/v1/responses` or `/v1/messages` request path.
3. To stop local Magpie routing, fallback and regular background refreshes for that entry, confirm **Disable in Magpie** separately. This runs `magpie provider off` and **affects every client sharing the local gateway**, even when triggered from a server card. Disabled entries remain available for direct use. Check other entries for the same provider and any temporary pauses. Manual URLs have no linked switch.
4. Check the provider's original model ID, supply a dedicated API key and confirm **Apply direct mode**. The panel does not export existing keys from Magpie. **The target CLI stores the dedicated key in plain text.** Codex uses `config.toml` under `CODEX_HOME`, defaulting to `~/.codex/`. Claude Code uses `~/.claude/settings.json`. Only a confirmed remote application sends the key over SSH. Verify the server identity first.
5. Restart the client and its backend and verify in a new session. **Test gateway model** still uses the gateway. Direct mode skips Magpie routing, fallback, proxy settings and catalog updates. Model capabilities depend on the CLI and provider. Codex uses a separate `panel_direct` provider, so older conversations grouped by provider may be temporarily hidden.

Choose **Restore original** in the same dialog to return to the configuration from before the first panel activation and restart the client. The provider switch is independent. Select **Enable in Magpie** separately if needed. Check CLI arguments, environment variables, profiles and later writes by Magpie for overrides. Previous calls, background tasks and other entries can still identify Magpie to the provider. Direct mode cannot guarantee invisibility.

## Native Codex, Claude Code and Antigravity CLI through the gateway

Server cards provide connect/restore buttons for Codex, Claude Code and Antigravity CLI. Install `agy` with `--settings` support on the server first; **Check** detects it and the panel never downloads a CLI automatically. After connecting, use the original commands:

```bash
codex
claude
agy   # open a new terminal after connecting, or source ~/.bashrc first
codex -m <magpie-model-id>
claude --model <magpie-model-id>
```

No `codex-magpie` or `claude-magpie` wrapper is installed.

### Codex

- In Codex 0.180.0, open `/model` and choose `codex/gpt-6.3-astra`. Persistent appears in the first reasoning menu. Open **More reasoning…** to find Ultra. Press `s` to use the selection for this session or Enter to make it the default.
- During a Codex sync the panel requests Magpie's versioned catalog once for all selected servers. It synchronizes per-model reasoning levels and defaults, service tiers, input types, context limits and multi-agent settings. Matching models retain the installed Codex preset and its instructions. The panel never imports instructions or tool definitions from the gateway catalog. An older gateway can supply the ordinary inventory instead. If the two inventories disagree on model IDs, the previous Codex catalog stays in place and other agents can still sync.
- After refreshing the managed daemon, the panel checks model IDs and reasoning levels. It also checks the default effort, input types, service tier IDs and multi-agent version when the client reports them. If only the versioned endpoint changes, use **Sync magpie config** to fetch it immediately. Status refreshes do not download this large catalog.
- The panel keeps the existing `model_provider` ID so existing Codex conversations remain in the same provider/history list.
- It redirects that provider to `http://127.0.0.1:<remote-port>/v1`, uses the Responses API, and uses a local placeholder bearer token. Real upstream credentials stay on the Windows magpie instance.
- It writes `~/.codex/magpie-models.json` and registers it through `model_catalog_json`, allowing `/model` to list the live magpie models and their available reasoning levels.
- Catalog sync allows normal model, reasoning-effort and unrelated settings changes while preserving the current config bytes, original backup and restore-conflict baseline. Changes to the provider, endpoint, authentication or catalog path still block sync. The panel refreshes the actual selected model and configuration-change status.
- When automatic sync or a panel sync finds a changed Codex catalog, the panel refreshes and verifies the managed remote daemon automatically. No manual restart is needed. If Codex has an active turn, the refresh waits and retries after the turn finishes. Failed refreshes retry with backoff. The manual restart button remains available when an immediate forced refresh is needed.
- After startup it checks `daemon version`, process identity and read-only `config/read` and paginated `model/list` RPCs, reporting the running version and model count. Diagnostics are returned on failure instead of trusting only the command exit code. Verification makes no model calls.
- Restarting may interrupt tasks using that managed daemon. VS Code extensions and `codex --no-daemon` use independent processes: reload the VS Code window or reopen the CLI to refresh those. Restart does not upgrade the separately installed daemon package. Reopen an existing CLI if its picker still caches the old list.

Each server card also has a **Codex home** field. Leave it blank to discover the server's `CODEX_HOME` from its environment/login shell, falling back to `~/.codex`; an explicit absolute path or `~/...` takes precedence. Native configuration, catalogs, conversation discovery, repair, backup management and daemon commands all use this directory. Claude retains its normal `~/.claude` configuration and restore state. Changing the directory requires a new history inspection or backup preview.

Codex configuration uses a complete TOML parser and validates the edited document before writing. Multiline strings, quoted and dotted keys, inline tables and unrelated settings are supported; unrelated statements keep their original text. Python 3.11+ uses `tomllib`; older versions use the included, unmodified Tomli 2.0.1 source and license.

### Claude Code

Sync details show the verified model count from Claude Code's own Anthropic-protocol catalog. It is independent of the generic OpenAI `/v1/models` inventory, so Claude aliases may legitimately have a different count. The panel compares Claude-compatible IDs and display names and updates only an existing cache for the selected source. If no cache exists, start Claude Code once and sync again. Reopen an existing session if it still shows the previous list.

Incomplete catalogs and duplicate IDs leave the previous cache intact. With automatic sync in trigger mode, failures get up to three retries subject to quiet hours.

- It updates `~/.claude/settings.json` with the remote magpie URL, model, and authentication token.
- The **bypassPermissions** option is off by default in a fresh installation. Enable it in Settings only for servers and projects you trust; it skips Claude Code permission prompts and is a significant security tradeoff.
- New connections preserve user output limits, compaction preferences and network settings. Magpie or local OpenCode model limits supply missing compaction thresholds. For example, a 400k window gets a 320k threshold. Sync updates only thresholds still owned by the panel.
- For an older connection, sync removes the panel's 32768-token cap or restores the original limit only if the applied settings and original snapshot still match their recorded hashes. It keeps the existing restriction on nonessential traffic. Restore and reconnect to apply the original network settings. Review local edits before confirming a restore.

### Antigravity CLI (agy)

- Uses the Gemini protocol: `GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:<remote-port>` (no `/v1`) and placeholder `GEMINI_API_KEY=magpie`. Upstream credentials stay on Windows. Your magpie gateway must support Gemini `/v1beta`.
- Writes separate `~/.gemini/antigravity-cli/magpie-ssh-settings.json` with `modelProvider=gemini`, the default model and `customModelsConfig.customModels`. It does not permanently switch the user's `settings.json` into API-key mode or edit Google login, saved conversations or the desktop shared gateway.
- Adds a marked `magpie-ssh agy` function to `.bashrc`, the effective Bash login file (the first existing `.bash_profile`, `.bash_login` or `.profile`), and an existing `.zshrc`. The function launches the original agy with session-only settings and environment, without another CLI installation or parent-shell environment changes. Type `agy` in a new terminal; in an existing Bash run `source ~/.bashrc`, or `source ~/.zshrc` in Zsh.
- Pick `magpie/<provider>/<model>` in `/model`. Supported `low/medium/high/xhigh/max` reasoning levels appear as extra entries when metadata provides them. `agy --model magpie/<model-id>` overrides the default. **Sync magpie config** refreshes this catalog, and active ACP sessions receive catalog update notifications. If a session's selected model is removed, its next request is rejected clearly until another model is selected.
- `agy remote-control`, `--remote-control`, `usage`, maintenance/help and explicit `--settings` commands bypass the function's gateway parameters, preserving original account behavior. A conflicting `AGY_LLM_GATEWAY_URL`, shared desktop gateway or third-party agy function blocks activation rather than being overwritten.
- **Restore Antigravity CLI** removes the panel function and restores the separate settings. Reopen existing shells to unload the already defined function. If startup files have unrelated edits, only the panel marker block is removed. The panel keeps a fixed pre-activation snapshot and does not create rolling backups. A panel model written by agy's `/model` into user settings is reset to the original selection without discarding unrelated settings.

This connects **agy as a client of magpie**. It does not copy Google login tokens to a server or install magpie's separate upstream `agy-cli` provider plugin.

Codex and Claude integrations save one fixed snapshot of the original bytes before changing a file, without accumulating repeated backups. Use **Restore Codex** or **Restore Claude** to restore the panel-managed settings from before connecting. If the config changed, restore asks for confirmation and resets only the fields managed by the panel, preserving other current settings. Edited managed fields are replaced, and no extra current-file backup is created. Without a conflict, restore writes back the original snapshot. Restoring Codex also restarts its background app-server to clear the cached catalog. This interrupts running Codex tasks; close and reopen any Codex TUI, and reload the Codex window in VS Code, to pick up the restored list.

## Magpie source switching

The Config sync page has one source selector for every remote Agent. Choose **Local Magpie · SSH reverse tunnel** when the servers should reach Magpie on this PC through the reverse tunnel. Choose **Cloud Magpie · direct remote access** when the servers should call your cloud deployment with its own HTTPS endpoint and key. The panel stores the selected source and uses the same synchronization detail view for both.

Choose **Apply source and sync** after changing the selector. Cloud mode verifies the credentials through the generic `/v1/models` inventory, reads the optional versioned Codex catalog with `client_version=0.180.0`, and obtains Claude Code's Anthropic-protocol model catalog independently. It then synchronizes Codex, Claude Code, OpenCode, Antigravity CLI (`agy`) and the Antigravity shared gateway on every configured SSH server. T3 Antigravity is included when that server uses this project's ACP launcher. Other T3 installations are marked as skipped.

Use a base URL such as `https://magpie.example.com/v1`. The panel adds the protocol paths itself. Leave query parameters, credentials, `/models`, `/responses`, `/messages` and `/v1beta` out of the base URL. Cloud Magpie needs one gateway key with OpenAI Responses, Anthropic Messages and Gemini `/v1beta` compatibility. The panel sends it as `Authorization: Bearer <gateway key>`.

### Step-by-step cloud switching

1. Start the panel locally. On Windows, double-click `start.bat`, or run `npm start` in the project directory.
2. Add and check each remote SSH server on the **Servers** page. Cloud mode sends model requests directly to the cloud endpoint, while the panel still uses SSH to write Agent configuration and synchronize model catalogs on the remote servers.
3. Open **Config sync** and choose **Cloud Magpie · direct remote access** in the source selector. The Base URL and gateway key fields will appear.
4. Enter the Base URL and gateway key supplied by the cloud Magpie deployment. The Base URL may include `/v1`, for example `https://magpie.example.com/v1`. Do not put the key in the URL or append `/models`, `/responses`, `/messages` or `/v1beta`.
5. Click **Apply source and sync** and confirm. The panel probes `/v1/models`, attempts the versioned Codex catalog, and then synchronizes Codex, Claude Code, OpenCode, agy, the Antigravity shared gateway, and T3 Antigravity when the project launcher is configured.
6. Review the per-server and per-Agent results in the sync details. Retry a failed target by itself when needed. The Codex background refresh is scheduled automatically. Reopen the model selector in an already open Codex TUI or VS Code window to load the new catalog.

Cloud mode uses manual synchronization. When the cloud catalog changes, click **Sync all** or apply the source again. The local Magpie process and local file checks stay inactive in cloud mode.

To return to local Magpie, choose **Local Magpie · SSH reverse tunnel** in the same selector and click **Apply source and sync**. The panel verifies local Magpie and moves panel-managed Agent endpoints back to the SSH tunnel. Existing login state, third-party direct providers and unrelated settings are retained. Local mode then supports the **Trigger** and **Check interval** policies in Settings.

Cloud mode is manual. It stops the local Magpie file watcher and polling loop, so the panel does not repeatedly inspect the local gateway while remote Agents are using the cloud source. Press **Sync all** or apply the source again after a cloud model change. A changed Codex config or catalog schedules a verified refresh of its active managed daemon. Unchanged catalogs do not restart Codex. If Codex is busy, the refresh waits and retries.

Switching back to local first checks that the local Magpie is reachable, then migrates the Agents managed by this panel back to the SSH tunnel. The panel preserves original login state, third-party direct providers and unrelated Agent settings. A local sync can then use trigger mode or check mode.

The cloud key stays in `cloud-magpie.json` under the panel user's local data directory. It is sent to SSH helpers through standard input and is saved in the target Agent configuration required by that client. Sync only to servers you administer and trust. The detail table reports each Agent independently, so one failed target can be retried without hiding the other results.

Codex receives its separate cloud catalog and its supported reasoning levels, including `ultra` and `persistent` when both the Magpie catalog and the installed remote Codex support them. The panel also synchronizes service tiers, input types, context limits and multi-agent metadata. If either level is missing, update the remote Codex installation and confirm that the cloud versioned `/v1/models?client_version=0.180.0` response contains that level, then run **Sync all** again. Existing TUI, VS Code and T3 Code sessions can keep an older picker. The panel verifies and refreshes its managed remote Codex daemon after a real config or catalog change. A T3 Code session that owns a separate long-running Codex process may still need to be reloaded or reconnected.

Codex uses the cloud OpenAI-compatible `/v1` endpoint. Claude Code uses the Anthropic API root with the same gateway key. OpenCode gets a `magpie-cloud` provider while its existing `magpie` provider remains available for migration. `agy` and the Antigravity shared gateway use the Gemini API. T3 catalog refresh also requires the project ACP launcher, Node.js 22 and a running T3 service.

Codex, Claude Code, OpenCode and Antigravity keep one fixed panel snapshot for their original configuration. Repeated source changes update the managed fields without creating rolling backups. Changes to unrelated Agent settings and valid model selections are retained where the configuration format allows a safe merge. Changes to managed endpoints, authentication, provider routes or the Antigravity shell wrapper still report a conflict and stop the overwrite until the current settings are reviewed.

## OpenCode and automatic synchronization

When Magpie supplies both `provider.magpie` and `providers.magpie`, the panel writes both in one operation. OpenCode 1.x can then read the older format while 2.x keeps its own options and variants. Model counts include each route once.

Use **Sync OpenCode config** on a server card to merge the local magpie provider into the remote OpenCode configuration. The panel keeps the other providers and settings, updates the remote `baseURL` to that server's tunnel port, and updates the live model list.

The panel watches these local sources:

- `~/.config/magpie/providers.json`
- `~/.config/magpie/settings.json`
- `~/.config/opencode/opencode.json`
- the live magpie `/v1/models` response

When automatic sync is enabled, a change waits briefly and then syncs all configured servers. A successful live inventory is authoritative, including an empty list: removed models disappear from the panel-owned provider and active Codex catalogs. If the gateway is unavailable or returns an invalid inventory, OpenCode synchronization preserves the remote model list and automatic catalog synchronization waits for recovery. Equal OpenCode configuration and Codex catalogs skip writes. Synchronization preserves unrelated providers and settings and does not create rolling backups. An existing `opencode.jsonc` is never silently shadowed by creating a new `opencode.json`.

If a server's T3 Antigravity provider uses this project's `antigravity-magpie` ACP launcher, the same sync also refreshes T3's Antigravity model cache. Over SSH, the panel sends the model IDs and catalog fingerprint, triggers a provider catalog refresh on the remote T3 service, and verifies that the cached `magpie/` IDs exactly match the local list. Changes to the catalog, reasoning levels or output limits trigger a refresh; an unchanged catalog with a matching cache skips the probe. Servers without the launcher are skipped.

Keep the local panel and Magpie running with automatic sync enabled. **Trigger mode** is the default. It watches `~/.config/magpie/providers.json`, `settings.json` and the OpenCode configuration, then syncs one second after a file change. **Check mode** polls at a custom interval, with 60 seconds as the default and a range of 15 to 86400 seconds. Both automatic modes pause from 23:00 to 09:00 and resume at 09:00. Failed syncs retry after at least 30 seconds, and Codex daemon refreshes have their own retry schedule. If the running gateway changes its inventory without changing a watched local file, use **Sync magpie config** or choose Check mode. Completion time depends on SSH and the other server synchronization steps. The remote host needs Node.js 22 (built-in WebSocket support) and a running T3 service. The helper creates a temporary T3 session with a 5-minute lifetime and revokes it after the refresh. Manual sync also refreshes the Codex daemon automatically.

New and restored ACP sessions use the refreshed catalog, and existing sessions receive model-option notifications. A turn already in progress keeps the catalog snapshot it started with. If its selected model is removed, the next turn is blocked until another model is selected. A running bridge clears Magpie options for an empty catalog instead of leaving stale models visible; synchronization resumes when models return. A fresh bridge still requires at least one model at startup.

Current Codex versions reject an empty custom model catalog. When the gateway returns no models, the panel keeps the disk inventory accurate and asks you to restore models first. Restart preflight blocks the operation before stopping a healthy daemon. Restore gateway models, sync again, then restart.

Only an explicit allowlist of client metadata is sent: recognized runtime packages, model IDs and names, reasoning variants, safe generation settings, supported compatibility flags, capabilities, costs and context/output limits. Unknown fields, custom runtime paths, arbitrary request bodies, headers, environment values and `{env:...}` / `{file:...}` expansions are excluded. Custom extensions outside this allowlist need a manual remote merge. The remote provider uses the fixed `magpie` placeholder token; upstream credentials, login files, quotas and other local gateway data stay on this PC.

The panel fills missing model declarations in both OpenCode config formats from the live inventory. Antigravity and Claude can use live metadata even without a local OpenCode provider. A listed model or service tier describes client options. Actual tool execution, media support, throughput, billing and access depend on the gateway and upstream provider. Features tied to a native account or cloud service can still require the original login.

## Repairing Codex history compatibility

If Windows blocks an untrusted directory junction with error 448, point `CODEX_HOME` at the physical directory and restart the panel. The panel leaves Windows trust policy unchanged and rejects links inside the history directories.

One operation handles three history errors: `The requested item was created under a different Azure OpenAI resource`, `The encrypted content ... could not be verified` / `Encrypted content could not be decrypted or parsed`, and `Item ... not found` / `store=false`. `Error running remote compact task` is an outer label; inspect its attached inner error. Healthy history can contain ciphertext and server IDs; finding them does not prove a fault or justify routine cleanup.

Use **Local Codex → History repair** for this Windows PC, or the same button on an SSH server card. **Conversation location** switches between local and remote history; the backup dialog has its own location selector.

**Local Windows repair** uses the panel process's `CODEX_HOME`, defaulting to `~/.codex`. It reads the local index, read-only SQLite metadata and active transcripts directly, without SSH. The latest indexed name is used; the active database path takes precedence over obsolete duplicate rollout files. Ambiguous names or paths stop the operation. Inspection does not start Codex, create backups or call a model.

Before a local write, finish tasks and background terminals and exit Codex Desktop, CLI and the VS Code Codex extension. The panel shows detected client PIDs and checks again before backup and writing, without terminating clients. Native Windows writer locks cover the whole file; atomic replacement preserves file permissions and validates the UUID, transcript and configuration hashes. Executables are discovered on PATH and in Codex Desktop/VS Code installations. A short-lived app-server reloads the original UUID after repair; optional verification uses the latest ended turn. Without an executable, file repair remains available but the conversation must be reopened manually and API verification is unavailable. Local Python 3.7+ is required. Restart the panel after changing `CODEX_HOME`.

To repair:

1. Choose a recent conversation or enter its name (for example `sample-session`) or UUID. Suggestions use the latest name and select by UUID to avoid duplicate-name and rename ambiguity.
2. Optionally paste the full error to check applicability. There is no mode to select.
3. Press **One-click repair** directly. The backend checks automatically and binds the current UUID, complete history lineage, configuration hash, resolved history directory and helper version, then backs up, repairs all three issues and reloads the original UUID. No manual check is required. Optional **Check only** shows proposed changes without backups, restarts or model requests. Changed history, configuration or directory invalidates the inspection.
4. Original and candidate records, the existing session index and history SQLite are backed up to `CODEX_HOME/backups/history-repair/<time>-<session-id>/`. Free disk space is checked before replacing an older backup or writing history, and SQLite backup progress has a timeout. The new backup is completed before replacing that session's previous copies and writing history under the writer lock. At most one backup is retained per session.
5. Counts for all three fixes, backup rotation, reload outcome and API verification status are shown; the JSON report can be downloaded. Optional verification sends one real request through the original session/current gateway with the full effective context and ordinary API usage. Not verified, applied but verification failed, and verified `OK` are distinct outcomes. If nothing needs repair, no new backup, reload or model request occurs.

The combined repair clears known optional server IDs on messages, reasoning, tools and compaction checkpoints, clears known `reasoning.encrypted_content`, then removes empty reasoning placeholders from the effective context, including items made empty by clearing ciphertext. Compacted history metadata stays aligned. Encrypted intermediate peer parts are removed only if that message has a complete plaintext `MESSAGE` / `FINAL_ANSWER` payload, or the same sender, recipient and turn already have a plaintext final answer. An interrupted message with its own plaintext payload needs no separate final answer; existing plaintext stays identical. Clearing ciphertext loses the corresponding internal reasoning state.

Paginated conversations follow `session_meta.history_base` through every inherited prefix. Reports and inspection tokens bind the entire lineage. Individual record byte lengths, ordinals, segment cutoffs and excluded tails stay unchanged. Top-level empty reasoning becomes an empty token-count event at the same ordinal, avoiding a pagination gap. One backup contains every segment's original and candidate, still capped at one backup per conversation. Missing sources, cycles, conflicting identities or inconsistent boundaries stop the operation. `CODEX_HOME` itself may be a symlink or Windows junction; links beneath `sessions` or `archived_sessions` are rejected, and locks and writes use the resolved directory. An interrupted multi-file apply reports the files already written and retains the complete backup.

Archived conversations appear with an **Archived** label. They can be inspected and repaired while keeping their archive state; repair skips automatic resume. Restore the conversation in Codex before reopening it or requesting API verification. An unreadable current session database stops discovery instead of selecting a possibly obsolete transcript from an older database.

Readable summaries and messages, tool arguments and outputs, `call_id` links, the thread ID, current gateway, provider and model settings are preserved. Fields such as `id`, `type` and `encrypted_content` inside tool business data are left intact. Contextual ciphertext in encrypted `compaction` checkpoints stays identical. Verification may still fail if that ciphertext is incompatible; the checkpoint is preserved. A known peer message without its own confirmed complete plaintext payload or a same-turn final answer keeps its ciphertext and metadata. Combined repair continues with other known items and reports the retained count; persistent decryption errors need further investigation. Unknown encrypted structures still stop repair.

SSH sessions must be idle. Running tasks, pending input or background terminals stop repair instead of being killed; other clients reconnect after the brief restart. Local Windows repair uses closed clients and native writer locks as described above. Return to the original conversation afterwards, and refresh or reopen it if the old error is still on screen.

Upstream account, deployment or Azure resource rotation can cause these errors. If they recur within a few turns, ask the gateway operator to inspect `trace_id` and resource/ciphertext compatibility for the same session. Local repair cannot guarantee compatible future routing. Do not use it for 401, 429, quota or network errors.

Informed by [codex-api-compat](https://github.com/Lester0504/codex-api-compat), repair recognizes non-hex server IDs and distinguishes 429/rate limits/temporary high demand from history failures. Long server IDs are cleared only on known history items; short local IDs remain intact. An ID-only `item_reference` stops repair because its complete context cannot be established, rather than silently dropping it. Business fields and compaction ciphertext are preserved. No compatibility proxy is reinstalled; the current gateway and provider configuration stay in place.

The tool lives in `tools/codex-history-repair/`. Local runs execute these scripts directly; SSH sends them to a temporary directory on the server for each run, leaving any existing `~/.codex/tools/` copy untouched.

### Cleaning up repair backups

**Manage backups** is available under **Local Codex**, on each server card and in the history repair dialog. It lists entries and sizes under `CODEX_HOME/backups/history-repair/` at the selected location (default `~/.codex/backups/history-repair/`) and explains retention for old-backup cleanup. The preview counts nested files, including config and compatibility archives created by other tools. Symlinks and Windows junctions are counted as links without accessing their targets.

The fixed policy is **at most one repair backup per conversation, with automatic replacement enabled**. Saved rules from older versions are migrated. The previous backup stays usable until the staged replacement is fully written and synced. The complete replacement is promoted, older copies for that session are removed, and only then is history repaired. Old and staged files coexist briefly during creation. Failed repairs, reloads or verification still retain only the new complete backup, without recent, unfinished-repair or verified-backup exemptions. A failed backup write removes its staging files and preserves the previous backup.

**Preview cleanup** only reads directories and reports. **Delete previewed old backups** deletes only the listed snapshot directories. A preview expires after 15 minutes; added or changed backups, or an updated cleanup helper, require another preview. Deletion is limited to recognized ordinary files in recognized snapshot directories and does not use recursive removal.

**Clear all backups** removes every entry under this directory on the **selected PC or server** after one confirmation. This includes the last backup, incomplete snapshots, config copies and old compatibility or compaction archives; it does not retain one per conversation. The scope is fixed to this backup directory. Actual sessions, the session index, current configuration and other backup directories are unaffected. Clearing leaves zero backups; the next history repair still creates a new one first.

Clearing is bound to the complete previewed directory tree, file content hashes, metadata and resolved `CODEX_HOME`. Added or changed content, a changed directory target or an updated helper invalidates the preview. Linux uses pinned directory descriptors; Windows uses native file handles without following reparse points. Neither uses a broad recursive path deletion. Clearing shares the repair lock. A deletion failure stops the operation and reports removed items, bytes, remaining contents and errors. Deletion cannot be undone. Opening or refreshing the dialog previews only; it never clears automatically.

Starting or refreshing the panel does not delete accumulated backups. Repair automatically rotates the target session; **Manage backups** can preview and prune older copies across all sessions on that server. Backup creation, rotation, repair and verification share a remote lock so cleanup cannot delete an active snapshot. Unexpected content, symlinks or deletion permissions that prevent safe replacement stop repair with a reported error, before creating additional backups. A filesystem deletion failure may temporarily leave directories to clean up; retries first reconcile the existing directories.

## Language and controls

The web UI includes a Chinese/English switch in the top-right controls. The choice is stored in browser local storage and is sent to the local API for translated errors and logs.

- **Start all / Stop all** affects only tunnels managed by this panel.
- **Quit panel** closes the panel and its tunnels but does not stop magpie.
- Closing the browser tab does not stop the backend or tunnels.
- Run `stop-hidden.vbs` (no window) or `stop.bat`, use **Quit panel**, or press Ctrl+C for a normal shutdown.
- Re-running `start-hidden.vbs` or `start.bat` while the panel is already running opens the existing panel instead of creating a second one.
- The panel can identify SSH tunnel processes outside its own process tree. It only ends one after explicit confirmation.

## Security notes

- The panel and all tunnel endpoints bind to `127.0.0.1`; do not expose port `3480` through a proxy or port forward.
- API requests require a random token generated for each panel launch and cross-site browser origins are rejected. This protects against accidental browser requests, not against another local Windows user with access to the same machine.
- Passwords are used only for SSH authentication and are never written to `hosts.json`. Password-mode credentials stay in panel process memory for reconnects; key installation is a separate explicit action.
- The panel does not provide arbitrary remote shell execution. It sends narrowly scoped scripts for checks and configuration updates.
- `bypassPermissions` can allow destructive commands without confirmation. Keep it disabled unless the server and project are trusted.
- The panel refuses changed SSH host keys and invalid JSON/configuration instead of silently overwriting them.

## Troubleshooting

### Remote port is in use

When this happens, the panel first checks whether the listener belongs to an old SSH session owned by the same remote user. If it can verify that safely, it sends a normal `TERM` signal to that old SSH session and reconnects immediately. It never kills a normal service, another user's SSH session, or uses `kill -9`. If ownership cannot be verified, the panel leaves the listener alone, retries with backoff, and you can stop the old tunnel manually or choose another remote port.

### SSH is established but the check fails

Confirm that magpie is running locally, that the local port in Settings matches magpie, and that `curl http://127.0.0.1:<remote-port>/v1/models` works on the remote server.

### `/model` still shows an old Codex list

Click **Restart Codex server** on the connected server card, or run:

```bash
codex app-server daemon restart
```

This may interrupt active Codex work. For a temporary diagnostic, run `codex --no-daemon`.

### A CLI configuration changed after connection

The panel marks the config as changed. Safe edits to unrelated settings and valid model selections can continue through sync. If an endpoint, credential, provider route or managed Antigravity shell block changed, the panel reports a conflict and stops that write until it is reviewed. **Restore** removes or restores panel-managed fields while keeping other current settings where the Agent format allows a safe merge. Managed fields are replaced. Conflict recovery does not create another rolling backup, and the fixed pre-connection snapshot remains available.

### The panel will not start

Check that Node.js is version 18 or newer, that port `3480` is available, and that `hosts.json` is valid JSON. The panel refuses to replace an invalid `hosts.json`.

## Files and development

- `server.js` — local backend, HTTP API, SSH process management, and synchronization.
- `index.html` — browser UI.
- `i18n.js` — shared Chinese/English message tables.
- `native-cli.py` — remote native CLI configuration and byte-preserving backup/restore helper.
- `tools/agy-config.py`, `tools/agy-gateway.py` — Antigravity CLI and shared gateway configuration helpers.
- `tools/agy-magpie-acp.mjs` — Magpie model discovery and routing for native Antigravity ACP sessions; see `tools/agy-magpie-acp.md` for usage.
- `tools/sync-t3-antigravity.mjs` — remote T3 Antigravity catalog refresh and model ID verification.
- `tools/toml-config.py`, `tools/vendor/tomli/` — validated TOML edits and the bundled parser/license for older Python.
- `tools/sync-opencode.py` — authoritative provider synchronization, no-op detection and atomic replacement.
- `tools/codex-history-repair/` — combined repair for three Codex history errors, single backup rotation and isolated replay tests; the CLI checks by default.
- `start.bat` / `stop.bat` — Windows launch and shutdown scripts with a console.
- `start-hidden.vbs` / `stop-hidden.vbs` — windowless launch and shutdown; output goes to `panel.log`.
- `tools/test.js`, `tools/test-ssh.py`, `tools/config.test.py` and the other `*.test.*` files — portable entry points and isolated regressions.
- `.github/workflows/test.yml` — Windows, Linux and macOS test matrix across supported Node/Python versions.

Run the tests from the project directory:

```powershell
npm test
npm run check
npm run test:node
npm run test:python
# Optional native paginated-lineage check; requires a local Codex binary:
python -B tools/codex-history-repair/lineage.integration.py --binary <path-to-codex>
# Optional SSH validation on a server you choose:
python -B tools/test-ssh.py <ssh-alias> --native
```

`npm test` requires Git and Python 3.7+ as well as Node; set `PYTHON` to an interpreter path if discovery needs help. It checks syntax and runs Node and Python suites, with Python site packages disabled. Unit tests use isolated homes, fake clients and temporary backup trees, clear inherited Codex state overrides and do not contact your servers or modify real CLI configuration. Platform-specific cases are skipped on other systems; the CI matrix covers both Windows handles/junctions and POSIX locks/deletion.

The optional SSH runner transfers only explicitly listed source/test files to a temporary directory, excludes Git metadata and all local runtime/private files, and removes the directory on exit. `--native` additionally runs the installed Codex binary against a synthetic loopback endpoint, verifies original-UUID reload and inherited-context replay, and captures one deliberately rejected test request. It does not send an external model request or access real conversations. The standalone native check uses the same isolation.

## License

This project is released under the [MIT License](LICENSE). magpie, Codex, Claude Code, OpenCode, and Node.js remain the property of their respective authors.

Bundled Tomli 2.0.1 is distributed under its [upstream MIT license](tools/vendor/tomli/LICENSE); provenance and the verified distribution hash are recorded in [tools/vendor/README.md](tools/vendor/README.md).
