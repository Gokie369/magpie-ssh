"""Read-only cloud probes use the normal catalog contract and never load writers."""
import importlib.util
from pathlib import Path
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


if __name__ == '__main__':
    unittest.main()
