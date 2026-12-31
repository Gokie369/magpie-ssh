"""Isolated local history tests; Windows cases use real native file/backup locks."""

import contextlib
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import local
import backups
import repair


THREAD = "11111111-2222-4333-8444-555555555555"
OTHER = "66666666-7777-4888-8999-aaaaaaaaaaaa"


def encode(rows):
    return b"".join((json.dumps(row, ensure_ascii=False) + "\n").encode("utf-8") for row in rows)


def history():
    return [
        {"type": "session_meta", "payload": {"id": THREAD, "model_provider": "OpenAI"}},
        {"type": "compacted", "payload": {"message": "保留摘要", "replacement_history": [
            {"type": "compaction", "id": "cmp_" + "opaque" * 8, "encrypted_content": "keep-real-checkpoint"}]}},
        {"type": "response_item", "payload": {"type": "message", "id": "msg_" + "A" * 48, "role": "user",
                                                "content": [{"type": "input_text", "text": "保留用户内容"}]}},
        {"type": "response_item", "payload": {"type": "reasoning", "id": "rs_" + "opaque" * 8, "summary": [], "encrypted_content": "old-reasoning"}},
        {"type": "response_item", "payload": {"type": "function_call", "id": "fc_" + "b" * 48, "call_id": "call_keep",
                                                "name": "example", "arguments": '{"id":"user-id","encrypted_content":"user-data"}'}},
        {"type": "response_item", "payload": {"type": "function_call_output", "call_id": "call_keep", "output": "keep output"}},
        {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "old-turn"}},
    ]


