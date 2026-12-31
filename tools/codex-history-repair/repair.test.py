"""Isolated replay and lifecycle checks; never connect to a real Codex daemon."""

import contextlib
import io
import json
import os
from pathlib import Path
import sqlite3
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import repair


THREAD = "11111111-2222-4333-8444-555555555555"


def server_id(prefix):
    return prefix + "_" + "abcdef0123456789" * 4


def response(kind, **fields):
    return {"type": "response_item", "payload": {"type": kind, **fields}}


def encode(records):
    return b"".join((json.dumps(row, ensure_ascii=False) + "\n").encode() for row in records)


def decode(data):
    return [json.loads(line) for line in data.splitlines()]


def history():
    return [
        {"type": "session_meta", "payload": {"id": THREAD, "model_provider": "OpenAI"}},
        response("reasoning", id=server_id("rs"), summary=[], encrypted_content=None),
        {"type": "compacted", "payload": {
            "message": "旧压缩摘要", "retained_context": {"text": "保留原任务"},
            "replacement_history": [
                {"type": "reasoning", "id": server_id("rs"), "summary": []},
            ],
        }},
        {"type": "compacted", "payload": {
            "message": "当前压缩摘要", "retained_context": {"text": "继续原任务"},
            "replacement_history": [
                {"type": "compaction", "id": server_id("cmp"), "encrypted_content": "checkpoint-exact-bytes"},
                {"type": "reasoning", "id": server_id("rs"), "summary": [], "encrypted_content": None},
                {"type": "reasoning", "id": server_id("rs"), "summary": [{"text": "可读推理"}], "encrypted_content": "reasoning-exact-bytes"},
                {"type": "message", "id": server_id("msg"), "role": "user", "content": [{"type": "input_text", "text": "保留中文对话"}]},
                {"type": "function_call", "id": server_id("fc"), "call_id": "call_keep", "name": "shell", "arguments": '{"id":"' + server_id("msg") + '","cmd":"pwd"}'},
                {"type": "function_call_output", "id": server_id("fc"), "call_id": "call_keep", "output": "unchanged tool result"},
            ],
            "replacement_history_metadata": [{"position": i} for i in range(6)],
            "guardian_history": [{"type": "compaction", "id": server_id("cmp"), "encrypted_content": "guardian-checkpoint"}],
        }},
        response("reasoning", id=server_id("rs"), summary=[], content=None, encrypted_content=None),
        response("custom_tool_call", id=server_id("ctc"), call_id="call_custom", input="keep raw input"),
        response("custom_tool_call_output", call_id="call_custom", output={"id": server_id("msg"), "text": "结果"}),
        response("message", id="local-id", role="assistant", content=[{"text": "保留最终答复"}]),
        {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "turn-latest", "last_agent_message": "历史界面事件"}},
    ]


class FakeRpc:
    status = "idle"
    terminals = []
    path = None
    calls = None

    def __init__(self, *args, **kwargs):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass

    def call(self, method, params):
        if self.calls is not None:
            self.calls.append((method, params))
        if method == "thread/loaded/list":
            return {"data": [THREAD]}
        if method in {"thread/read", "thread/resume"}:
            return {"thread": {"id": THREAD, "path": str(self.path), "name": "测试会话", "status": {"type": self.status}}}
        if method == "thread/backgroundTerminals/list":
            return {"data": self.terminals}
        if method == "thread/turns/list":
            return {"data": [{"id": "turn-from-current-daemon", "status": "failed"}]}
        if method == "thread/sample":
            return {"text": "OK"}
        raise AssertionError(method)


class RepairTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="codex-repair-test-")
        self.addCleanup(self.temporary.cleanup)
        self.home = Path(self.temporary.name).resolve() / ".codex"
        (self.home / "sessions").mkdir(parents=True)
        (self.home / "thread-writer-locks").mkdir()
        self.source = self.home / "sessions" / "rollout.jsonl"
        self.original = encode(history())
        self.source.write_bytes(self.original)
        self.config = b'model_provider = "OpenAI"\n'
        (self.home / "config.toml").write_bytes(self.config)
        FakeRpc.path = self.source
        FakeRpc.status = "idle"
        FakeRpc.terminals = []
        FakeRpc.calls = []

    def report(self, candidate):
        return {"thread_id": THREAD, "source_sha256": repair.digest(self.original),
                "candidate_sha256": repair.digest(candidate), "applied": False}

    def test_combined_repair_handles_all_three_errors_inside_compacted_history(self):
        original_rows = history()
        original_rows[4]["payload"]["encrypted_content"] = "ciphertext-without-summary"
        original_rows[6]["payload"]["output"] = {
            "type": "reasoning", "id": server_id("rs"), "encrypted_content": "tool-result-data", "text": "工具业务数据",
        }
        candidate, counts, latest = repair.prepare_combined(encode(original_rows), THREAD)
        rows = decode(candidate)
        compacted = rows[3]["payload"]
        self.assertEqual(counts["reasoning_ciphertexts_cleared"], 2)
        self.assertEqual(counts["empty_reasoning_placeholders_removed"], 2)
        self.assertGreater(counts["server_item_ids_cleared"], 0)
        self.assertEqual(compacted["replacement_history"][0], {"type": "compaction", "id": None, "encrypted_content": "checkpoint-exact-bytes"})
        self.assertEqual(compacted["guardian_history"][0]["encrypted_content"], "guardian-checkpoint")
        self.assertEqual(compacted["replacement_history"][1]["summary"], [{"text": "可读推理"}])
        self.assertIsNone(compacted["replacement_history"][1]["encrypted_content"])
        self.assertEqual(compacted["replacement_history_metadata"], [{"position": i} for i in [0, 2, 3, 4, 5]])
        self.assertEqual(rows[5]["payload"]["output"], original_rows[6]["payload"]["output"])
        self.assertEqual(rows[0], original_rows[0])
        self.assertEqual(rows[-1], original_rows[-1])
        self.assertEqual(latest, "turn-latest")
        for key in ["text", "call_id"]:
            self.assertEqual([d[key] for d in repair.dictionaries(original_rows) if key in d],
                             [d[key] for d in repair.dictionaries(rows) if key in d])

    def test_combined_repair_is_idempotent_and_retains_archived_reasoning(self):
        first, _, _ = repair.prepare_combined(self.original, THREAD)
        second, counts, _ = repair.prepare_combined(first, THREAD)
        self.assertEqual(first, second)
        self.assertEqual(decode(first)[1]["payload"]["type"], "reasoning")
        self.assertEqual(len(decode(first)[2]["payload"]["replacement_history"]), 1)
        for key in ["server_item_ids_cleared", "reasoning_ciphertexts_cleared", "empty_reasoning_placeholders_removed", "changed_records"]:
            self.assertEqual(counts.get(key, 0), 0)

    def test_combined_repair_preserves_unknown_reasoning_fields_and_local_ids(self):
        rows = history()[:1] + [response("reasoning", id="rs_local", encrypted_content="old", future_field="keep")]
        candidate, counts, _ = repair.prepare_combined(encode(rows), THREAD)
        self.assertEqual(decode(candidate)[1]["payload"], {"type": "reasoning", "id": "rs_local", "encrypted_content": None, "future_field": "keep"})
        self.assertEqual(counts.get("empty_reasoning_placeholders_removed", 0), 0)

    def test_combined_repair_refuses_unknown_ciphertext_and_changed_checkpoint_schema(self):
        for record in [response("unknown", encrypted_content="keep"), response("compaction", encrypted_content="keep", future_context="keep"),
                       response("unknown", content=[{"type": "encrypted_content", "data": "keep"}])]:
            with self.assertRaises(RuntimeError):
                repair.prepare_combined(encode(history()[:1] + [record]), THREAD)

    def test_combined_peer_redaction_requires_plaintext_final_and_aligns_metadata(self):
        peer = {"type": "agent_message", "author": "peer", "recipient": "main", "content": [
            {"type": "encrypted_content", "data": "old"}, {"type": "text", "text": "可读中间信息"}],
            "internal_chat_message_metadata_passthrough": {"turn_id": "turn-a", "content_item_metadata": [{"a": 0}, {"a": 1}]}}
        final = {"type": "agent_message", "author": "peer", "recipient": "main", "content": [
            {"type": "text", "text": "Message Type: FINAL_ANSWER\nPayload:\n保留结论"}],
            "internal_chat_message_metadata_passthrough": {"turn_id": "turn-a"}}
        rows = history()[:1] + [{"type": "response_item", "payload": item} for item in [peer, final]]
        candidate, counts, _ = repair.prepare_combined(encode(rows), THREAD)
        self.assertEqual(decode(candidate)[1]["payload"]["content"], [peer["content"][1]])
        self.assertEqual(decode(candidate)[1]["payload"]["internal_chat_message_metadata_passthrough"]["content_item_metadata"], [{"a": 1}])
        self.assertEqual(counts["encrypted_peer_parts_removed"], 1)
        final["internal_chat_message_metadata_passthrough"]["turn_id"] = "different-turn"
        candidate, counts, _ = repair.prepare_combined(encode(rows), THREAD)
        self.assertEqual(decode(candidate)[1]["payload"], peer)
        self.assertEqual(counts["encrypted_peer_parts_preserved"], 1)

    def test_interrupted_peer_message_keeps_its_plaintext_payload_without_requiring_final(self):
        peer = {"type": "agent_message", "id": "amsg_local", "author": "/root/reviewer", "recipient": "/root",
                "content": [{"type": "input_text", "text": "Message Type: MESSAGE\nTask name: /root\nSender: /root/reviewer\nPayload:\n可读的审查进展"},
                            {"type": "encrypted_content", "encrypted_content": "old-peer-reasoning"}],
                "internal_chat_message_metadata_passthrough": {"turn_id": "interrupted-turn",
                    "content_item_metadata": [{"provenance": {"type": "tool", "namespace": "collaboration"}},
                                              {"provenance": {"type": "tool", "namespace": "collaboration"}}]}}
        for prepare in [repair.prepare_combined, repair.prepare]:
            rows = history()[:1] + [{"type": "response_item", "payload": peer}]
            candidate, counts, _ = prepare(encode(rows), THREAD)
            after = decode(candidate)[1]["payload"]
            self.assertEqual(after["content"], [peer["content"][0]])
            self.assertEqual(after["id"], "amsg_local")
            self.assertEqual(after["internal_chat_message_metadata_passthrough"], {
                "turn_id": "interrupted-turn", "content_item_metadata": [peer["internal_chat_message_metadata_passthrough"]["content_item_metadata"][0]]})
            self.assertEqual(counts["encrypted_peer_parts_removed"], 1)
            self.assertEqual(prepare(candidate, THREAD)[0], candidate)

    def test_peer_payload_inside_checkpoint_preserves_checkpoint_ciphertext_and_tool_records(self):
        for message_type, newline in [("MESSAGE", "\n"), ("FINAL_ANSWER", "\r\n")]:
            rows = history()
            peer = {"type": "agent_message", "author": "peer", "recipient": "main", "content": [
                {"type": "input_text", "text": newline.join(["Message Type: " + message_type, "Payload:", "保留正文"])},
                {"type": "encrypted_content", "encrypted_content": "old-peer-reasoning"}],
                "internal_chat_message_metadata_passthrough": {"turn_id": "interrupted-turn", "content_item_metadata": [{"part": 0}, {"part": 1}]}}
            rows[3]["payload"]["guardian_history"].append(peer)
            candidate, counts, _ = repair.prepare_combined(encode(rows), THREAD)
            checkpoint = decode(candidate)[3]["payload"]
            self.assertEqual(checkpoint["guardian_history"][0]["encrypted_content"], "guardian-checkpoint")
            self.assertEqual(checkpoint["guardian_history"][1]["content"], [peer["content"][0]])
            self.assertEqual(checkpoint["guardian_history"][1]["internal_chat_message_metadata_passthrough"]["content_item_metadata"], [{"part": 0}])
            self.assertEqual(counts["encrypted_peer_parts_removed"], 1)
            self.assertEqual(checkpoint["replacement_history"][3]["arguments"], rows[3]["payload"]["replacement_history"][4]["arguments"])

    def test_peer_without_plaintext_is_preserved_while_independent_resource_repairs_continue(self):
        for text in ["", "Message Type: MESSAGE\nPayload:\n  ", "unrelated Message Type: MESSAGE\nPayload:\ntext",
                     "Message Type: STATUS\nPayload:\nmetadata", "partial progress without a complete message envelope"]:
            peer = response("agent_message", author="peer", recipient="main", content=[
                {"type": "input_text", "text": text}, {"type": "encrypted_content", "encrypted_content": "keep"}],
                internal_chat_message_metadata_passthrough={"turn_id": "interrupted-turn"})
            other_turn_final = response("agent_message", author="peer", recipient="main", content=[
                {"type": "input_text", "text": "Message Type: FINAL_ANSWER\nPayload:\nother turn"}],
                internal_chat_message_metadata_passthrough={"turn_id": "different-turn"})
            rows = history() + [peer, other_turn_final]
            candidate, counts, _ = repair.prepare_combined(encode(rows), THREAD)
            self.assertEqual(decode(candidate)[-2], peer)
            self.assertEqual(counts["encrypted_peer_parts_preserved"], 1)
            self.assertGreater(counts["server_item_ids_cleared"], 0)
            self.assertGreater(counts["reasoning_ciphertexts_cleared"], 0)
            self.assertGreater(counts["empty_reasoning_placeholders_removed"], 0)
            self.assertEqual(repair.prepare_combined(candidate, THREAD)[0], candidate)
            with self.assertRaisesRegex(RuntimeError, "明文最终"):
                repair.prepare(encode(history()[:1] + [peer, other_turn_final]), THREAD)

    def test_empty_collaboration_message_does_not_block_resource_repair_or_lose_ciphertext(self):
        peer = response("agent_message", id="amsg_local", author="peer", recipient="main", content=[
            {"type": "input_text", "text": "Message Type: MESSAGE\nTask name: main\nSender: peer\nPayload:\n"},
            {"type": "encrypted_content", "encrypted_content": "only-message-content"}],
            internal_chat_message_metadata_passthrough={"turn_id": "interrupted-turn", "content_item_metadata": [{"source": 0}, {"source": 1}]})
        original = encode(history() + [peer])
        candidate, counts, _ = repair.prepare_combined(original, THREAD)
        self.assertEqual(decode(candidate)[-1], peer)
        self.assertEqual(counts["encrypted_peer_parts_preserved"], 1)
        self.assertGreater(counts["server_item_ids_cleared"], 0)
        self.assertNotEqual(original, candidate)

    def test_resource_repair_keeps_contents_ciphertexts_and_tool_pairs(self):
        candidate, counts, latest = repair.prepare_resource_ids(self.original, THREAD)
        rows = decode(candidate)
        current = rows[3]["payload"]
        self.assertEqual(rows[0], history()[0])
        self.assertEqual(current["replacement_history"][0], {
            "type": "compaction", "id": None, "encrypted_content": "checkpoint-exact-bytes"})
        self.assertEqual(current["replacement_history_metadata"], [{"position": i} for i in [0, 2, 3, 4, 5]])
        self.assertEqual(current["retained_context"], history()[3]["payload"]["retained_context"])
        tools_before = [d for d in repair.dictionaries(history()) if d.get("type") in repair.TOOL_TYPES]
        tools_after = [d for d in repair.dictionaries(rows) if d.get("type") in repair.TOOL_TYPES]
        self.assertEqual([{k: v for k, v in d.items() if k != "id"} for d in tools_before],
                         [{k: v for k, v in d.items() if k != "id"} for d in tools_after])
        for key in ["text", "encrypted_content", "call_id"]:
            self.assertEqual([d[key] for d in repair.dictionaries(history()) if d.get(key)],
                             [d[key] for d in repair.dictionaries(rows) if d.get(key)])
        self.assertEqual(rows[-1], history()[-1])
        self.assertEqual(counts["empty_reasoning_placeholders_removed"], 2)
        self.assertEqual(counts["empty_reasoning_records_removed"], 1)
        self.assertEqual(counts["encrypted_compaction_records_preserved"], 2)
        self.assertEqual(latest, "turn-latest")

    def test_only_effective_empty_reasoning_is_dropped(self):
        rows = decode(repair.prepare_resource_ids(self.original, THREAD)[0])
        self.assertEqual(rows[1]["payload"]["type"], "reasoning")
        self.assertEqual(len(rows[2]["payload"]["replacement_history"]), 1)
        self.assertTrue(any(d.get("encrypted_content") == "reasoning-exact-bytes" for d in repair.dictionaries(rows)))

    def test_second_resource_pass_is_noop(self):
        first = repair.prepare_resource_ids(self.original, THREAD)[0]
        second, counts, _ = repair.prepare_resource_ids(first, THREAD)
        self.assertEqual(first, second)
        self.assertEqual(counts.get("server_item_ids_cleared", 0), 0)
        self.assertEqual(counts.get("empty_reasoning_placeholders_removed", 0), 0)

    def test_unknown_ids_and_reasoning_fields_are_preserved(self):
        rows = history()[:1] + [response("reasoning", id="rs_custom", summary=[], future_field="keep")]
        original = encode(rows)
        self.assertEqual(repair.prepare_resource_ids(original, THREAD)[0], original)

    def test_misaligned_checkpoint_metadata_stops_preparation(self):
        rows = history()
        rows[3]["payload"]["replacement_history_metadata"] = []
        with self.assertRaisesRegex(RuntimeError, "元数据"):
            repair.prepare_resource_ids(encode(rows), THREAD)

    def test_thread_identity_is_checked_in_both_modes(self):
        for prepare in [repair.prepare, repair.prepare_resource_ids, repair.prepare_combined]:
            with self.assertRaisesRegex(RuntimeError, "身份"):
                prepare(self.original, "00000000-0000-0000-0000-000000000000")

    @unittest.skipUnless(os.name == "nt", "Windows directory junction")
    def test_codx_home_junction_allows_its_own_paths_but_not_nested_links(self):
        from windows_test_paths import usable_alias
        base = Path(self.temporary.name)
        target = base / "real-home"
        target.mkdir()
        link = base / "linked-home"
        subprocess.run(["cmd.exe", "/d", "/c", "mklink", "/J", str(link), str(target)],
                       check=True, stdout=subprocess.PIPE)
        nested = None
        try:
            sessions = target / "sessions"
            sessions.mkdir()
            source = sessions / "rollout.jsonl"
            source.write_bytes(
                b'{"type":"session_meta","payload":{"id":"11111111-2222-4333-8444-555555555555"}}\n')
            alias = usable_alias(self, link, target, lambda: repair.scoped_history_path(link, source))
            linked = alias / "sessions" / "rollout.jsonl"
            self.assertEqual(repair.scoped_history_path(alias, linked), source.resolve())
            plan = repair.HistoryPlan(alias, source, THREAD)
            self.assertEqual(plan.source, source.resolve())
            self.assertEqual(plan.report_fields(), {})
            plan.require_unchanged()
            outside = base / "outside"
            outside.mkdir()
            (outside / "rollout.jsonl").write_bytes(b"{}\n")
            nested = sessions / "nested"
            subprocess.run(["cmd.exe", "/d", "/c", "mklink", "/J", str(nested), str(outside)],
                           check=True, stdout=subprocess.PIPE)
            with self.assertRaisesRegex(RuntimeError, "符号链接"):
                repair.scoped_history_path(alias, alias / "sessions/nested/rollout.jsonl")
        finally:
            if nested is not None:
                nested.rmdir()
            link.rmdir()

    def paginated_history(self, parent_rows=None, child_rows=None):
        physical = "66666666-7777-4888-8999-aaaaaaaaaaaa"
        parent_rows = parent_rows or history()[:1] + [
            response("message", id=server_id("msg"), role="assistant", content=[{"text": "继承的可读答复"}]),
            response("reasoning", id=server_id("rs"), summary=[], encrypted_content="inherited-reasoning"),
        ]
        parent_rows[0]["payload"].update(history_mode="paginated", session_id=THREAD)
        for i, row in enumerate(parent_rows):
            row["ordinal"] = i
        parent = self.source.with_name("rollout-parent-" + THREAD + ".jsonl")
        parent_bytes = encode(parent_rows)
        # A tail outside the inherited cutoff must remain byte-for-byte unchanged.
        tail = response("reasoning", id=server_id("rs"), summary=[], encrypted_content="excluded-tail")
        tail["ordinal"] = len(parent_rows)
        parent.write_bytes(parent_bytes + encode([tail]))
        child = self.source.with_name("rollout-child-" + THREAD + "_" + physical + ".jsonl")
        meta = {"type": "session_meta", "payload": {"id": THREAD, "session_id": THREAD,
                "history_mode": "paginated", "history_base": {"thread_id": THREAD,
                "end_ordinal_exclusive": len(parent_rows), "end_byte_offset": len(parent_bytes)}}}
        rows = [meta] + (child_rows or [response("message", id="msg_" + THREAD, content=[{"text": "当前消息"}])])
        for i, row in enumerate(rows, len(parent_rows)):
            row["ordinal"] = i
        child.write_bytes(encode(rows))
        FakeRpc.path = child
        return parent, child, parent_bytes

    def test_inherited_repairs_are_found_when_the_current_segment_is_already_clean(self):
        parent, child, inherited = self.paginated_history()
        originals = {p: p.read_bytes() for p in [parent, child]}
        plan = repair.HistoryPlan(self.home, child, THREAD)
        self.assertTrue(plan.changed)
        self.assertEqual(plan.original, plan.candidate)
        self.assertEqual(plan.counts["server_item_ids_cleared"], 2)
        self.assertEqual(plan.counts["reasoning_ciphertexts_cleared"], 1)
        self.assertEqual(plan.counts["empty_reasoning_records_neutralized"], 1)
        self.assertNotEqual(plan.fingerprint("original"), plan.fingerprint("candidate"))
        self.assertTrue({THREAD, "66666666-7777-4888-8999-aaaaaaaaaaaa"} <= plan.lock_ids)
        for segment in plan.segments:
            self.assertEqual([len(line) for line in segment["original"].splitlines(keepends=True)],
                             [len(line) for line in segment["candidate"].splitlines(keepends=True)])
            self.assertEqual([r["ordinal"] for r in decode(segment["original"])],
                             [r["ordinal"] for r in decode(segment["candidate"])])
            self.assertEqual(segment["original"][segment["end"]:], segment["candidate"][segment["end"]:])
        self.assertEqual(decode(plan.segments[0]["candidate"])[2]["payload"], {"type": "token_count"})
        self.assertEqual(plan.report_fields()["history_segments"], 2)
        self.assertTrue(plan.report_fields()["history_byte_offsets_preserved"])
        plan.require_unchanged()
        self.assertEqual({p: p.read_bytes() for p in originals}, originals)
        for segment in plan.segments:
            segment["path"].write_bytes(segment["candidate"])
        self.assertFalse(repair.HistoryPlan(self.home, child, THREAD).changed)
        self.assertEqual(parent.read_bytes()[len(inherited):], originals[parent][len(inherited):])

    def test_plaintext_final_in_a_later_segment_can_match_an_inherited_peer(self):
        peer = response("agent_message", author="peer", recipient="main", content=[
            {"type": "encrypted_content", "encrypted_content": "old-peer"}],
            internal_chat_message_metadata_passthrough={"turn_id": "same-turn", "content_item_metadata": [{}]})
        final = response("agent_message", author="peer", recipient="main", content=[
            {"type": "input_text", "text": "Message Type: FINAL_ANSWER\nPayload:\n保留最终结论"}],
            internal_chat_message_metadata_passthrough={"turn_id": "same-turn"})
        _, child, _ = self.paginated_history(history()[:1] + [peer], [final])
        plan = repair.HistoryPlan(self.home, child, THREAD)
        self.assertEqual(plan.counts["encrypted_peer_parts_removed"], 1)
        self.assertEqual(decode(plan.segments[0]["candidate"])[1]["payload"]["content"], [])
        self.assertEqual(plan.segments[1]["original"], plan.segments[1]["candidate"])

    def test_lineage_snapshot_detects_a_changed_parent_with_an_unchanged_leaf(self):
        parent, child, _ = self.paginated_history()
        plan = repair.HistoryPlan(self.home, child, THREAD)
        before = plan.fingerprint("original")
        parent.write_bytes(parent.read_bytes().replace(b"inherited-reasoning", b"different-reasoning"))
        with self.assertRaisesRegex(RuntimeError, "继承链.*发生变化"):
            plan.require_unchanged()
        self.assertNotEqual(repair.HistoryPlan(self.home, child, THREAD).fingerprint("original"), before)
        with self.assertRaisesRegex(RuntimeError, "检查后发生变化"):
            self.run_main("--apply", "--expected-sha256", before)
        self.assertFalse((self.home / "backups").exists())

    def test_invalid_lineage_cutoffs_cycles_identities_and_missing_sources_stop_before_writes(self):
        parent, child, inherited = self.paginated_history()
        original = child.read_bytes()
        for change in [lambda b: b.update(end_byte_offset=len(inherited) - 1),
                       lambda b: b.update(end_byte_offset=len(inherited) + 99999),
                       lambda b: b.update(end_ordinal_exclusive=999),
                       lambda b: b.update(thread_id="66666666-7777-4888-8999-aaaaaaaaaaaa"),
                       lambda b: b.update(thread_id="77777777-8888-4999-aaaa-bbbbbbbbbbbb"),
                       lambda b: b.update(end_byte_offset=True)]:
            rows = decode(original)
            change(rows[0]["payload"]["history_base"])
            child.write_bytes(encode(rows))
            with self.assertRaises(RuntimeError):
                repair.HistoryPlan(self.home, child, THREAD)
        child.write_bytes(original)
        parent.write_bytes(parent.read_bytes().replace(THREAD.encode(), b"99999999-2222-4333-8444-555555555555"))
        with self.assertRaisesRegex(RuntimeError, "身份"):
            repair.HistoryPlan(self.home, child, THREAD)
        self.assertFalse((self.home / "backups").exists())

    def test_paginated_record_expansion_is_rejected_and_resource_only_mode_cannot_shrink_it(self):
        _, child, _ = self.paginated_history()
        with self.assertRaisesRegex(RuntimeError, "仅支持合并"):
            repair.HistoryPlan(self.home, child, THREAD, repair.prepare_resource_ids)
        original = b'{"type":"response_item","payload":{"type":"reasoning"}}\n'
        with self.assertRaisesRegex(RuntimeError, "更长"):
            repair.history_line(original, json.loads(original), {"type": "longer-value" * 10}, True)

    @unittest.skipUnless(os.name == "posix", "Linux lineage backup and write lifecycle")
    def test_lineage_apply_backs_up_all_segments_once_and_keeps_all_offsets(self):
        parent, child, _ = self.paginated_history()
        originals = {p: p.read_bytes() for p in [parent, child]}
        plan = repair.HistoryPlan(self.home, child, THREAD)
        report = {"thread_id": THREAD, "applied": False, **plan.report_fields()}
        with contextlib.redirect_stdout(io.StringIO()):
            destination = repair.backup_data(self.home, child, plan.original, plan.candidate, report, history=plan)
        with patch.object(repair, "CodexRpc", FakeRpc), patch.object(repair, "daemon_binary", return_value=Path("/fake/codex")), patch.object(repair, "run_daemon"):
            repair.apply_repair(self.home, THREAD, child, plan.original, plan.candidate, report, destination, history=plan)
        self.assertTrue(report["applied"])
        self.assertFalse(report["partial_apply"])
        self.assertEqual(report["resumed_thread_id"], THREAD)
        self.assertEqual((destination / "original-segment-0000.jsonl").read_bytes(), originals[parent])
        self.assertEqual((destination / "original-rollout.jsonl").read_bytes(), originals[child])
        self.assertEqual(len(repair.backups.inventory(self.home)["entries"]), 1)
        for segment in plan.segments:
            self.assertEqual(segment["path"].read_bytes(), segment["candidate"])
            self.assertEqual(len(segment["path"].read_bytes()), len(segment["original"]))

    @unittest.skipUnless(os.name == "posix", "Linux multi-file partial progress")
    def test_partial_lineage_write_reports_completed_files_and_keeps_the_full_backup(self):
        parent, child, _ = self.paginated_history(child_rows=[response("message", id=server_id("msg"), content=[{"text": "leaf"}])])
        plan = repair.HistoryPlan(self.home, child, THREAD)
        report = {"thread_id": THREAD, "applied": False, **plan.report_fields()}
        destination = repair.backup_data(self.home, child, plan.original, plan.candidate, report, history=plan)
        replace = os.replace
        def fail_leaf(source_path, target_path):
            if target_path == child:
                raise OSError("synthetic second-segment failure")
            return replace(source_path, target_path)
        with patch.object(repair, "CodexRpc", FakeRpc), patch.object(repair, "daemon_binary", return_value=Path("/fake/codex")), \
                patch.object(repair, "run_daemon") as daemon, patch.object(repair.os, "replace", side_effect=fail_leaf):
            with self.assertRaisesRegex(OSError, "second-segment"):
                repair.apply_repair(self.home, THREAD, child, plan.original, plan.candidate, report, destination, history=plan)
        self.assertTrue(report["applied"])
        self.assertTrue(report["partial_apply"])
        self.assertEqual(report["applied_files"], [str(parent.relative_to(self.home))])
        self.assertEqual(child.read_bytes(), plan.original)
        self.assertEqual((destination / "original-segment-0000.jsonl").read_bytes(), plan.segments[0]["original"])
        self.assertEqual([args[1] for args, _ in daemon.call_args_list], ["stop", "start"])
        self.assertFalse(any(child.parent.glob("*.repair-*")))

    def test_cipher_mode_does_not_remove_compaction_ciphertext(self):
        rows = history()[:1] + [
            response("reasoning", summary=[{"text": "keep summary"}], encrypted_content="old"),
            response("compaction", id=server_id("cmp"), encrypted_content="keep checkpoint"),
        ]
        candidate, counts, _ = repair.prepare(encode(rows), THREAD)
        self.assertEqual(decode(candidate)[1]["payload"]["summary"], [{"text": "keep summary"}])
        self.assertIsNone(decode(candidate)[1]["payload"]["encrypted_content"])
        self.assertEqual(decode(candidate)[2], rows[2])
        self.assertEqual(counts["reasoning_ciphertexts_cleared"], 1)

    def test_cipher_mode_still_refuses_unknown_or_unmatched_peer_ciphertext(self):
        for record in [response("unknown", encrypted_content="keep"), response(
            "agent_message", author="peer", recipient="main", content=[{"type": "encrypted_content", "data": "keep"}])]:
            with self.assertRaises(RuntimeError):
                repair.prepare(encode(history()[:1] + [record]), THREAD)

    @unittest.skipUnless(os.name == "posix", "Linux backup lock and rotation")
    def test_backup_contains_original_index_database_and_report(self):
        index = b'{"id":"original-index"}\n'
        (self.home / "session_index.jsonl").write_bytes(index)
        database = self.home / "state_5.sqlite"
        with sqlite3.connect(database) as db:
            db.execute("CREATE TABLE proof (value TEXT)")
            db.execute("INSERT INTO proof VALUES ('keep')")
        candidate = repair.prepare_resource_ids(self.original, THREAD)[0]
        report = self.report(candidate)
        with contextlib.redirect_stdout(io.StringIO()):
            destination = repair.backup_data(self.home, self.source, self.original, candidate, report)
        self.assertEqual((destination / "original-rollout.jsonl").read_bytes(), self.original)
        self.assertEqual((destination / "session_index.jsonl").read_bytes(), index)
        with sqlite3.connect(destination / database.name) as db:
            self.assertEqual(db.execute("SELECT value FROM proof").fetchone(), ("keep",))
        self.assertEqual(json.loads((destination / "report.json").read_text(encoding="utf-8")), report)
        self.assertEqual(self.source.read_bytes(), self.original)

    def run_main(self, *flags, apply_effect=None, validation=None):
        def fake_apply(home, thread, source, original, candidate, report, destination):
            report.update(applied=True, resumed_thread_id=thread, resumed_status={"type": "idle"})
        output = io.StringIO()
        with patch("sys.argv", ["repair.py", THREAD, "--codex-home", str(self.home), *flags]), \
                patch.object(repair, "CodexRpc", FakeRpc), \
                patch.object(repair, "apply_repair", side_effect=apply_effect or fake_apply) as apply, \
                patch.object(repair, "verify", side_effect=validation) as verify, \
                contextlib.redirect_stdout(output):
            if validation is None:
                verify.return_value = {"text": "OK"}
            try:
                repair.main()
            finally:
                self.output = [json.loads(line) for line in output.getvalue().splitlines()]
                self.apply_calls = apply.call_count
                self.verify_calls = verify.call_count

    def test_inspection_has_no_backup_mutation_reload_or_api_call(self):
        self.run_main()
        self.assertEqual(self.apply_calls, 0)
        self.assertEqual(self.verify_calls, 0)
        self.assertFalse((self.home / "backups").exists())
        self.assertEqual(self.source.read_bytes(), self.original)
        self.assertFalse(self.output[0]["applied"])
        self.assertEqual(self.output[0]["mode"], "combined")

    def test_noop_repair_does_not_create_backup_reload_or_verify(self):
        clean = repair.prepare_combined(self.original, THREAD)[0]
        self.source.write_bytes(clean)
        self.run_main("--apply", "--verify")
        self.assertFalse((self.home / "backups").exists())
        self.assertEqual(self.apply_calls, 0)
        self.assertEqual(self.verify_calls, 0)
        self.assertEqual(self.source.read_bytes(), clean)

    def test_busy_thread_blocks_repair_before_backup(self):
        FakeRpc.status = "active"
        with self.assertRaisesRegex(RuntimeError, "正在执行"):
            self.run_main("--apply")
        self.assertFalse((self.home / "backups").exists())
        self.assertEqual(self.apply_calls, 0)

    def test_background_terminals_block_repair_before_backup(self):
        FakeRpc.terminals = [{"id": "active-terminal"}]
        with self.assertRaisesRegex(RuntimeError, "后台终端"):
            self.run_main("--apply")
        self.assertFalse((self.home / "backups").exists())
        self.assertEqual(self.apply_calls, 0)

    def test_changed_inspected_history_blocks_repair_before_backup(self):
        with self.assertRaisesRegex(RuntimeError, "检查后发生变化"):
            self.run_main("--apply", "--expected-sha256", "0" * 64)
        self.assertFalse((self.home / "backups").exists())
        self.assertEqual(self.apply_calls, 0)

    @unittest.skipUnless(os.name == "posix", "Linux backup lock and rotation")
    def test_final_output_contains_applied_backup_and_verification(self):
        self.run_main("--apply", "--verify")
        reports = [row for row in self.output if row.get("thread_id")]
        self.assertFalse(reports[0]["applied"])
        self.assertTrue(reports[-1]["applied"])
        self.assertEqual(reports[-1]["verification"], "passed")
        self.assertEqual(reports[-1]["validation"], {"text": "OK"})
        self.assertTrue((Path(reports[-1]["backup_directory"]) / "report.json").is_file())

    @unittest.skipUnless(os.name == "posix", "Linux backup lock and rotation")
    def test_failed_verification_reports_history_already_applied(self):
        with self.assertRaisesRegex(RuntimeError, "different Azure"):
            self.run_main("--apply", "--verify", validation=RuntimeError("different Azure OpenAI resource"))
        final = self.output[-1]
        self.assertTrue(final["applied"])
        self.assertEqual(final["verification"], "failed")
        self.assertIn("different Azure", final["error"])
        self.assertTrue((Path(final["backup_directory"]) / "report.json").is_file())

    @unittest.skipUnless(os.name == "posix", "Linux backup lock and rotation")
    def test_repeated_repair_and_verification_failures_keep_one_backup(self):
        for attempt in range(4):
            if attempt < 2:
                with self.assertRaisesRegex(RuntimeError, "apply failed"):
                    self.run_main("--apply", apply_effect=RuntimeError("apply failed"))
            else:
                with self.assertRaisesRegex(RuntimeError, "verification failed"):
                    self.run_main("--apply", "--verify", validation=RuntimeError("verification failed"))
            entries = repair.backups.inventory(self.home)["entries"]
            self.assertEqual(len(entries), 1)
            self.assertTrue((Path(self.output[-1]["backup_directory"]) / "original-rollout.jsonl").is_file())
            self.assertEqual(self.source.read_bytes(), self.original)
        self.assertEqual(self.output[-1]["backup_retention"]["deletedCount"], 1)

    @unittest.skipUnless(os.name == "posix", "POSIX backup lock and rotation")
    def test_repair_creates_a_fresh_complete_backup_after_clear_all_or_safe_refusal(self):
        self.run_main("--apply")
        root = self.home / "backups/history-repair"
        previous = Path([row for row in self.output if row.get("thread_id")][-1]["backup_directory"])
        if sys.platform == "linux":
            plan = repair.backups.clear_all_inventory(self.home)
            cleared = repair.backups.clear_all(self.home, plan["snapshot"])
            self.assertTrue(cleared["complete"])
            self.assertFalse(previous.exists())
            self.assertEqual(list(root.iterdir()), [])
        else:
            # Ordinary POSIX rotation is safe without the Linux-only mount checks
            # required to clear an entire backup tree.
            before = repair.backups.inventory(self.home)["snapshot"]
            with self.assertRaises(repair.backups.CleanupError) as refused:
                repair.backups.clear_all_inventory(self.home)
            self.assertEqual(refused.exception.code, "unsupported")
            self.assertEqual(repair.backups.inventory(self.home)["snapshot"], before)
            self.assertEqual((previous / "original-rollout.jsonl").read_bytes(), self.original)
        self.assertEqual(self.source.read_bytes(), self.original)
        self.run_main("--apply")
        current = Path([row for row in self.output if row.get("thread_id")][-1]["backup_directory"])
        self.assertNotEqual(current, previous)
        self.assertFalse(previous.exists())
        self.assertEqual((current / "original-rollout.jsonl").read_bytes(), self.original)
        self.assertEqual((current / "sanitized-rollout.jsonl").read_bytes(), repair.prepare_combined(self.original, THREAD)[0])
        self.assertEqual(len(repair.backups.inventory(self.home)["entries"]), 1)
        self.assertEqual(self.verify_calls, 0)
        self.assertEqual((self.home / "config.toml").read_bytes(), self.config)

    @unittest.skipUnless(os.name == "posix", "Linux backup lock and rotation")
    def test_failed_snapshot_keeps_previous_backup_and_removes_pending_files(self):
        candidate = repair.prepare_combined(self.original, THREAD)[0]
        previous = repair.backup_data(self.home, self.source, self.original, candidate, self.report(candidate))
        write = repair.private_write

        def fail_candidate(path, data):
            if path.name == "sanitized-rollout.jsonl":
                write(path, b"partial write")
                raise OSError("disk full")
            return write(path, data)

        with patch.object(repair, "private_write", side_effect=fail_candidate):
            with self.assertRaisesRegex(OSError, "disk full"):
                repair.backup_data(self.home, self.source, self.original, candidate, self.report(candidate))
        self.assertEqual([entry["name"] for entry in repair.backups.inventory(self.home)["entries"]], [previous.name])
        self.assertEqual((previous / "original-rollout.jsonl").read_bytes(), self.original)

    @unittest.skipUnless(os.name == "posix", "Linux backup lock and rotation")
    def test_old_backup_survives_until_new_snapshot_is_complete(self):
        candidate = repair.prepare_combined(self.original, THREAD)[0]
        previous = repair.backup_data(self.home, self.source, self.original, candidate, self.report(candidate))
        write = repair.private_write

        def observe(path, data):
            self.assertEqual((previous / "original-rollout.jsonl").read_bytes(), self.original)
            return write(path, data)

        # The first report write completes the staged snapshot; later report writes follow rotation.
        with patch.object(repair, "private_write", side_effect=lambda p, d: observe(p, d) if p.parent.name.startswith(".pending-") else write(p, d)):
            current = repair.backup_data(self.home, self.source, self.original, candidate, self.report(candidate))
        self.assertFalse(previous.exists())
        self.assertTrue(current.exists())
        self.assertEqual(len(repair.backups.inventory(self.home)["entries"]), 1)

    @unittest.skipUnless(os.name == "posix", "Linux backup deletion failure")
    def test_failed_rotation_stops_before_history_write_and_does_not_accumulate_on_retry(self):
        self.run_main("--apply")
        with patch.object(repair.backups, "remove_backup", side_effect=PermissionError("deletion denied")):
            for attempt in range(2):
                with self.assertRaisesRegex(repair.backups.CleanupError, "旧备份替换未完成"):
                    self.run_main("--apply")
                self.assertEqual(self.apply_calls, 0)
                self.assertEqual(self.source.read_bytes(), self.original)
                self.assertEqual(len(repair.backups.inventory(self.home)["entries"]), 2)
        self.run_main("--apply")
        self.assertEqual(len(repair.backups.inventory(self.home)["entries"]), 1)

    @unittest.skipUnless(os.name == "posix", "Linux interrupted replacement")
    def test_failed_directory_sync_reports_history_already_replaced(self):
        candidate = repair.prepare_combined(self.original, THREAD)[0]
        report = self.report(candidate)
        destination = repair.backup_data(self.home, self.source, self.original, candidate, report)
        sync = os.fsync

        def fail_directory_sync(descriptor):
            if stat.S_ISDIR(os.fstat(descriptor).st_mode):
                raise OSError("directory sync failed")
            return sync(descriptor)

        with patch.object(repair, "CodexRpc", FakeRpc), \
                patch.object(repair, "daemon_binary", return_value=Path("/fake/codex")), \
                patch.object(repair, "run_daemon") as daemon, \
                patch.object(repair.os, "fsync", side_effect=fail_directory_sync):
            with self.assertRaisesRegex(OSError, "directory sync failed"):
                repair.apply_repair(self.home, THREAD, self.source, self.original, candidate, report, destination)
        self.assertTrue(report["applied"])
        self.assertEqual(self.source.read_bytes(), candidate)
        self.assertEqual([args[1] for args, _ in daemon.call_args_list], ["stop", "start"])

    @unittest.skipUnless(os.name == "posix", "Linux backup lock and rotation")
    def test_repair_holds_cleanup_lock_through_apply_and_verification(self):
        def applying(home, thread, source, original, candidate, report, destination):
            with self.assertRaisesRegex(repair.backups.CleanupError, "另一项"):
                repair.backups.prune(home, automatic=True)
            report.update(applied=True, resumed_thread_id=thread)
        self.run_main("--apply", "--verify", apply_effect=applying)
        self.assertEqual(self.output[-2]["verification"], "passed")

    def test_verification_uses_latest_ended_turn_and_refuses_active_tasks(self):
        with patch.object(repair, "CodexRpc", FakeRpc):
            self.assertEqual(repair.verify(self.home, THREAD, "stale-turn"), {"text": "OK"})
            samples = [params for method, params in FakeRpc.calls if method == "thread/sample"]
            self.assertEqual(samples[0]["expectedTurnId"], "turn-from-current-daemon")
            FakeRpc.status = "active"
            FakeRpc.calls = []
            with self.assertRaises(RuntimeError):
                repair.verify(self.home, THREAD, None)
            self.assertNotIn("thread/sample", [method for method, _ in FakeRpc.calls])

    @unittest.skipUnless(os.name == "posix", "Linux writer locks and atomic replace")
    def test_real_isolated_file_apply_keeps_backup_config_and_thread(self):
        candidate = repair.prepare_resource_ids(self.original, THREAD)[0]
        report = self.report(candidate)
        destination = repair.backup_data(self.home, self.source, self.original, candidate, report)
        with patch.object(repair, "CodexRpc", FakeRpc), \
                patch.object(repair, "daemon_binary", return_value=Path("/fake/codex")), \
                patch.object(repair, "run_daemon") as daemon:
            repair.apply_repair(self.home, THREAD, self.source, self.original, candidate, report, destination)
        self.assertEqual([args[1] for args, _ in daemon.call_args_list], ["stop", "start"])
        self.assertEqual(self.source.read_bytes(), candidate)
        self.assertEqual((destination / "original-rollout.jsonl").read_bytes(), self.original)
        self.assertEqual((self.home / "config.toml").read_bytes(), self.config)
        self.assertTrue(report["applied"])
        self.assertEqual(report["resumed_thread_id"], THREAD)

    @unittest.skipUnless(os.name == "posix", "Linux writer locks and atomic replace")
    def test_writer_race_refuses_replace_and_restarts_daemon(self):
        candidate = repair.prepare_resource_ids(self.original, THREAD)[0]
        report = self.report(candidate)
        destination = repair.backup_data(self.home, self.source, self.original, candidate, report)
        changed = self.original + b'{"type":"event_msg","payload":{}}\n'

        def daemon_action(binary, action, home):
            if action == "stop":
                self.source.write_bytes(changed)

        with patch.object(repair, "CodexRpc", FakeRpc), \
                patch.object(repair, "daemon_binary", return_value=Path("/fake/codex")), \
                patch.object(repair, "run_daemon", side_effect=daemon_action) as daemon:
            with self.assertRaisesRegex(RuntimeError, "备份后发生变化"):
                repair.apply_repair(self.home, THREAD, self.source, self.original, candidate, report, destination)
        self.assertEqual([args[1] for args, _ in daemon.call_args_list], ["stop", "start"])
        self.assertEqual(self.source.read_bytes(), changed)
        self.assertFalse(report["applied"])


if __name__ == "__main__":
    unittest.main()
