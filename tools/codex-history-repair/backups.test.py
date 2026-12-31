"""Isolated filesystem tests. Real backup deletion is exercised only on Linux."""

import io
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

import backups


THREAD_A = "11111111-2222-4333-8444-555555555555"
THREAD_B = "66666666-7777-4888-8999-aaaaaaaaaaaa"


class BackupTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="codex-backup-test-")
        self.addCleanup(self.temporary.cleanup)
        self.home = Path(self.temporary.name).resolve() / ".codex"
        self.root = self.home / "backups/history-repair"
        self.root.mkdir(parents=True)
        self.now = time.time()

    def create_backup(self, number, thread=THREAD_A, verified=False, finished=True):
        path = self.root / ("202601%02dT010000.000000Z-" % number + thread)
        path.mkdir()
        report = {"thread_id": thread, "name": "测试会话", "applied": finished}
        if finished:
            report["resumed_thread_id"] = thread
        if verified:
            report["validation"] = {"text": "OK"}
        for name, value in {
            "original-rollout.jsonl": b"original conversation\n",
            "sanitized-rollout.jsonl": b"candidate conversation\n",
            "session_index.jsonl": b"original index\n",
            "state_5.sqlite": b"database snapshot" * number,
            "report.json": json.dumps(report, ensure_ascii=False).encode(),
        }.items():
            (path / name).write_bytes(value)
            os.utime(path / name, (1700000000, 1700000000))
        os.utime(path, (1700000000, 1700000000))
        return path

    def plan(self, keep=1):
        return backups.inventory(self.home, keep)

    def prune_plan(self, plan):
        return backups.prune(self.home, plan["keepPerSession"], plan["snapshot"], plan["candidates"])

    def test_invalid_retention_cannot_keep_zero_or_accept_booleans(self):
        for value in [0, -1, 2, 3, 50, 51, 1.5, True, "1", None]:
            with self.assertRaises(backups.CleanupError):
                backups.keep_count(value)
        self.assertEqual(backups.keep_count(1), 1)

    def test_missing_root_is_read_only_and_empty(self):
        missing = self.home / "unused-home"
        result = backups.inventory(missing)
        self.assertEqual(result["totalCount"], 0)
        self.assertFalse(missing.exists())

    def test_retention_is_strictly_one_per_thread_without_verified_exception(self):
        a = [self.create_backup(n, verified=n == 1) for n in range(1, 7)]
        b = [self.create_backup(n, thread=THREAD_B) for n in range(1, 5)]
        plan = self.plan()
        self.assertEqual({item["name"] for item in plan["candidates"]}, {path.name for path in a[:-1] + b[:-1]})
        self.assertEqual(plan["deleteCount"], 8)
        self.assertEqual(next(item["reason"] for item in plan["entries"] if item["name"] == a[0].name), "older")
        self.assertFalse((self.root.parent / ".history-repair-cleanup.lock").exists())
        self.assertTrue(all(path.is_dir() for path in a + b))
        public = backups.public_plan(plan)
        self.assertFalse(any(key.startswith("_") for entry in public["entries"] for key in entry))

    def test_failed_or_unfinished_repair_does_not_create_retention_exception(self):
        first = self.create_backup(1)
        self.create_backup(2, finished=False)
        self.create_backup(3, finished=False)
        plan = self.plan(1)
        self.assertEqual(plan["deleteCount"], 2)
        self.assertEqual(next(item["reason"] for item in plan["entries"] if item["name"] == first.name), "older")

    def test_recent_report_update_does_not_create_retention_exception(self):
        first = self.create_backup(1)
        self.create_backup(2)
        self.assertEqual(self.plan(1)["deleteCount"], 1)
        os.utime(first / "report.json", (self.now - 30, self.now - 30))
        self.assertEqual(self.plan(1)["deleteCount"], 1)
        self.assertEqual(next(item["reason"] for item in self.plan(1)["entries"] if item["name"] == first.name), "older")

    def test_unknown_files_are_excluded_but_old_incomplete_backups_are_deletable(self):
        first = self.create_backup(1)
        second = self.create_backup(2)
        self.create_backup(3)
        (first / "user-note.txt").write_text("user work", encoding="utf-8")
        (second / "original-rollout.jsonl").unlink()
        (self.root / "manual-copy").mkdir()
        plan = self.plan(1)
        self.assertEqual(plan["deleteCount"], 1)
        reasons = {item["name"]: item["reason"] for item in plan["entries"]}
        self.assertEqual(reasons[first.name], "unexpected-files")
        self.assertEqual(reasons[second.name], "older")
        self.assertEqual(reasons["manual-copy"], "unrecognized")

    def test_report_identity_must_match_directory(self):
        first = self.create_backup(1)
        self.create_backup(2)
        (first / "report.json").write_text(json.dumps({"thread_id": THREAD_B}), encoding="utf-8")
        plan = self.plan(1)
        self.assertEqual(plan["deleteCount"], 0)
        self.assertEqual(next(item["reason"] for item in plan["entries"] if item["name"] == first.name), "invalid-report")

    @unittest.skipUnless(os.name == "posix", "Linux filesystem cleanup")
    def test_cleanup_only_removes_previewed_snapshots_and_reports_space(self):
        paths = [self.create_backup(n, verified=n == 1) for n in range(1, 7)]
        session = self.home / "sessions/real-conversation.jsonl"
        session.parent.mkdir()
        session.write_bytes(b"real history stays")
        config = self.home / "config.toml"
        config.write_bytes(b"original relay")
        plan = self.plan()
        result = self.prune_plan(plan)
        self.assertEqual(result["deletedCount"], 5)
        self.assertEqual(result["deletedBytes"], plan["deleteBytes"])
        self.assertEqual(result["remainingCount"], 1)
        self.assertEqual(result["errors"], [])
        self.assertTrue(paths[-1].is_dir())
        self.assertFalse(any(path.exists() for path in paths[:-1]))
        self.assertEqual(session.read_bytes(), b"real history stays")
        self.assertEqual(config.read_bytes(), b"original relay")
        self.assertEqual(self.plan()["deleteCount"], 0)

    @unittest.skipUnless(os.name == "posix", "Linux filesystem cleanup")
    def test_new_snapshot_invalidates_preview_before_any_delete(self):
        first = self.create_backup(1)
        self.create_backup(2)
        plan = self.plan(1)
        self.create_backup(3)
        with self.assertRaisesRegex(backups.CleanupError, "预览后发生变化"):
            self.prune_plan(plan)
        self.assertTrue(first.is_dir())

    @unittest.skipUnless(os.name == "posix", "Linux filesystem cleanup")
    def test_changed_backup_invalidates_preview_before_any_delete(self):
        first = self.create_backup(1)
        self.create_backup(2)
        plan = self.plan(1)
        (first / "original-rollout.jsonl").write_bytes(b"updated")
        with self.assertRaises(backups.CleanupError):
            self.prune_plan(plan)
        self.assertTrue((first / "report.json").exists())

    @unittest.skipUnless(os.name == "posix", "Linux filesystem cleanup")
    def test_traversal_or_replacing_candidates_is_refused(self):
        self.create_backup(1)
        self.create_backup(2)
        plan = self.plan(1)
        for candidates in [[{"name": "../sessions", "fingerprint": "x"}], []]:
            with self.assertRaises(backups.CleanupError):
                backups.prune(self.home, 1, plan["snapshot"], candidates)

    @unittest.skipUnless(os.name == "posix", "Linux symlink protection")
    def test_directory_and_file_symlinks_are_never_followed(self):
        outside = Path(self.temporary.name) / "outside"
        outside.mkdir()
        marker = outside / "keep.txt"
        marker.write_text("keep", encoding="utf-8")
        (self.root / ("20260101T010000.000000Z-" + THREAD_A)).symlink_to(outside, target_is_directory=True)
        second = self.create_backup(2)
        (second / "report.json").unlink()
        (second / "report.json").symlink_to(marker)
        self.create_backup(3)
        self.assertEqual(self.plan(1)["deleteCount"], 0)
        self.assertEqual(marker.read_text(), "keep")
        with backups.cleanup_lock(self.root):
            with self.assertRaises(backups.CleanupError):
                backups.enforce_single_locked(self.home, THREAD_A)
        alternate = Path(self.temporary.name) / "alternate"
        alternate.mkdir()
        (alternate / "backups").symlink_to(outside, target_is_directory=True)
        with self.assertRaises(backups.CleanupError):
            backups.inventory(alternate)

    @unittest.skipUnless(os.name == "posix", "Linux race protection")
    def test_last_moment_file_change_stops_before_unlink(self):
        first = self.create_backup(1)
        self.create_backup(2)
        plan = self.plan(1)
        original_remove = backups.remove_backup

        def changed(root_descriptor, entry):
            (first / "new-user-file.txt").write_text("keep", encoding="utf-8")
            return original_remove(root_descriptor, entry)

        with patch.object(backups, "remove_backup", side_effect=changed):
            result = self.prune_plan(plan)
        self.assertEqual(result["deletedCount"], 0)
        self.assertTrue(result["errors"])
        self.assertTrue((first / "original-rollout.jsonl").exists())

    @unittest.skipUnless(os.name == "posix", "Linux cleanup lock")
    def test_partial_file_failure_reports_bytes_already_removed(self):
        first = self.create_backup(1)
        self.create_backup(2)
        plan = self.plan(1)
        size = (first / "original-rollout.jsonl").stat().st_size
        unlink = os.unlink
        deleted = []

        def fail_second(name, *args, **kwargs):
            if deleted:
                raise PermissionError("simulated file permission failure")
            deleted.append(name)
            return unlink(name, *args, **kwargs)

        with patch.object(backups.os, "unlink", side_effect=fail_second):
            result = self.prune_plan(plan)
        self.assertEqual(result["deletedCount"], 0)
        self.assertEqual(result["deletedBytes"], size)
        self.assertTrue(result["errors"])
        self.assertTrue((first / "report.json").exists())

    @unittest.skipUnless(os.name == "posix", "Linux cleanup lock")
    def test_parallel_cleanup_is_refused(self):
        self.create_backup(1)
        self.create_backup(2)
        plan = self.plan(1)
        with backups.cleanup_lock(self.root):
            with self.assertRaisesRegex(backups.CleanupError, "另一项"):
                self.prune_plan(plan)

    @unittest.skipUnless(os.name == "posix", "Linux automatic cleanup")
    def test_automatic_cleanup_uses_same_single_backup_rule(self):
        paths = [self.create_backup(n, verified=n == 1) for n in range(1, 6)]
        result = backups.prune(self.home, 1, automatic=True)
        self.assertEqual(set(result["deleted"]), {path.name for path in paths[:-1]})
        self.assertTrue(paths[-1].is_dir())

    @unittest.skipUnless(os.name == "posix", "Linux interrupted backup recovery")
    def test_interrupted_staging_is_removed_and_complete_backup_stays(self):
        complete = self.create_backup(1)
        pending = self.root / (".pending-20260102T010000.000000Z-" + THREAD_A)
        pending.mkdir()
        (pending / "original-rollout.jsonl").write_bytes(b"partial")
        (pending / "report.json").write_bytes(b'{"thread_id":')
        with backups.cleanup_lock(self.root):
            result = backups.enforce_single_locked(self.home, THREAD_A)
        self.assertEqual(result["deletedCount"], 1)
        self.assertFalse(pending.exists())
        self.assertTrue(complete.exists())

    @unittest.skipUnless(os.name == "posix", "Linux backup rotation boundaries")
    def test_targeted_rotation_leaves_other_sessions_and_stops_for_unknown_content(self):
        a = [self.create_backup(n) for n in range(1, 3)]
        b = [self.create_backup(n, thread=THREAD_B) for n in range(1, 3)]
        with backups.cleanup_lock(self.root):
            backups.enforce_single_locked(self.home, THREAD_A)
        self.assertFalse(a[0].exists())
        self.assertTrue(a[1].exists())
        self.assertTrue(all(path.exists() for path in b))
        (a[1] / "user-note.txt").write_text("keep", encoding="utf-8")
        with backups.cleanup_lock(self.root):
            with self.assertRaisesRegex(backups.CleanupError, "无法安全识别"):
                backups.enforce_single_locked(self.home, THREAD_A)
        self.assertTrue((a[1] / "user-note.txt").is_file())

    @unittest.skipUnless(os.name == "posix", "Linux unreadable backup handling")
    def test_unreadable_target_backup_blocks_creation_instead_of_being_ignored(self):
        self.create_backup(1)
        with patch.object(backups, "inspect_entry", side_effect=PermissionError("unreadable")):
            with backups.cleanup_lock(self.root):
                with self.assertRaisesRegex(backups.CleanupError, "无法安全识别"):
                    backups.enforce_single_locked(self.home, THREAD_A)


    @unittest.skipUnless(os.name == "posix" and sys.platform != "linux", "Non-Linux POSIX backup interface")
    def test_clear_all_is_unavailable_but_normal_preview_still_works(self):
        entry = self.create_backup(1)
        output = io.StringIO()
        with patch("sys.argv", ["backups.py", "--codex-home", str(self.home)]), \
                patch("sys.stdin", io.StringIO('{"action":"preview"}')), patch("sys.stdout", output):
            backups.main()
        preview = json.loads(output.getvalue())
        self.assertTrue(preview["ok"])
        self.assertEqual(preview["data"]["totalCount"], 1)
        self.assertFalse(preview["data"]["clearAll"]["ready"])
        with self.assertRaises(backups.CleanupError) as error:
            backups.clear_all(self.home, preview["data"]["snapshot"])
        self.assertEqual(error.exception.code, "unsupported")
        self.assertTrue((entry / "original-rollout.jsonl").is_file())