class LocalTests(unittest.TestCase):
    def setUp(self):
        parent = Path(os.environ.get("LOCALAPPDATA", tempfile.gettempdir())) / "Temp/opencode" if os.name == "nt" else Path(tempfile.gettempdir())
        parent.mkdir(parents=True, exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(prefix="codex-local-test-", dir=str(parent))
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name).resolve() / "codex-home"
        self.home.mkdir()
        self.source = self.home / "sessions/2026/01/01" / ("rollout-2026-01-01T00-00-00-" + THREAD + ".jsonl")
        self.source.parent.mkdir(parents=True)
        self.original = encode(history())
        self.source.write_bytes(self.original)
        self.config = b'model_provider = "OpenAI"\nmodel = "example-model"\n[model_providers.OpenAI]\nname = "magpie"\nbase_url = "http://127.0.0.1:3425/v1"\n'
        (self.home / "config.toml").write_bytes(self.config)
        (self.home / "session_index.jsonl").write_bytes(encode([{"id": THREAD, "thread_name": "本地示例", "updated_at": "2026-01-01"}]))

    def run_main(self, request):
        output = io.StringIO()
        with patch("sys.argv", ["local.py", "--codex-home", str(self.home)]), \
                patch("sys.stdin", io.StringIO(json.dumps(request))), contextlib.redirect_stdout(output):
            try:
                local.main()
            finally:
                self.output = [json.loads(line) for line in output.getvalue().splitlines()]
        return self.output[-1]

    def apply(self, **kwargs):
        with patch.object(local, "clients", return_value=[]), patch.object(local, "find_binary", return_value=None):
            return self.run_main({"action": "repair", "session": "本地示例", "apply": True, **kwargs})

    def test_inspection_is_offline_readonly_and_accepts_latest_name_or_uuid(self):
        before = set(self.home.rglob("*"))
        with patch.object(local.subprocess, "Popen", side_effect=AssertionError("inspection must not start processes")):
            report = self.run_main({"action": "repair", "session": "本地示例"})
        self.assertEqual(report["thread_id"], THREAD)
        self.assertFalse(report["applied"])
        self.assertEqual(report["counts"]["server_item_ids_cleared"], 4)
        self.assertEqual(report["counts"]["encrypted_compaction_records_preserved"], 1)
        self.assertEqual(set(self.home.rglob("*")), before)
        self.assertEqual(self.source.read_bytes(), self.original)
        self.assertEqual(local.resolve(self.home, THREAD.upper()), THREAD)
        self.assertEqual(local.sessions(self.home)[0]["name"], "本地示例")

    def test_latest_rename_and_ambiguous_names_are_not_silently_selected(self):
        index = self.home / "session_index.jsonl"
        index.write_bytes(encode([{"id": THREAD, "thread_name": "old"}, {"id": THREAD, "thread_name": "new"}, {"id": OTHER, "thread_name": "new"}]))
        with self.assertRaisesRegex(RuntimeError, "唯一定位"):
            local.resolve(self.home, "old")
        with self.assertRaisesRegex(RuntimeError, "唯一定位"):
            local.resolve(self.home, "new")
        self.assertEqual(local.index_rows(self.home)[THREAD]["name"], "new")

    def test_local_inspection_accepts_interrupted_peer_with_its_own_plaintext_message(self):
        peer = {"type": "response_item", "payload": {"type": "agent_message", "author": "peer", "recipient": "main",
                "content": [{"type": "input_text", "text": "Message Type: MESSAGE\nPayload:\n保留中间答复"},
                            {"type": "encrypted_content", "encrypted_content": "old-peer-ciphertext"}],
                "internal_chat_message_metadata_passthrough": {"turn_id": "interrupted-turn", "content_item_metadata": [{}, {}]}}}
        original = encode(history() + [peer])
        self.source.write_bytes(original)
        with patch.object(local.subprocess, "Popen", side_effect=AssertionError("inspection must stay offline")):
            report = self.run_main({"action": "repair", "session": THREAD})
        self.assertEqual(report["counts"]["encrypted_peer_parts_removed"], 1)
        self.assertFalse(report["applied"])
        self.assertEqual(self.source.read_bytes(), original)
        self.assertFalse((self.home / "backups").exists())

    def test_local_inspection_keeps_ciphertext_only_peer_and_reports_other_repairs(self):
        peer = {"type": "response_item", "payload": {"type": "agent_message", "author": "peer", "recipient": "main",
                "content": [{"type": "input_text", "text": "Message Type: MESSAGE\nTask name: main\nSender: peer\nPayload:\n"},
                            {"type": "encrypted_content", "encrypted_content": "keep-opaque-message"}],
                "internal_chat_message_metadata_passthrough": {"turn_id": "interrupted-turn", "content_item_metadata": [{}, {}]}}}
        original = encode(history() + [peer])
        self.source.write_bytes(original)
        report = self.run_main({"action": "repair", "session": THREAD})
        self.assertEqual(report["counts"]["encrypted_peer_parts_preserved"], 1)
        self.assertEqual(report["counts"]["server_item_ids_cleared"], 4)
        self.assertFalse(report["applied"])
        self.assertEqual(self.source.read_bytes(), original)
        self.assertFalse((self.home / "backups").exists())

    def test_live_database_resolves_fresh_rollout_without_updating_database(self):
        duplicate = self.source.with_name("rollout-old-" + THREAD + ".jsonl")
        duplicate.write_bytes(self.original)
        database = self.home / "state_5.sqlite"
        with contextlib.closing(sqlite3.connect(str(database))) as connection, connection:
            connection.execute("CREATE TABLE threads (id TEXT, rollout_path TEXT, title TEXT, updated_at INT, archived INT)")
            connection.execute("INSERT INTO threads VALUES (?, ?, 'old title', 1, 0)", (THREAD, str(self.source)))
        before = database.read_bytes()
        self.assertEqual(local.locate(self.home, THREAD), self.source)
        self.assertEqual(database.read_bytes(), before)
        self.assertEqual(local.names(self.home)[THREAD]["name"], "本地示例")
        database.unlink()
        with self.assertRaisesRegex(RuntimeError, "唯一定位"):
            local.locate(self.home, THREAD)

    def test_archived_sessions_are_discovered_and_external_database_paths_are_rejected(self):
        database = self.home / "state_5.sqlite"
        with contextlib.closing(sqlite3.connect(str(database))) as connection, connection:
            connection.execute("CREATE TABLE threads (id TEXT, rollout_path TEXT, archived INT)")
            connection.execute("INSERT INTO threads VALUES (?, ?, 1)", (THREAD, str(self.source)))
        self.assertTrue(local.sessions(self.home)[0]["archived"])
        self.assertEqual(local.locate(self.home, THREAD), self.source)
        report = self.run_main({"action": "repair", "session": THREAD})
        self.assertTrue(report["archived"])
        with self.assertRaisesRegex(RuntimeError, "归档"):
            self.run_main({"action": "repair", "session": THREAD, "apply": True, "verify": True})
        with contextlib.closing(sqlite3.connect(str(database))) as connection, connection:
            connection.execute("UPDATE threads SET archived=0, rollout_path=?", (str(self.home / "config.toml"),))
        with self.assertRaisesRegex(RuntimeError, "sessions"):
            local.locate(self.home, THREAD)

    def test_source_and_configuration_snapshots_are_checked_before_backups(self):
        for field in ["expectedHash", "expectedConfig"]:
            with self.assertRaisesRegex(RuntimeError, "检查后发生变化"):
                self.run_main({"action": "repair", "session": THREAD, "apply": True, field: "0" * 64})
            self.assertFalse((self.home / "backups").exists())

    def test_unreadable_database_stops_instead_of_selecting_an_obsolete_rollout(self):
        (self.home / "state_5.sqlite").write_bytes(b"not a database")
        with self.assertRaisesRegex(RuntimeError, "数据库"):
            self.run_main({"action": "repair", "session": THREAD})
        self.assertEqual(self.source.read_bytes(), self.original)

    @unittest.skipUnless(os.name == "nt", "Native Windows linked home apply")
    def test_linked_codex_home_full_inspection_apply_backup_and_reporting(self):
        from windows_test_paths import usable_alias
        target = self.home
        alias = target.with_name("linked-home")
        subprocess.run(["cmd.exe", "/d", "/c", "mklink", "/J", str(alias), str(target)],
                       check=True, stdout=subprocess.PIPE)
        try:
            self.home = alias
            self.home = usable_alias(self, alias, target, lambda: self.apply())
            self.assertFalse((target / "backups").exists())
            self.assertEqual(self.source.read_bytes(), self.original)
            database = target / "state_5.sqlite"
            aliased_source = self.home / self.source.relative_to(target)
            with contextlib.closing(sqlite3.connect(str(database))) as connection, connection:
                connection.execute("CREATE TABLE threads (id TEXT, rollout_path TEXT, archived INT)")
                connection.execute("INSERT INTO threads VALUES (?, ?, 0)", (THREAD, str(aliased_source)))
            checked = self.run_main({"action": "repair", "session": THREAD})
            self.assertFalse(checked["applied"])
            applied = self.apply(expectedHash=checked["source_sha256"], expectedConfig=checked["configuration_sha256"])
            self.assertTrue(applied["applied"])
            self.assertEqual(Path(applied["source"]), self.source)
            self.assertEqual((target / "config.toml").read_bytes(), self.config)
            self.assertEqual((Path(applied["backup_directory"]) / "original-rollout.jsonl").read_bytes(), self.original)
            self.assertEqual(backups.inventory(target)["totalCount"], 1)
            nested = target / "sessions/alias-home"
            subprocess.run(["cmd.exe", "/d", "/c", "mklink", "/J", str(nested), str(target)],
                           check=True, stdout=subprocess.PIPE)
            try:
                with self.assertRaisesRegex(RuntimeError, "重解析点"):
                    repair.scoped_history_path(target, nested / self.source.relative_to(target))
            finally:
                nested.rmdir()
        finally:
            self.home = target
            alias.rmdir()

    @unittest.skipUnless(os.name == "nt", "Native Windows archived apply")
    def test_archived_transcript_can_be_repaired_without_unarchiving_or_resuming(self):
        archive = self.home / "archived_sessions" / self.source.name
        archive.parent.mkdir()
        self.source.rename(archive)
        self.source = archive
        database = self.home / "state_5.sqlite"
        with contextlib.closing(sqlite3.connect(str(database))) as connection, connection:
            connection.execute("CREATE TABLE threads (id TEXT, rollout_path TEXT, archived INT)")
            connection.execute("INSERT INTO threads VALUES (?, ?, 1)", (THREAD, str(archive)))
        before = database.read_bytes()
        with patch.object(local, "StdioRpc", side_effect=AssertionError("must not unarchive by resuming")), \
                patch.object(local, "clients", return_value=[]), patch.object(local, "find_binary", return_value=Path("synthetic-codex.exe")):
            report = self.run_main({"action": "repair", "session": THREAD, "apply": True})
        self.assertTrue(report["applied"])
        self.assertTrue(report["archived"])
        self.assertTrue(report["reload_required"])
        self.assertEqual(database.read_bytes(), before)
        self.assertNotEqual(archive.read_bytes(), self.original)

    @unittest.skipUnless(os.name == "nt", "Native Windows backup preflight")
    def test_disk_preflight_keeps_previous_backup_and_does_not_change_history(self):
        previous = self.apply()
        self.source.write_bytes(self.original)
        backup = Path(previous["backup_directory"])
        files = {file.name: file.read_bytes() for file in backup.iterdir()}
        with patch.object(repair.shutil, "disk_usage", return_value=type("Disk", (), {"free": 0})()):
            with self.assertRaisesRegex(RuntimeError, "空间不足"):
                self.apply()
        self.assertEqual(self.source.read_bytes(), self.original)
        self.assertEqual(files, {file.name: file.read_bytes() for file in backup.iterdir()})
        self.assertEqual(backups.inventory(self.home)["totalCount"], 1)

    def test_reference_only_history_is_refused_instead_of_dropping_context(self):
        self.source.write_bytes(encode(history() + [{"type": "response_item", "payload": {"type": "item_reference", "id": "msg_old"}}]))
        with self.assertRaisesRegex(RuntimeError, "item_reference"):
            self.run_main({"action": "repair", "session": THREAD})
        self.assertFalse((self.home / "backups").exists())

    def paginated_history(self):
        parent = self.source
        parent_rows = history()
        parent_rows[0]["payload"].update(history_mode="paginated", session_id=THREAD)
        for i, row in enumerate(parent_rows):
            row["ordinal"] = i
        original = encode(parent_rows)
        parent.write_bytes(original)
        leaf = parent.with_name("rollout-current-" + THREAD + "_" + OTHER + ".jsonl")
        leaf.write_bytes(encode([{"ordinal": len(parent_rows), "type": "session_meta", "payload": {
            "id": THREAD, "session_id": THREAD, "history_mode": "paginated", "history_base": {
                "thread_id": THREAD, "end_ordinal_exclusive": len(parent_rows), "end_byte_offset": len(original)}}},
            {"ordinal": len(parent_rows) + 1, "type": "response_item", "payload": {
                "type": "message", "id": "msg_" + THREAD, "role": "user", "content": [{"type": "input_text", "text": "当前消息"}]}}]))
        with contextlib.closing(sqlite3.connect(str(self.home / "state_5.sqlite"))) as connection, connection:
            connection.execute("CREATE TABLE threads (id TEXT, rollout_path TEXT, archived INT)")
            connection.execute("INSERT INTO threads VALUES (?, ?, 0)", (THREAD, str(leaf)))
        self.source = leaf
        return parent, original, leaf.read_bytes()

    def test_local_inspection_reads_inherited_segments_offline_and_binds_the_entire_chain(self):
        parent, original, leaf = self.paginated_history()
        with patch.object(local.subprocess, "Popen", side_effect=AssertionError("inspection must stay offline")):
            report = self.run_main({"action": "repair", "session": THREAD})
        self.assertEqual(report["history_segments"], 2)
        self.assertEqual(report["counts"]["server_item_ids_cleared"], 4)
        self.assertNotEqual(report["source_sha256"], report["candidate_sha256"])
        self.assertEqual(parent.read_bytes(), original)
        self.assertEqual(self.source.read_bytes(), leaf)
        parent.write_bytes(original.replace(b"old-reasoning", b"new-reasoning"))
        with self.assertRaisesRegex(RuntimeError, "检查后发生变化"):
            self.run_main({"action": "repair", "session": THREAD, "apply": True, "expectedHash": report["source_sha256"]})
        self.assertFalse((self.home / "backups").exists())

    @unittest.skipUnless(os.name == "nt", "Native Windows lineage apply and retention")
    def test_local_lineage_apply_preserves_offsets_and_keeps_one_complete_backup(self):
        parent, original, leaf = self.paginated_history()
        report = self.apply()
        self.assertTrue(report["applied"])
        self.assertFalse(report["partial_apply"])
        self.assertEqual(report["history_segments"], 2)
        self.assertEqual(self.source.read_bytes(), leaf)
        self.assertNotEqual(parent.read_bytes(), original)
        self.assertEqual([len(line) for line in parent.read_bytes().splitlines(keepends=True)],
                         [len(line) for line in original.splitlines(keepends=True)])
        backup = Path(report["backup_directory"])
        self.assertEqual((backup / "original-segment-0000.jsonl").read_bytes(), original)
        self.assertEqual((backup / "original-rollout.jsonl").read_bytes(), leaf)
        self.assertEqual((self.home / "config.toml").read_bytes(), self.config)
        self.assertEqual(backups.inventory(self.home)["totalCount"], 1)
        parent.write_bytes(original)
        repeated = self.apply()
        self.assertFalse(backup.exists())
        self.assertEqual(repeated["backup_retention"]["deletedCount"], 1)
        self.assertEqual(backups.inventory(self.home)["totalCount"], 1)
        preview = backups.clear_all_inventory(self.home)
        self.assertTrue(backups.clear_all(self.home, preview["snapshot"])["complete"])
        self.assertEqual(backups.inventory(self.home)["totalCount"], 0)

    @unittest.skipUnless(os.name == "nt", "Native physical history writer locks")
    def test_local_lineage_physical_writer_lock_blocks_all_writes(self):
        import windows_io
        parent, original, leaf = self.paginated_history()
        directory = self.home / "thread-writer-locks"
        directory.mkdir()
        with windows_io.lock_file(directory / (OTHER + ".lock")):
            with self.assertRaisesRegex(RuntimeError, "其他进程"):
                self.apply()
        self.assertEqual(parent.read_bytes(), original)
        self.assertEqual(self.source.read_bytes(), leaf)
        self.assertEqual(backups.inventory(self.home)["totalCount"], 0)

    @unittest.skipUnless(os.name == "nt", "Native Windows file handles")
    def test_running_clients_block_before_backup_or_model_call(self):
        with patch.object(local, "clients", return_value=[{"pid": 1234, "client": "vscode"}]), \
                patch.object(local, "StdioRpc", side_effect=AssertionError("must not start Codex")):
            with self.assertRaisesRegex(RuntimeError, "仍在运行"):
                self.run_main({"action": "repair", "session": THREAD, "apply": True})
        self.assertFalse((self.home / "backups").exists())
        self.assertEqual(self.source.read_bytes(), self.original)

    @unittest.skipUnless(os.name == "nt", "Native Windows file handles")
    def test_real_local_apply_preserves_uuid_config_tools_and_checkpoint(self):
        report = self.apply()
        self.assertTrue(report["applied"])
        self.assertTrue(report["configuration_unchanged"])
        self.assertTrue(report["reload_required"])
        self.assertEqual((self.home / "config.toml").read_bytes(), self.config)
        after = [json.loads(line) for line in self.source.read_bytes().splitlines()]
        self.assertEqual(after[0], history()[0])
        self.assertEqual(after[1]["payload"]["replacement_history"][0]["encrypted_content"], "keep-real-checkpoint")
        self.assertEqual(after[3]["payload"]["arguments"], history()[4]["payload"]["arguments"])
        self.assertEqual(after[3]["payload"]["call_id"], "call_keep")
        destination = Path(report["backup_directory"])
        self.assertEqual((destination / "original-rollout.jsonl").read_bytes(), self.original)
        self.assertEqual(len(backups.inventory(self.home)["entries"]), 1)
        self.assertFalse(any(self.source.parent.glob("*.repair-*")))

    @unittest.skipUnless(os.name == "nt", "Native Windows file handles")
    def test_writer_lock_conflict_blocks_file_write(self):
        import windows_io
        directory = self.home / "thread-writer-locks"
        directory.mkdir()
        with windows_io.lock_file(directory / (THREAD + ".lock")):
            with self.assertRaisesRegex(RuntimeError, "其他进程"):
                self.apply()
        self.assertEqual(self.source.read_bytes(), self.original)
        self.assertEqual(backups.inventory(self.home)["totalCount"], 0)

    @unittest.skipUnless(os.name == "nt", "Native Windows file handles")
    def test_failed_write_reports_backup_and_leaves_original(self):
        import windows_io
        with patch.object(windows_io, "replace_file", side_effect=OSError("replace denied")):
            with self.assertRaisesRegex(OSError, "replace denied"):
                self.apply()
        self.assertFalse(self.output[-1]["applied"])
        self.assertEqual(self.source.read_bytes(), self.original)
        self.assertEqual((Path(self.output[-1]["backup_directory"]) / "original-rollout.jsonl").read_bytes(), self.original)

    @unittest.skipUnless(os.name == "nt", "Native Windows file handles")
    def test_sqlite_backup_is_closed_and_preserves_live_database(self):
        database = self.home / "state_5.sqlite"
        with contextlib.closing(sqlite3.connect(str(database))) as connection, connection:
            connection.execute("CREATE TABLE threads (id TEXT, rollout_path TEXT, title TEXT, archived INT)")
            connection.execute("INSERT INTO threads VALUES (?, ?, 'original title', 0)", (THREAD, str(self.source)))
        before = database.read_bytes()
        report = self.apply()
        snapshot = Path(report["backup_directory"]) / database.name
        with contextlib.closing(sqlite3.connect(str(snapshot))) as connection:
            self.assertEqual(connection.execute("SELECT id, title FROM threads").fetchone(), (THREAD, "original title"))
        self.assertEqual(database.read_bytes(), before)
        snapshot.rename(snapshot.with_name("snapshot.sqlite"))

    @unittest.skipUnless(os.name == "nt", "Native Windows file handles")
    def test_failed_staging_keeps_previous_backup_and_cleans_partial_directory(self):
        previous = self.apply()
        self.source.write_bytes(self.original)
        write = repair.private_write
        def fail_candidate(path, data):
            write(path, data)
            if path.name == "sanitized-rollout.jsonl":
                raise OSError("synthetic disk full")
        with patch.object(repair, "private_write", side_effect=fail_candidate):
            with self.assertRaisesRegex(OSError, "disk full"):
                self.apply()
        root = backups.backup_root(self.home)
        self.assertEqual([path.name for path in root.iterdir()], [Path(previous["backup_directory"]).name])
        self.assertEqual(self.source.read_bytes(), self.original)

    @unittest.skipUnless(os.name == "nt", "Native Windows file handles")
    def test_clear_partial_failure_reports_removed_bytes_and_remaining_tree(self):
        import windows_io
        root = backups.ensure_root(self.home)
        archive = root / "archive"
        archive.mkdir()
        (archive / "a.txt").write_bytes(b"first")
        (archive / "b.txt").write_bytes(b"second")
        plan = backups.clear_all_inventory(self.home)
        delete = windows_io.Pin.delete
        def fail_second(pin):
            if pin.path.name == "b.txt":
                raise PermissionError("synthetic access denied")
            return delete(pin)
        with patch.object(windows_io.Pin, "delete", fail_second):
            result = backups.clear_all(self.home, plan["snapshot"])
        self.assertFalse(result["complete"])
        self.assertEqual(result["deletedCount"], 0)
        self.assertEqual(result["deletedFiles"], 1)
        self.assertEqual(result["deletedBytes"], 5)
        self.assertEqual(result["remainingCount"], 1)
        self.assertEqual(result["remainingBytes"], 6)
        self.assertIn("access denied", result["errors"][0]["error"])

    @unittest.skipUnless(os.name == "nt", "Native Windows file handles")
    def test_resume_failure_reports_history_already_applied(self):
        with patch.object(local, "clients", return_value=[]), patch.object(local, "find_binary", return_value=Path("synthetic-codex.exe")), \
                patch.object(local, "StdioRpc", side_effect=RuntimeError("synthetic reload failure")):
            with self.assertRaisesRegex(RuntimeError, "reload failure"):
                self.run_main({"action": "repair", "session": THREAD, "apply": True})
        report = self.output[-1]
        self.assertTrue(report["applied"])
        self.assertTrue(report["reload_required"])
        self.assertIn("reload failure", report["error"])
        self.assertEqual(len(backups.inventory(self.home)["entries"]), 1)

    @unittest.skipUnless(os.name == "nt", "Native Windows file handles")
    def test_rotation_clear_all_and_next_repair_create_fresh_backup(self):
        first = self.apply()
        self.source.write_bytes(self.original)
        second = self.apply()
        self.assertNotEqual(first["backup_directory"], second["backup_directory"])
        self.assertFalse(Path(first["backup_directory"]).exists())
        self.assertEqual(second["backup_retention"]["deletedCount"], 1)
        root = backups.backup_root(self.home)
        archive = root / "manual-archive/nested"
        archive.mkdir(parents=True)
        (archive / "copy.txt").write_bytes(b"archive")
        plan = backups.clear_all_inventory(self.home)
        result = backups.clear_all(self.home, plan["snapshot"])
        self.assertTrue(result["complete"])
        self.assertEqual(list(root.iterdir()), [])
        self.assertEqual((self.home / "config.toml").read_bytes(), self.config)
        self.source.write_bytes(self.original)
        third = self.apply()
        self.assertNotEqual(second["backup_directory"], third["backup_directory"])
        self.assertEqual(len(backups.inventory(self.home)["entries"]), 1)

    @unittest.skipUnless(os.name == "nt", "Native Windows file handles")
    def test_full_tree_content_changes_invalidate_preview_even_if_mtime_restored(self):
        root = backups.ensure_root(self.home)
        file = root / "archive.txt"
        file.write_bytes(b"before")
        before = file.stat()
        plan = backups.clear_all_inventory(self.home)
        file.write_bytes(b"change")
        os.utime(str(file), ns=(before.st_atime_ns, before.st_mtime_ns))
        with self.assertRaises(backups.CleanupError):
            backups.clear_all(self.home, plan["snapshot"])
        self.assertEqual(file.read_bytes(), b"change")

    @unittest.skipUnless(os.name == "nt", "Native Windows directory junctions")
    def test_clear_removes_junction_without_traversal_and_rejects_linked_root(self):
        root = backups.ensure_root(self.home)
        outside = self.home / "outside"
        outside.mkdir()
        sentinel = outside / "keep.txt"
        sentinel.write_bytes(b"keep")
        junction = root / "linked-archive"
        subprocess.run(["cmd.exe", "/d", "/c", "mklink", "/J", str(junction), str(outside)], check=True, stdout=subprocess.PIPE)
        plan = backups.clear_all_inventory(self.home)
        self.assertEqual(plan["linkCount"], 1)
        self.assertEqual(plan["totalBytes"], 0)
        self.assertTrue(backups.clear_all(self.home, plan["snapshot"])["complete"])
        self.assertEqual(sentinel.read_bytes(), b"keep")
        root.rmdir()
        subprocess.run(["cmd.exe", "/d", "/c", "mklink", "/J", str(root), str(outside)], check=True, stdout=subprocess.PIPE)
        try:
            with self.assertRaises(backups.CleanupError):
                backups.clear_all_inventory(self.home)
        finally:
            root.rmdir()
        self.assertEqual(sentinel.read_bytes(), b"keep")

    @unittest.skipUnless(os.name == "nt", "Native Windows file handles")
    def test_backup_lock_remains_held_during_original_uuid_reload(self):
        class Rpc:
            def __init__(rpc, *args, **kwargs):
                pass
            def __enter__(rpc):
                return rpc
            def __exit__(rpc, *args):
                pass
            def call(rpc, method, params):
                self.assertEqual(method, "thread/resume")
                self.assertEqual(params["threadId"], THREAD)
                with self.assertRaises(RuntimeError):
                    with backups.cleanup_lock(backups.backup_root(self.home)):
                        pass
                return {"thread": {"id": THREAD, "status": {"type": "idle"}}}
        with patch.object(local, "clients", return_value=[]), patch.object(local, "find_binary", return_value=Path("synthetic-codex.exe")), \
                patch.object(local, "StdioRpc", Rpc):
            report = self.run_main({"action": "repair", "session": THREAD, "apply": True})
        self.assertEqual(report["resumed_thread_id"], THREAD)
        self.assertFalse(report["reload_required"])

    @unittest.skipUnless(os.name == "nt", "Native Windows file handles")
    def test_optional_verification_uses_latest_ended_turn_and_preserves_applied_on_failure(self):
        calls = []
        class Rpc:
            def __init__(rpc, *args, **kwargs):
                rpc.process = type("OwnedProcess", (), {"pid": 123456})()
            def __enter__(rpc):
                return rpc
            def __exit__(rpc, *args):
                pass
            def call(rpc, method, params):
                calls.append((method, params))
                if method == "thread/resume":
                    return {"thread": {"id": THREAD, "status": {"type": "idle"}}}
                if method == "thread/loaded/list":
                    return {"data": [THREAD]}
                if method == "thread/read":
                    return {"thread": {"id": THREAD, "status": {"type": "idle"}}}
                if method == "thread/backgroundTerminals/list":
                    return {"data": []}
                if method == "thread/turns/list":
                    return {"data": [{"id": "current-ended-turn", "status": "completed"}]}
                if method == "thread/sample":
                    with self.assertRaises(RuntimeError):
                        with backups.cleanup_lock(backups.backup_root(self.home)):
                            pass
                    raise RuntimeError("synthetic upstream unavailable")
                raise AssertionError(method)
        with patch.object(local, "clients", return_value=[]), patch.object(local, "find_binary", return_value=Path("synthetic-codex.exe")), \
                patch.object(local, "StdioRpc", Rpc):
            with self.assertRaisesRegex(RuntimeError, "upstream unavailable"):
                self.run_main({"action": "repair", "session": THREAD, "apply": True, "verify": True})
        samples = [params for method, params in calls if method == "thread/sample"]
        self.assertEqual(len(samples), 1)
        self.assertEqual(samples[0]["expectedTurnId"], "current-ended-turn")
        self.assertTrue(self.output[-1]["applied"])
        self.assertEqual(self.output[-1]["verification"], "failed")
        self.assertEqual(len(backups.inventory(self.home)["entries"]), 1)

    @unittest.skipUnless(os.name == "nt", "Native Windows file handles")
    def test_noop_does_not_start_codex_or_verify_and_prunes_only_older_snapshots(self):
        import shutil
        first = self.apply()
        previous = Path(first["backup_directory"])
        older = previous.with_name("20250101T000000.000000Z-" + THREAD)
        shutil.copytree(str(previous), str(older))
        with patch.object(local, "StdioRpc", side_effect=AssertionError("no-op must not start Codex")):
            report = self.apply(verify=True)
        self.assertFalse(report["applied"])
        self.assertEqual(report["backup_retention"]["deletedCount"], 1)
        self.assertFalse(older.exists())
        self.assertTrue(previous.exists())


if __name__ == "__main__":
    unittest.main()
