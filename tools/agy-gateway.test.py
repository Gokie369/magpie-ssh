"""Unit tests for tools/agy-gateway.py."""
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location('agy_gateway', ROOT / 'tools' / 'agy-gateway.py')
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


class AgyGatewayTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def cfg_path(self):
        return self.home / '.gemini' / 'config' / 'config.json'

    def test_status_normalizes_missing_home_before_path_operations(self):
        with patch.object(MOD.os.path, 'expanduser', return_value=str(self.home)):
            status = MOD.status(None)
        self.assertFalse(status['active'])
        self.assertEqual(status['mode'], 'original')

    def test_apply_sync_and_restore_preserves_user_fields_and_leaves_no_extra_backups(self):
        cfg = self.cfg_path()
        cfg.parent.mkdir(parents=True, exist_ok=True)
        original = {'theme': 'dark', 'account': {'email': 'user@example.com'}}
        cfg.write_text(json.dumps(original, indent=2) + chr(10), encoding='utf-8')

        res = MOD.dispatch({
            'action': 'apply',
            'tool': 'agy-gateway',
            'port': 3425,
            'model': 'gemini-2.5-pro',
            'extra': ['gemini-2.5-pro', 'gemini-2.5-flash'],
            'metadata': {
                'gemini-2.5-pro': {
                    'variants': {'high': {'reasoningEffort': 'high'}},
                    'limit': {'context': 1000000, 'output': 65536},
                }
            },
        }, self.home)
        self.assertTrue(res['applied'])
        self.assertTrue(res['changed'])
        self.assertEqual(res['count'], 2)
        self.assertTrue(res['native']['active'])
        self.assertEqual(res['native']['mode'], 'gateway')
        self.assertFalse(res['native']['cloud'])

        data = json.loads(cfg.read_text(encoding='utf-8'))
        self.assertEqual(data['theme'], 'dark')
        self.assertEqual(data['account']['email'], 'user@example.com')
        self.assertTrue(data['gateway']['enabled'])
        self.assertEqual(data['gateway']['url'], 'http://127.0.0.1:3425')
        self.assertEqual(data['gateway']['defaultModel'], 'gemini-2.5-pro')
        self.assertEqual(len(data['gateway']['models']), 2)
        self.assertEqual(data['gateway']['models'][0]['thinkingLevels'], ['high'])
        # Zero scattered .magpie-panel.bak files in ~/.gemini/config/
        self.assertFalse((cfg.parent / 'config.json.magpie-panel.bak').exists())

        # No-op catalog sync reports changed=False
        noop = MOD.dispatch({
            'action': 'agy-gateway-catalog',
            'extra': ['gemini-2.5-pro', 'gemini-2.5-flash'],
            'metadata': {
                'gemini-2.5-pro': {
                    'variants': {'high': {'reasoningEffort': 'high'}},
                    'limit': {'context': 1000000, 'output': 65536},
                }
            },
        }, self.home)
        self.assertFalse(noop['changed'])

        # Updated catalog sync updates model list and falls back default model if removed
        sync_res = MOD.dispatch({
            'action': 'agy-gateway-catalog',
            'extra': ['gemini-3-pro'],
            'metadata': {},
        }, self.home)
        self.assertTrue(sync_res['changed'])
        self.assertEqual(sync_res['model'], 'gemini-3-pro')
        self.assertEqual(sync_res['count'], 1)

        # Restore back to original login state
        restored = MOD.dispatch({'action': 'restore', 'tool': 'agy-gateway'}, self.home)
        self.assertTrue(restored['restored'])
        self.assertFalse(restored['native']['active'])
        self.assertEqual(json.loads(cfg.read_text(encoding='utf-8')), original)
        self.assertFalse(MOD.backup_at(self.home).exists())

    def test_restore_removes_new_file_when_original_did_not_exist(self):
        self.assertFalse(self.cfg_path().exists())
        MOD.dispatch({
            'action': 'apply',
            'tool': 'agy-gateway',
            'port': 3426,
            'model': 'gemini-2.5-flash',
            'extra': ['gemini-2.5-flash'],
        }, self.home)
        self.assertTrue(self.cfg_path().exists())
        MOD.dispatch({'action': 'restore', 'tool': 'agy-gateway'}, self.home)
        self.assertFalse(self.cfg_path().exists())

    def test_conflict_detected_and_force_restore_preserves_other_edits(self):
        cfg = self.cfg_path()
        cfg.parent.mkdir(parents=True, exist_ok=True)
        cfg.write_text(json.dumps({'theme': 'light'}) + chr(10), encoding='utf-8')
        MOD.dispatch({
            'action': 'apply',
            'tool': 'agy-gateway',
            'port': 3425,
            'model': 'gemini-2.5-pro',
            'extra': ['gemini-2.5-pro'],
        }, self.home)

        edited = json.loads(cfg.read_text(encoding='utf-8'))
        edited['theme'] = 'solarized'
        cfg.write_text(json.dumps(edited) + chr(10), encoding='utf-8')

        self.assertTrue(MOD.status(self.home)['changed'])
        self.assertFalse(MOD.status(self.home)['conflict'])
        MOD.dispatch({'action': 'agy-gateway-catalog', 'extra': ['new']}, self.home)
        edited = json.loads(cfg.read_bytes())
        self.assertEqual(edited['theme'], 'solarized')
        self.assertFalse(MOD.status(self.home)['canRestore'])
        edited['gateway']['url'] = 'http://localhost:9999'
        cfg.write_bytes(json.dumps(edited).encode())
        self.assertTrue(MOD.status(self.home)['conflict'])
        with self.assertRaises(ValueError):
            MOD.dispatch({'action': 'agy-gateway-catalog', 'extra': ['next']}, self.home)
        with self.assertRaises(ValueError):
            MOD.dispatch({'action': 'restore', 'tool': 'agy-gateway'}, self.home)

        MOD.dispatch({'action': 'restore', 'tool': 'agy-gateway', 'force': True}, self.home)
        final_data = json.loads(cfg.read_text(encoding='utf-8'))
        self.assertEqual(final_data, {'theme': 'solarized'})

    def test_unrelated_settings_edits_do_not_block_source_switch_or_restore(self):
        cfg = self.cfg_path()
        cfg.parent.mkdir(parents=True, exist_ok=True)
        cfg.write_text(json.dumps({'theme': 'light'}), encoding='utf-8')
        MOD.dispatch({'action': 'apply', 'tool': 'agy-gateway', 'port': 3425, 'model': 'local-model',
                      'extra': ['local-model']}, self.home)
        current = json.loads(cfg.read_text(encoding='utf-8'))
        current['theme'] = 'solarized'
        cfg.write_text(json.dumps(current), encoding='utf-8')
        self.assertFalse(MOD.status(self.home)['conflict'])

        cloud = {'baseUrl': 'https://magpie.invalid/v1', 'apiKey': 'TEST_GATEWAY_KEY'}
        MOD.dispatch({'action': 'agy-gateway-cloud', 'tool': 'agy-gateway', 'model': 'cloud-model',
                      'extra': ['cloud-model'], 'gateway': cloud}, self.home)
        current = json.loads(cfg.read_text(encoding='utf-8'))
        self.assertEqual(current['theme'], 'solarized')
        current['theme'] = 'dark'
        cfg.write_text(json.dumps(current), encoding='utf-8')
        MOD.dispatch({'action': 'restore', 'tool': 'agy-gateway'}, self.home)
        self.assertEqual(json.loads(cfg.read_text(encoding='utf-8')), {'theme': 'dark'})

    def test_corrupt_active_gateway_status_reports_conflict_without_crashing(self):
        cfg = self.cfg_path()
        cfg.parent.mkdir(parents=True, exist_ok=True)
        MOD.dispatch({'action': 'apply', 'tool': 'agy-gateway', 'port': 3425, 'model': 'local-model',
                      'extra': ['local-model']}, self.home)
        cfg.write_bytes(b'{broken')
        status = MOD.status(self.home)
        self.assertTrue(status['active'])
        self.assertTrue(status['changed'])
        self.assertTrue(status['conflict'])

    def test_catalog_sync_skips_when_inactive(self):
        res = MOD.dispatch({'action': 'agy-gateway-catalog', 'extra': ['gemini-2.5-pro']}, self.home)
        self.assertTrue(res['skipped'])
        self.assertFalse(res['native']['active'])
        self.assertEqual(res['native']['mode'], 'original')

    def test_cloud_gateway_auth_and_model_catalog_survive_refresh_and_restore(self):
        cfg = self.cfg_path()
        cfg.parent.mkdir(parents=True, exist_ok=True)
        original = {'theme': 'dark'}
        cfg.write_text(json.dumps(original), encoding='utf-8')
        gateway = {'baseUrl': 'https://magpie.invalid', 'apiKey': 'CLOUD_KEY_FOR_TEST'}
        result = MOD.dispatch({'action': 'agy-gateway-cloud', 'tool': 'agy-gateway', 'model': 'gemini-cloud',
            'extra': ['gemini-cloud', 'other'], 'gateway': gateway}, self.home)
        self.assertEqual(result['count'], 2)
        for status in (result['native'], MOD.status(self.home)):
            self.assertEqual(status['mode'], 'direct')
            self.assertTrue(status['cloud'])
            self.assertEqual(status['provider'], 'magpie-cloud')
            self.assertIsNone(status['port'])
        value = json.loads(cfg.read_bytes())['gateway']
        self.assertEqual(value['baseUrl'], gateway['baseUrl'])
        self.assertEqual(value['apiKey'], gateway['apiKey'])
        skipped = MOD.dispatch({'action': 'agy-gateway-catalog', 'extra': ['gemini-new']}, self.home)
        self.assertTrue(skipped['skipped'])
        MOD.dispatch({'action': 'agy-gateway-cloud', 'tool': 'agy-gateway', 'model': 'gemini-new',
            'extra': ['gemini-new'], 'gateway': gateway}, self.home)
        self.assertEqual(json.loads(cfg.read_bytes())['gateway']['apiKey'], gateway['apiKey'])
        MOD.dispatch({'action': 'restore', 'tool': 'agy-gateway'}, self.home)
        self.assertEqual(json.loads(cfg.read_bytes()), original)


if __name__ == '__main__':
    unittest.main()