@unittest.skipUnless(sys.platform == "linux", "Clear-all requires Linux O_PATH and /proc/self/fdinfo")
class ClearAllTests(unittest.TestCase):
    setUp = BackupTests.setUp
    create_backup = BackupTests.create_backup

    def plan(self):
        return backups.clear_all_inventory(self.home)

    def clear(self, plan):
        return backups.clear_all(self.home, plan["snapshot"])

    def archive(self, name="old-compat"):
        path = self.root / name / "nested"
        path.mkdir(parents=True)
        (path / "a.txt").write_bytes(b"alpha")
        (path / "b.txt").write_bytes(b"bravo!")
        return path

    def test_clears_latest_and_all_archive_formats_but_preserves_live_data(self):
        self.create_backup(1)
        self.create_backup(2, thread=THREAD_B, finished=False)
        for name in ["old-compat", "old-compact", "old-adapter-config", "old-remove-adapter", ".pending-manual"]:
            self.archive(name)
        (self.root / "config-copy.toml").write_bytes(b"old config")
        markers = {}
        for name in ["sessions/real.jsonl", "session_index.jsonl", "config.toml", "backups/native/config.toml"]:
            path = self.home / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(("live " + name).encode())
            markers[path] = path.read_bytes()
        plan = self.plan()
        self.assertEqual(plan["totalCount"], 8)
        self.assertEqual(plan["fileCount"], 21)
        self.assertFalse((self.root.parent / ".history-repair-cleanup.lock").exists())
        result = self.clear(plan)
        self.assertTrue(result["complete"])
        self.assertEqual(result["deletedCount"], 8)
        self.assertEqual(result["deletedBytes"], plan["totalBytes"])
        self.assertEqual(result["deletedFiles"], 21)
        self.assertEqual(result["remainingCount"], 0)
        self.assertEqual(list(self.root.iterdir()), [])
        self.assertEqual({path: path.read_bytes() for path in markers}, markers)
        self.assertEqual(backups.inventory(self.home)["totalCount"], 0)
        fresh = self.create_backup(3)
        with backups.cleanup_lock(self.root):
            backups.enforce_single_locked(self.home, THREAD_A, preserve=fresh.name)
        self.assertTrue(fresh.exists())
        self.assertEqual(backups.inventory(self.home)["totalCount"], 1)

    def test_empty_and_missing_roots_are_read_only_noops(self):
        for home in [self.home, self.home / "unused-home"]:
            with self.subTest(home=home):
                plan = backups.clear_all_inventory(home)
                result = backups.clear_all(home, plan["snapshot"])
                self.assertTrue(result["complete"])
                self.assertEqual(result["deletedCount"], 0)
                self.assertEqual(result["remainingBytes"], 0)
        self.assertFalse((self.home / "unused-home").exists())

    def test_root_disappearance_or_new_root_invalidates_preview(self):
        plan = self.plan()
        self.root.rmdir()
        with self.assertRaises(backups.CleanupError):
            self.clear(plan)
        missing = self.plan()
        self.root.mkdir()
        with self.assertRaises(backups.CleanupError):
            self.clear(missing)

    def test_invalid_or_retention_snapshots_never_delete(self):
        self.archive()
        for snapshot in [None, True, "", "../sessions", backups.inventory(self.home)["snapshot"]]:
            with self.subTest(snapshot=snapshot), self.assertRaises(backups.CleanupError):
                backups.clear_all(self.home, snapshot)
        self.assertTrue((self.root / "old-compat/nested/a.txt").exists())

    def test_nested_file_edits_invalidate_even_when_size_and_mtime_are_restored(self):
        nested = self.archive()
        path = nested / "a.txt"
        info = path.stat()
        metadata = backups.metadata

        def coarse_timestamps(details):
            return metadata(details)[:5] + [0]

        with patch.object(backups, "metadata", side_effect=coarse_timestamps):
            plan = self.plan()
            path.write_bytes(b"other")
            os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns))
            with self.assertRaises(backups.CleanupError):
                self.clear(plan)
        self.assertEqual(path.read_bytes(), b"other")
        self.assertTrue((nested / "b.txt").exists())

    def test_nested_additions_and_removals_invalidate_before_any_delete(self):
        nested = self.archive()
        for change in [lambda: (nested / "new.txt").write_bytes(b"new"), lambda: (nested / "b.txt").unlink()]:
            plan = self.plan()
            change()
            with self.assertRaises(backups.CleanupError):
                self.clear(plan)
            self.assertTrue((nested / "a.txt").exists())

    def test_file_directory_and_broken_symlinks_only_remove_the_links(self):
        outside = self.home / "sessions"
        outside.mkdir()
        marker = outside / "real.jsonl"
        marker.write_bytes(b"live conversation")
        nested = self.archive()
        (self.root / "live-directory-link").symlink_to(outside, target_is_directory=True)
        (nested / "live-file-link").symlink_to(marker)
        (nested / "broken-link").symlink_to(outside / "absent")
        plan = self.plan()
        self.assertEqual(plan["linkCount"], 3)
        self.assertEqual(plan["totalBytes"], 11)
        result = self.clear(plan)
        self.assertTrue(result["complete"])
        self.assertEqual(result["deletedLinks"], 3)
        self.assertEqual(marker.read_bytes(), b"live conversation")
        self.assertEqual(list(self.root.iterdir()), [])

    def test_root_and_backup_parent_symlinks_are_refused(self):
        for path in [self.root, self.root.parent]:
            with self.subTest(path=path):
                original = path.with_name(path.name + "-moved")
                path.rename(original)
                path.symlink_to(original, target_is_directory=True)
                try:
                    with self.assertRaises(backups.CleanupError):
                        self.plan()
                    with self.assertRaises(backups.CleanupError):
                        backups.clear_all(self.home, "x" * 64)
                finally:
                    path.unlink()
                    original.rename(path)

    def test_special_files_block_the_entire_clear_before_deletion(self):
        marker = self.root / "a-keep.txt"
        marker.write_bytes(b"keep")
        os.mkfifo(self.root / "z-fifo")
        with self.assertRaisesRegex(backups.CleanupError, "特殊文件"):
            self.plan()
        with self.assertRaises(backups.CleanupError):
            backups.clear_all(self.home, "x" * 64)
        self.assertEqual(marker.read_bytes(), b"keep")

    def test_excessive_nesting_is_refused(self):
        nested = self.root
        for _ in range(66):
            nested /= "child"
            nested.mkdir()
        with self.assertRaisesRegex(backups.CleanupError, "层级过深"):
            self.plan()

    def test_directory_and_regular_file_mount_boundaries_are_refused(self):
        nested = self.archive()
        actual_mount_id = backups.mount_id
        for kind in [stat.S_ISDIR, stat.S_ISREG]:
            with self.subTest(kind=kind):
                def mounted(descriptor):
                    info = os.fstat(descriptor)
                    is_root = (info.st_dev, info.st_ino) == (self.root.stat().st_dev, self.root.stat().st_ino)
                    return actual_mount_id(descriptor) + (1 if not is_root and kind(info.st_mode) else 0)

                with patch.object(backups, "mount_id", side_effect=mounted):
                    with self.assertRaisesRegex(backups.CleanupError, "挂载点"):
                        self.plan()
        self.assertTrue((nested / "a.txt").exists())

    def test_unavailable_mount_information_blocks_preview(self):
        self.archive()
        with patch.object(backups, "mount_id", side_effect=OSError("no mount information")):
            with self.assertRaisesRegex(OSError, "mount information"):
                self.plan()

    def test_root_replacement_after_scan_stops_before_deleting_detached_content(self):
        nested = self.archive()
        plan = self.plan()
        remove = backups.remove_tree_entry
        moved = self.root.with_name("detached")

        def replace(parent, node, result, check_scope):
            self.root.rename(moved)
            self.root.mkdir()
            return remove(parent, node, result, check_scope)

        with patch.object(backups, "remove_tree_entry", side_effect=replace):
            result = self.clear(plan)
        self.assertFalse(result["complete"])
        self.assertEqual(result["deletedBytes"], 0)
        self.assertTrue((moved / nested.relative_to(self.root) / "a.txt").exists())

    def test_nested_directory_replacement_stops_before_deleting_detached_content(self):
        nested = self.archive()
        plan = self.plan()
        remove = backups.remove_tree_entry
        moved = self.home / "detached-directory"

        def replace(parent, node, result, check_scope):
            if node["name"] == "a.txt":
                nested.rename(moved)
                nested.mkdir()
            return remove(parent, node, result, check_scope)

        with patch.object(backups, "remove_tree_entry", side_effect=replace):
            result = self.clear(plan)
        self.assertFalse(result["complete"])
        self.assertEqual(result["deletedBytes"], 0)
        self.assertEqual((moved / "a.txt").read_bytes(), b"alpha")
        self.assertEqual((moved / "b.txt").read_bytes(), b"bravo!")

    def test_last_moment_file_change_is_preserved(self):
        nested = self.archive()
        plan = self.plan()
        remove = backups.remove_tree_entry

        def change(parent, node, result, check_scope):
            if node["name"] == "a.txt":
                (nested / "a.txt").write_bytes(b"changed")
            return remove(parent, node, result, check_scope)

        with patch.object(backups, "remove_tree_entry", side_effect=change):
            result = self.clear(plan)
        self.assertFalse(result["complete"])
        self.assertEqual(result["deletedBytes"], 0)
        self.assertEqual((nested / "a.txt").read_bytes(), b"changed")

    def test_partial_failure_reports_bytes_and_remaining_items_without_claiming_success(self):
        nested = self.archive("a-archive")
        (self.root / "z-untouched.txt").write_bytes(b"untouched")
        plan = self.plan()
        unlink = os.unlink

        def deny_second(name, *args, **kwargs):
            if name == "b.txt":
                raise PermissionError("simulated denial")
            return unlink(name, *args, **kwargs)

        with patch.object(backups.os, "unlink", side_effect=deny_second):
            result = self.clear(plan)
        self.assertFalse(result["complete"])
        self.assertEqual(result["deletedCount"], 0)
        self.assertEqual(result["deletedFiles"], 1)
        self.assertEqual(result["deletedBytes"], 5)
        self.assertEqual(result["remainingCount"], 2)
        self.assertEqual(result["remainingBytes"], 15)
        self.assertIn("simulated denial", result["errors"][0]["error"])
        self.assertTrue((nested / "b.txt").exists())

    def test_complete_top_level_deletions_are_counted_before_a_later_failure(self):
        (self.root / "a-first.txt").write_bytes(b"first")
        nested = self.archive("z-archive")
        plan = self.plan()
        unlink = os.unlink

        def deny(name, *args, **kwargs):
            if name == "b.txt":
                raise PermissionError("simulated denial")
            return unlink(name, *args, **kwargs)

        with patch.object(backups.os, "unlink", side_effect=deny):
            result = self.clear(plan)
        self.assertEqual(result["deleted"], ["a-first.txt"])
        self.assertEqual(result["deletedCount"], 1)
        self.assertEqual(result["deletedFiles"], 2)
        self.assertEqual(result["deletedBytes"], 10)
        self.assertEqual(result["remainingCount"], 1)
        self.assertTrue((nested / "b.txt").exists())

    def test_root_sync_failure_preserves_honest_deleted_totals(self):
        (self.root / "file.txt").write_bytes(b"data")
        plan = self.plan()
        with patch.object(backups.os, "fsync", side_effect=OSError("simulated sync failure")):
            result = self.clear(plan)
        self.assertFalse(result["complete"])
        self.assertEqual(result["deletedCount"], 1)
        self.assertEqual(result["deletedBytes"], 4)
        self.assertEqual(result["remainingCount"], 0)
        self.assertIn("sync failure", result["errors"][0]["error"])

    def test_failed_remaining_inventory_reports_unknown_instead_of_zero(self):
        (self.root / "file.txt").write_bytes(b"data")
        plan = self.plan()
        inventory = backups.clear_all_inventory
        calls = 0

        def fail_remaining(home):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise PermissionError("remaining unreadable")
            return inventory(home)

        with patch.object(backups, "clear_all_inventory", side_effect=fail_remaining):
            result = self.clear(plan)
        self.assertFalse(result["complete"])
        self.assertEqual(result["deletedCount"], 1)
        self.assertIsNone(result["remainingCount"])
        self.assertIsNone(result["remainingBytes"])

    def test_clear_uses_the_same_lock_as_repair_and_old_backup_cleanup(self):
        self.archive()
        plan = self.plan()
        with backups.cleanup_lock(self.root):
            with self.assertRaisesRegex(backups.CleanupError, "另一项"):
                self.clear(plan)
        self.assertEqual(self.plan()["totalBytes"], plan["totalBytes"])

    def test_cli_preview_omits_internal_tree_and_clear_ignores_requested_paths(self):
        self.archive()
        outside = self.home / "config.toml"
        outside.write_bytes(b"current config")

        def invoke(request):
            output = io.StringIO()
            with patch("sys.argv", ["backups.py", "--codex-home", str(self.home)]), patch("sys.stdin", io.StringIO(json.dumps(request))), patch("sys.stdout", output):
                backups.main()
            return json.loads(output.getvalue())

        preview = invoke({"action": "preview"})
        self.assertTrue(preview["ok"])
        all_backups = preview["data"]["clearAll"]
        self.assertFalse(any(key.startswith("_") for key in all_backups))
        self.assertNotIn("metadata", json.dumps(all_backups))
        result = invoke({"action": "clear", "snapshot": all_backups["snapshot"], "root": str(self.home), "paths": [str(outside)], "candidates": ["../config.toml"]})
        self.assertTrue(result["ok"])
        self.assertTrue(result["data"]["complete"])
        self.assertEqual(outside.read_bytes(), b"current config")

    def test_cli_special_file_disables_only_clear_all_preview(self):
        self.create_backup(1)
        os.mkfifo(self.root / "special")
        output = io.StringIO()
        with patch("sys.argv", ["backups.py", "--codex-home", str(self.home)]), patch("sys.stdin", io.StringIO('{"action":"preview"}')), patch("sys.stdout", output):
            backups.main()
        result = json.loads(output.getvalue())
        self.assertTrue(result["ok"])
        self.assertEqual(result["data"]["totalCount"], 2)
        self.assertFalse(result["data"]["clearAll"]["ready"])
        self.assertIn("特殊文件", result["data"]["clearAll"]["error"])


if __name__ == "__main__":
    unittest.main()
