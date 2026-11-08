"""Native Codex replay against a synthetic localhost endpoint; no real histories/API."""

import argparse
import contextlib
import http.server
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import threading
import uuid

import local
import repair


def encode(rows):
    return b"".join((json.dumps(row) + "\n").encode() for row in rows)


def run(binary, parent):
    captured = []

    class Endpoint(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            self.reply(200, {"object": "list", "data": []})

        def do_POST(self):
            captured.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            self.reply(400, {"error": {"message": "Synthetic offline test endpoint",
                                      "type": "invalid_request_error", "code": "offline_test"}})

        def reply(self, status, value):
            data = json.dumps(value).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    server = http.server.HTTPServer(("127.0.0.1", 0), Endpoint)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        with tempfile.TemporaryDirectory(prefix="codex-lineage-integration-", dir=str(parent)) as temporary:
            home = Path(temporary) / "home"
            home.mkdir()
            config = ('model_provider = "OpenAI"\nmodel = "gpt-5.3-codex"\n'
                      'sandbox_mode = "read-only"\napproval_policy = "never"\n'
                      '[analytics]\nenabled = false\n[model_providers.OpenAI]\n'
                      'name = "Synthetic offline test"\nbase_url = "http://127.0.0.1:%d/v1"\n'
                      'wire_api = "responses"\nrequires_openai_auth = false\n'
                      'request_max_retries = 0\nstream_max_retries = 0\n') % server.server_port
            (home / "config.toml").write_text(config)
            identifier, physical, turn = [str(uuid.uuid4()) for _ in range(3)]
            directory = home / "sessions/2026/01/01"
            directory.mkdir(parents=True)
            base = directory / ("rollout-2026-01-01T00-00-00-" + identifier + ".jsonl")
            timestamp = "2026-01-01T00:00:00.000Z"
            meta = {"id": identifier, "session_id": identifier, "timestamp": timestamp,
                    "cwd": temporary, "originator": "codex-tui", "cli_version": "0.165.0",
                    "source": "vscode", "model_provider": "OpenAI", "history_mode": "paginated",
                    "base_instructions": {"text": "Synthetic test only."}}
            rows = [
                {"type": "session_meta", "payload": meta},
                {"type": "event_msg", "payload": {"type": "task_started", "turn_id": turn,
                    "model_context_window": 100000, "collaboration_mode_kind": "default"}},
                {"type": "response_item", "payload": {"type": "message", "id": "msg_" + "A" * 64,
                    "role": "user", "content": [{"type": "input_text", "text": "Synthetic inherited message."}]}},
                {"type": "response_item", "payload": {"type": "reasoning", "id": "rs_" + "B" * 64,
                    "summary": [], "encrypted_content": "synthetic-old-ciphertext"}},
                {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": turn,
                    "last_agent_message": "Synthetic done."}},
            ]
            for ordinal, row in enumerate(rows):
                row.update(ordinal=ordinal, timestamp=timestamp)
            original = encode(rows)
            base.write_bytes(original)
            with local.StdioRpc(home, binary) as rpc:
                assert rpc.call("thread/resume", {"threadId": identifier, "excludeTurns": True})["thread"]["id"] == identifier
            leaf = directory / ("rollout-2026-01-01T00-00-01-" + identifier + "_" + physical + ".jsonl")
            leaf_meta = dict(meta, history_base={"thread_id": identifier,
                             "end_ordinal_exclusive": len(rows), "end_byte_offset": len(original)})
            leaf.write_bytes(encode([{"ordinal": len(rows), "timestamp": timestamp,
                                     "type": "session_meta", "payload": leaf_meta}]))
            with contextlib.closing(sqlite3.connect(str(home / "state_5.sqlite"))) as db, db:
                db.execute("UPDATE threads SET rollout_path=? WHERE id=?", (str(leaf), identifier))
            plan = repair.HistoryPlan(home, leaf, identifier)
            assert plan.changed and plan.original == plan.candidate
            for segment in plan.segments:
                segment["path"].write_bytes(segment["candidate"])
                assert [len(line) for line in segment["original"].splitlines(keepends=True)] == [
                    len(line) for line in segment["candidate"].splitlines(keepends=True)]
            with local.StdioRpc(home, binary, timeout=40) as rpc:
                resumed = rpc.call("thread/resume", {"threadId": identifier, "excludeTurns": False})["thread"]
                assert resumed["id"] == identifier
                turns = rpc.call("thread/turns/list", {"threadId": identifier, "limit": 10,
                                                      "sortDirection": "desc"})["data"]
                assert len(turns) == 1
                assert not captured, "inspection and reload must not call a model"
                try:
                    rpc.call("thread/sample", {"threadId": identifier, "expectedTurnId": turns[0]["id"],
                        "effort": "low", "prompt": "Synthetic request capture only. Reply OK. Do not use tools."})
                except RuntimeError:
                    pass  # The fake endpoint deliberately rejects generation after capturing input.
            assert len(captured) == 1
            wire = captured[0].get("input", [])
            assert any("Synthetic inherited message." in json.dumps(item) for item in wire)
            assert not any(item.get("id") in {"msg_" + "A" * 64, "rs_" + "B" * 64} for item in wire)
            assert not any(item.get("type") == "reasoning" for item in wire)
            assert (home / "config.toml").read_text() == config
            return {"nativeLineageReload": "passed", "originalUuidPreserved": True,
                    "inheritedTextSent": True, "inheritedIdsAndEmptyReasoningAbsent": True,
                    "paginationOffsetsPreserved": True, "syntheticRequests": len(captured), "externalModelRequests": 0}
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    default = Path(os.environ.get("LOCALAPPDATA", "")) / "Temp/opencode" if os.name == "nt" else Path(tempfile.gettempdir())
    parser.add_argument("--temp-parent", type=Path, default=default)
    arguments = parser.parse_args()
    arguments.temp_parent.mkdir(parents=True, exist_ok=True)
    print(json.dumps(run(arguments.binary.resolve(strict=True), arguments.temp_parent), ensure_ascii=False))
