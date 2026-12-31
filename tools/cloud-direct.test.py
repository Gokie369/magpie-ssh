"""Isolated probe, crash recovery and write isolation tests."""
import importlib.util
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location('cloud_direct', Path(__file__).with_name('cloud-direct.py'))
CLOUD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CLOUD)


class CloudDirectProbeTests(unittest.TestCase):
    def test_probe_reads_catalog_with_bearer_and_does_not_load_agent_writer(self):
        base = 'https://magpie.example/v1'
        key = 'probe-only-test-key'
        catalog = {'models': ['codex/model-a', 'claude/model-b'], 'catalogHash': 'a' * 64}
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(CLOUD, 'catalog_from_cloud', return_value=catalog) as read_catalog, \
                patch.object(CLOUD, 'load_native', side_effect=AssertionError('probe must not load Agent writers')):
            result = CLOUD.run({'operation': 'probe', 'home': directory, 'baseUrl': base,
                                'apiKey': key, 'auth': 'apiKey'})
            read_catalog.assert_called_once_with(base, key, 'bearer')
            self.assertEqual(result, {'operation': 'probe', 'success': True,
                                      'modelCount': 2, 'catalogHash': 'a' * 64})
            self.assertEqual(list(Path(directory).iterdir()), [])
            self.assertNotIn(key, str(result))

    def test_both_legacy_auth_values_migrate_to_the_single_bearer_header(self):
        key = 'one-gateway-key'
        for legacy in ('bearer', 'apiKey'):
            headers = CLOUD.auth_headers(key, legacy)
            self.assertEqual(headers['Authorization'], 'Bearer ' + key)
            self.assertNotIn('x-api-key', headers)

    def test_probe_rejects_invalid_key_before_catalog_access(self):
        with patch.object(CLOUD, 'catalog_from_cloud') as read_catalog:
            with self.assertRaisesRegex(ValueError, 'gateway key'):
                CLOUD.run({'operation': 'probe', 'baseUrl': 'https://magpie.example/v1', 'apiKey': 'bad key'})
            read_catalog.assert_not_called()


TX = CLOUD.load_transactions()


class CloudTransactionRecoveryTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        env = patch.dict(os.environ, {"CODEX_HOME": ""})
        env.start()
        self.addCleanup(env.stop)
        self.home = Path(directory.name).resolve()
        self.native = CLOUD.load_native()
        self.file = self.home / ".codex/config.toml"
        self.catalog = self.home / ".codex/magpie-cloud-models.json"
        self.claude = self.home / ".claude/settings.json"
        self.pending = self.home / ".magpie-tunet/cloud-direct.pending.json"
        self.native.atomic_write(self.file, b"original")

    def allowed(self, tool):
        return CLOUD.agent_files(self.native, str(self.home), tool)

    def interrupt(self, changes):
        with TX.lock(self.home) as path:
            tx = TX.Transaction(self.native, path, "codex", self.allowed("codex"))
            with self.native.configuration_transaction(tx):
                for file, content in changes:
                    self.native.atomic_write(file, content)
        self.assertTrue(self.pending.is_file())

    def recover(self):
        with TX.lock(self.home) as path:
            return TX.recover(self.native, path, self.allowed)

    def run_batch(self, apply):
        with patch.object(CLOUD, "apply_one", side_effect=apply):
            return CLOUD.run_agents(self.native, str(self.home), ["codex", "claude"], "apply", {}, {})["results"]

    def test_killed_writer_releases_lock_and_next_restore_recovers_before_dispatch(self):
        # Exit inside the actual writer, after replace and before it can report success.
        code = """
import importlib.util, os, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('cloud', sys.argv[1])
cloud = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cloud)
tx = cloud.load_transactions()
native = cloud.load_native()
home = Path(sys.argv[2])
with tx.lock(home) as path:
    transaction = tx.Transaction(native, path, 'codex', cloud.agent_files(native, str(home), 'codex'))
    with native.configuration_transaction(transaction):
        native.atomic_write(home / '.codex/magpie-cloud-models.json', b'catalog')
        def die(file, raw):
            native._atomic_write(file, raw)
            os._exit(71)
        transaction.write(die, home / '.codex/config.toml', b'cloud')
"""
        result = subprocess.run([sys.executable, '-S', '-B', '-c', code, str(Path(CLOUD.__file__).resolve()),
                                 str(self.home)], timeout=20)
        self.assertEqual(result.returncode, 71)
        self.assertEqual(self.file.read_bytes(), b"cloud")
        self.assertTrue(self.pending.is_file())
        with patch.object(CLOUD, 'catalog_from_cloud', return_value={'models': ['one'], 'catalogHash': 'a' * 64}):
            CLOUD.run({'operation': 'probe', 'home': str(self.home), 'baseUrl': 'https://example.invalid', 'apiKey': 'key'})
        self.assertEqual(self.file.read_bytes(), b"cloud", 'probe must leave interrupted writes untouched')
        reply = CLOUD.run({'operation': 'restore', 'home': str(self.home), 'tools': ['codex']})
        self.assertEqual(reply['recoveredTool'], 'codex')
        self.assertTrue(reply['results'][0]['skipped'])
        self.assertEqual(self.file.read_bytes(), b"original")
        self.assertFalse(self.catalog.exists())
        self.assertFalse(self.pending.exists())

    def test_conflict_prevents_any_recovery_write(self):
        self.interrupt([(self.file, b"new"), (self.catalog, b"catalog")])
        self.file.write_bytes(b"manual-edit")
        with self.assertRaises(TX.Conflict):
            self.recover()
        self.assertEqual(self.file.read_bytes(), b"manual-edit")
        self.assertEqual(self.catalog.read_bytes(), b"catalog")
        self.assertTrue(self.pending.exists())

    def test_recovery_resumes_after_interruption_and_preserves_original_permissions(self):
        if os.name != 'nt':
            self.file.chmod(0o640)
        mode = stat.S_IMODE(self.file.stat().st_mode)
        self.interrupt([(self.file, None), (self.catalog, b"catalog")])
        atomic = self.native._atomic_write
        def interrupted(file, content, mode):
            atomic(file, content, mode)
            raise OSError('stopped after first replace')
        with patch.object(self.native, '_atomic_write', side_effect=interrupted), self.assertRaises(OSError):
            self.recover()
        self.assertTrue(self.pending.exists())
        self.assertFalse(self.catalog.exists())
        self.assertEqual(self.recover(), 'codex')
        self.assertEqual(self.file.read_bytes(), b'original')
        self.assertEqual(stat.S_IMODE(self.file.stat().st_mode), mode)
        self.assertFalse(self.pending.exists())

    def test_committed_record_is_only_cleaned(self):
        with TX.lock(self.home) as path:
            tx = TX.Transaction(self.native, path, 'codex', self.allowed('codex'))
            with self.native.configuration_transaction(tx):
                self.native.atomic_write(self.file, b'cloud')
                with patch.object(Path, 'unlink', side_effect=OSError('cleanup interrupted')):
                    tx.commit()
            self.assertEqual(TX.read_record(path)['phase'], 'committed')
        self.assertIsNone(self.recover())
        self.assertEqual(self.file.read_bytes(), b'cloud')
        self.assertFalse(self.pending.exists())

    def test_interrupted_transaction_holds_only_original_bytes_and_digests_for_new_content(self):
        self.interrupt([(self.file, b'private-gateway-key'), (self.file, b'new-private-gateway-key')])
        entry = json.loads(self.pending.read_bytes())['files'][str(self.file)]
        self.assertEqual(set(entry), {'original', 'mode', 'hash', 'prior', 'target'})
        self.assertEqual(entry['target'][0], self.native.digest(b'new-private-gateway-key'))
        if os.name != 'nt':
            self.assertEqual(stat.S_IMODE(self.pending.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(self.pending.parent.stat().st_mode), 0o700)
        self.recover()
        self.assertEqual(self.file.read_bytes(), b'original')

    def test_invalid_or_redirected_journal_cannot_change_an_unrelated_path(self):
        self.interrupt([(self.file, b'cloud')])
        other = self.home / 'unrelated'
        other.write_bytes(b'cloud')
        pending = json.loads(self.pending.read_bytes())
        pending['files'][str(other)] = pending['files'].pop(str(self.file))
        TX.write_record(self.pending, pending)
        with self.assertRaises(TX.RecoveryError):
            self.recover()
        self.assertEqual(other.read_bytes(), b'cloud')
        self.pending.write_bytes(b'{broken json')
        with self.assertRaises(TX.RecoveryError):
            self.recover()
        self.assertEqual(self.file.read_bytes(), b'cloud')

    def test_exclusive_lock_is_reusable_and_leftover_staging_file_is_removed(self):
        with TX.lock(self.home) as path:
            with self.assertRaises(TX.Busy), TX.lock(self.home, timeout=0):
                self.fail('concurrent writer admitted')
            stage = path.with_suffix('.tmp')
            self.native.atomic_write(stage, b'incomplete')
        self.assertIsNone(self.recover())
        self.assertFalse(stage.exists())

    def test_agent_failure_rolls_back_its_files_and_allows_next_agent(self):
        def apply(native, home, tool, catalog, request):
            if tool == 'codex':
                native.atomic_write(self.file, b'cloud')
                raise ValueError('simulated Codex write failure')
            native.atomic_write(self.claude, b'claude-cloud')
            return {'changed': True}
        first, next_agent = self.run_batch(apply)
        self.assertFalse(first['ok'])
        self.assertTrue(first['rolledBack'])
        self.assertEqual(first['errorCode'], 'config-write')
        self.assertTrue(next_agent['ok'])
        self.assertEqual(self.file.read_bytes(), b'original')
        self.assertEqual(self.claude.read_bytes(), b'claude-cloud')
        self.assertFalse(self.pending.exists())

    def test_external_edit_before_second_write_never_becomes_rollback_candidate(self):
        def apply(native, home, tool, catalog, request):
            self.assertEqual(tool, 'codex')
            native.atomic_write(self.file, b'cloud')
            self.file.write_bytes(b'manual-change')
            native.atomic_write(self.file, b'retry')
        first, blocked = self.run_batch(apply)
        self.assertEqual(first['rollbackErrorCode'], 'recovery-conflict')
        self.assertTrue(blocked['notRun'])
        self.assertFalse(blocked['ok'])
        self.assertEqual(self.file.read_bytes(), b'manual-change')
        self.assertTrue(self.pending.exists())

    def test_failed_journal_save_prevents_target_write(self):
        with patch.object(TX, 'write_record', side_effect=OSError('disk full')), self.assertRaises(OSError):
            self.interrupt([(self.file, b'cloud')])
        self.assertEqual(self.file.read_bytes(), b'original')
        self.assertFalse(self.pending.exists())

    def test_custom_codex_home_recovers_only_under_matching_selection(self):
        with tempfile.TemporaryDirectory() as custom, patch.dict(os.environ, {'CODEX_HOME': custom}):
            file = Path(custom).resolve() / 'config.toml'
            self.interrupt([(file, b'new cloud settings')])
            with patch.dict(os.environ, {'CODEX_HOME': ''}), self.assertRaises(TX.RecoveryError):
                self.recover()
            self.assertTrue(file.exists())
            self.recover()
            self.assertFalse(file.exists())


if __name__ == '__main__':
    unittest.main()
