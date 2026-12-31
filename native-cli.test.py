"""Isolated catalog/config regressions. Never access the user's CLI home."""
import importlib.util
import io
import json
import os
import tempfile
import unittest
import urllib.error
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlsplit

spec = importlib.util.spec_from_file_location('native', os.path.join(os.path.dirname(__file__), 'native-cli.py'))
native = importlib.util.module_from_spec(spec)
spec.loader.exec_module(native)


class DirectTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.home = os.path.realpath(directory.name)
        self.key = 'test-only-direct-credential'

    def call(self, tool, action='apply', **settings):
        request = {'action': action, 'tool': tool}
        if action == 'apply':
            request.update(model='model-x', direct={'provider': 'vendor', 'baseUrl': 'https://vendor.invalid/v1',
                           'apiKey': self.key, 'auth': 'bearer'})
        result = native.dispatch(dict(request, **settings), self.home)
        self.assertNotIn(self.key, json.dumps(result))
        return result

    def test_codex_direct_ignores_old_gateway_and_catalog_even_during_batch_sync(self):
        directory = Path(self.home) / 'custom home'
        file = directory / 'config.toml'
        original = b'''# Keep this note
model_provider = "magpie"
openai_base_url = "http://127.0.0.1:3425/v1"
model_catalog_json = "magpie-models.json"
model = "vendor/old"
[model_providers.magpie]
name = "magpie"
base_url = "http://127.0.0.1:3425/v1"
http_headers = { old = "gateway" }
'''
        native.atomic_write(file, original)
        with patch.object(native, 'codex_catalog', side_effect=AssertionError('unexpected catalog access')):
            result = self.call('codex', codexHome=str(directory))
            self.assertEqual(result['native']['mode'], 'direct')
            self.assertIsNone(result['port'])
            cfg = native.toml.loads(file.read_text())
            self.assertNotIn('model_catalog_json', cfg)
            self.assertNotIn('openai_base_url', cfg)
            self.assertEqual(cfg['model'], 'model-x')
            self.assertEqual(cfg['model_providers'][cfg['model_provider']], {
                'name': 'vendor', 'base_url': 'https://vendor.invalid/v1', 'wire_api': 'responses',
                'requires_openai_auth': False, 'experimental_bearer_token': self.key})
            self.assertFalse((Path(self.home) / '.codex/config.toml').exists())
            before = file.read_bytes()
            self.assertTrue(self.call('codex', 'catalog', codexHome=str(directory))['skipped'])
            self.assertEqual(file.read_bytes(), before)
            self.assertEqual(Path(result['backup']).read_bytes(), original)
            self.assertNotIn(self.key, Path(result['backup']).with_name('codex.json').read_text())
            self.call('codex', 'restore', codexHome=str(directory))
            self.assertEqual(file.read_bytes(), original)

    def test_cloud_codex_direct_registers_every_model_in_its_separate_catalog_and_restores(self):
        directory = Path(self.home) / 'cloud home'
        file = directory / 'config.toml'
        original = b'model = "old"\nmodel_provider = "OpenAI"\n'
        native.atomic_write(file, original)
        template = type('Result', (), {'stdout': json.dumps({'models': [{
            'slug': 'template', 'supported_reasoning_levels': [{'effort': 'low'}, {'effort': 'high'}]}]})})()
        direct = {'provider': 'magpie-cloud', 'baseUrl': 'https://magpie.invalid/v1', 'apiKey': self.key,
                  'auth': 'apiKey', 'models': ['gpt-cloud', 'claude-cloud'],
                  'metadata': {'gpt-cloud': {'variants': {'high': {'reasoningEffort': 'high'}}}}}
        with patch.object(native.subprocess, 'run', return_value=template):
            result = native.dispatch({'action': 'apply', 'tool': 'codex', 'model': 'gpt-cloud',
                                      'direct': direct, 'codexHome': str(directory)}, self.home)
        self.assertEqual(result['native']['mode'], 'direct')
        self.assertTrue(result['native']['cloud'])
        config = native.toml.loads(file.read_text())
        self.assertEqual(config['model_catalog_json'], str(directory / 'magpie-cloud-models.json'))
        self.assertEqual(config['model_providers']['panel_direct']['experimental_bearer_token'], self.key)
        self.assertNotIn('http_headers', config['model_providers']['panel_direct'])
        self.assertEqual([item['slug'] for item in json.loads((directory / 'magpie-cloud-models.json').read_text())['models']],
                         ['gpt-cloud', 'claude-cloud'])
        self.assertNotIn(self.key, json.dumps(result))
        status = native.dispatch({'action': 'cli-status', 'tool': 'codex', 'codexHome': str(directory)}, self.home)
        self.assertEqual(status['mode'], 'direct')
        self.assertTrue(status['cloud'])
        native.dispatch({'action': 'restore', 'tool': 'codex', 'codexHome': str(directory)}, self.home)
        self.assertEqual(file.read_bytes(), original)

    def test_codex_direct_status_reads_the_current_endpoint_instead_of_the_activation_record(self):
        file = Path(self.home) / '.codex/config.toml'
        native.atomic_write(file, b'model = "old"\nmodel_provider = "OpenAI"\n')
        self.call('codex')
        current = native.dispatch({'action': 'cli-status', 'tool': 'codex'}, self.home)
        self.assertEqual(current['baseUrl'], 'https://vendor.invalid/v1')
        self.assertFalse(current['configurationMismatch'])
        updated = native.toml.update(file.read_text(), {
            ('model_providers', 'panel_direct', 'base_url'): 'https://ps.air-outer.com/v1',
        }).encode()
        native.atomic_write(file, updated)
        stale = native.dispatch({'action': 'cli-status', 'tool': 'codex'}, self.home)
        self.assertEqual(stale['baseUrl'], 'https://ps.air-outer.com/v1')
        self.assertTrue(stale['configurationMismatch'])
        self.assertTrue(stale['conflict'])
        self.assertFalse(stale['canRestore'])

    def test_codex_direct_status_detects_legacy_global_endpoint_edits(self):
        file = Path(self.home) / '.codex/config.toml'
        native.atomic_write(file, b'model = "old"\nmodel_provider = "OpenAI"\n')
        self.call('codex')
        updated = native.toml.update(file.read_text(), {
            ('openai_base_url',): 'https://other.invalid/v1',
        }).encode()
        native.atomic_write(file, updated)
        status = native.dispatch({'action': 'cli-status', 'tool': 'codex'}, self.home)
        self.assertTrue(status['configurationMismatch'])
        self.assertTrue(status['conflict'])

    def test_cloud_codex_status_detects_a_hash_matching_but_unusable_provider_and_repairs_it(self):
        directory = Path(self.home) / 'cloud home'
        file = directory / 'config.toml'
        native.atomic_write(file, b'model = "old"\nmodel_provider = "OpenAI"\n')
        template = type('Result', (), {'stdout': json.dumps({'models': [{'slug': 'template'}]})})()
        direct = {'provider': 'magpie-cloud', 'baseUrl': 'https://magpie.invalid/v1', 'apiKey': self.key,
                  'auth': 'bearer', 'models': ['gpt-cloud', 'claude-cloud']}
        with patch.object(native.subprocess, 'run', return_value=template):
            native.dispatch({'action': 'apply', 'tool': 'codex', 'model': 'gpt-cloud',
                             'direct': direct, 'codexHome': str(directory)}, self.home)

        # A legacy setup could record a hash for a config whose selected
        # provider table and cloud catalog were both missing.
        malformed = (b'model_provider = "panel_direct"\nmodel = "gpt-cloud"\n'
                     b'[model_providers.OpenAI]\nname = "OpenAI"\n'
                     b'base_url = "https://magpie.invalid/v1"\nwire_api = "responses"\n'
                     b'requires_openai_auth = true\n')
        native.atomic_write(file, malformed)
        codex_home = os.path.realpath(str(directory))
        record_file = Path(native.state_directory(self.home, 'codex', codex_home)) / 'codex.json'
        record = json.loads(record_file.read_text())
        record['appliedHash'] = native.digest(malformed)
        record['managedHash'] = native.codex_managed_hash(malformed, True)
        native.atomic_write(str(record_file), json.dumps(record).encode())

        status = native.dispatch({'action': 'cli-status', 'tool': 'codex', 'codexHome': str(directory)}, self.home)
        self.assertTrue(status['configurationMismatch'])
        self.assertTrue(status['conflict'])
        self.assertFalse(status['canRestore'])

        with patch.object(native.subprocess, 'run', return_value=template):
            repaired = native.dispatch({'action': 'apply', 'tool': 'codex', 'model': 'gpt-cloud',
                                        'direct': direct, 'codexHome': str(directory)}, self.home)
        self.assertEqual(repaired['native']['mode'], 'direct')
        self.assertFalse(repaired['native']['configurationMismatch'])
        parsed = native.toml.loads(file.read_text())
        self.assertEqual(parsed['model_catalog_json'], str(directory / 'magpie-cloud-models.json'))
        self.assertEqual(parsed['model_providers']['panel_direct']['name'], 'magpie-cloud')
        self.assertFalse(parsed['model_providers']['panel_direct']['requires_openai_auth'])

    def test_direct_sync_preserves_unmanaged_edits_and_rejects_managed_changes(self):
        file = Path(self.home) / '.codex/config.toml'
        native.atomic_write(file, b'model = "old"\nmodel_provider = "OpenAI"\n')
        self.call('codex')
        native.atomic_write(file, file.read_bytes() + b'\nui_note = "keep this"\n')
        result = self.call('codex')
        self.assertIn('ui_note = "keep this"', file.read_text())
        self.assertFalse(result['native']['configurationMismatch'])
        self.assertFalse(result['native']['conflict'])
        updated = native.toml.update(file.read_text(), {
            ('model_providers', 'panel_direct', 'base_url'): 'https://changed.invalid/v1',
        }).encode()
        native.atomic_write(file, updated)
        with self.assertRaisesRegex(ValueError, 'changed after activation'):
            self.call('codex')

    def test_gateway_sync_preserves_unmanaged_codex_and_claude_edits(self):
        codex_file = Path(self.home) / '.codex/config.toml'
        native.atomic_write(codex_file, b'model = "old"\nmodel_provider = "OpenAI"\n')
        codex_gateway = {'action': 'apply', 'tool': 'codex', 'port': 3425, 'model': 'gateway/one'}
        template = type('Result', (), {'stdout': json.dumps({'models': [{'slug': 'template'}]})})()
        with patch.object(native.subprocess, 'run', return_value=template):
            native.dispatch(codex_gateway, self.home)
        codex_text = native.toml.update(codex_file.read_text(), {
            ('model',): 'gateway/user-picked', ('model_reasoning_effort',): 'high',
        })
        native.atomic_write(codex_file, codex_text.encode())
        with patch.object(native.subprocess, 'run', return_value=template):
            codex_result = native.dispatch(dict(codex_gateway, model='gateway/two'), self.home)
        parsed = native.toml.loads(codex_file.read_text())
        self.assertEqual(parsed['model'], 'gateway/two')
        self.assertEqual(parsed['model_reasoning_effort'], 'high')
        self.assertFalse(codex_result['native']['conflict'])

        claude_file = Path(self.home) / '.claude/settings.json'
        native.atomic_write(claude_file, json.dumps({'model': 'old', 'permissions': {'allow': ['Read']}}).encode())
        claude_gateway = {'action': 'apply', 'tool': 'claude', 'port': 3425, 'model': 'gateway/one'}
        native.dispatch(claude_gateway, self.home)
        settings = json.loads(claude_file.read_bytes())
        settings['theme'] = 'solarized'
        settings['permissions']['allow'].append('Write')
        settings['env']['ANTHROPIC_MODEL'] = 'gateway/user-picked'
        native.atomic_write(claude_file, json.dumps(settings).encode())
        claude_result = native.dispatch(dict(claude_gateway, model='gateway/two'), self.home)
        updated = json.loads(claude_file.read_bytes())
        self.assertEqual(updated['model'], 'gateway/two')
        self.assertEqual(updated['theme'], 'solarized')
        self.assertEqual(updated['permissions']['allow'], ['Read', 'Write'])
        self.assertEqual(updated['env']['ANTHROPIC_MODEL'], 'gateway/two')
        self.assertFalse(claude_result['native']['conflict'])

    def test_direct_claude_model_selection_does_not_look_like_an_endpoint_conflict(self):
        file = Path(self.home) / '.claude/settings.json'
        native.atomic_write(file, json.dumps({'model': 'old'}).encode())
        self.call('claude')
        settings = json.loads(file.read_bytes())
        settings['model'] = 'user-selected'
        settings['env']['ANTHROPIC_MODEL'] = 'user-selected'
        native.atomic_write(file, json.dumps(settings).encode())
        status = native.dispatch({'action': 'cli-status', 'tool': 'claude'}, self.home)
        self.assertFalse(status['configurationMismatch'])
        self.assertFalse(status['conflict'])
        result = self.call('claude')
        self.assertEqual(json.loads(file.read_bytes())['model'], 'model-x')
        self.assertFalse(result['native']['conflict'])

    def test_claude_direct_status_ignores_unmanaged_edits_but_detects_endpoint_changes(self):
        file = Path(self.home) / '.claude/settings.json'
        native.atomic_write(file, json.dumps({'model': 'old', 'permissions': {'allow': ['Read']}}).encode())
        self.call('claude')
        changed = json.loads(file.read_bytes())
        changed['permissions']['allow'].append('Write')
        changed['customNote'] = 'keep this'
        native.atomic_write(file, json.dumps(changed).encode())
        status = native.dispatch({'action': 'cli-status', 'tool': 'claude'}, self.home)
        self.assertFalse(status['configurationMismatch'])
        self.assertFalse(status['conflict'])
        updated = json.loads(file.read_bytes())
        updated['env']['ANTHROPIC_BASE_URL'] = 'https://changed.invalid'
        native.atomic_write(file, json.dumps(updated).encode())
        stale = native.dispatch({'action': 'cli-status', 'tool': 'claude'}, self.home)
        self.assertTrue(stale['configurationMismatch'])
        self.assertTrue(stale['conflict'])
        self.assertEqual(stale['baseUrl'], 'https://changed.invalid')

    def test_corrupt_active_direct_configs_report_conflict_without_crashing_status(self):
        cases = (
            ('codex', b'model = [\n'),
            ('claude', b'{"model": [}'),
        )
        for tool, corrupt in cases:
            with self.subTest(tool=tool):
                file = Path(native.paths(self.home, tool))
                file.parent.mkdir(parents=True, exist_ok=True)
                original = b'model = "old"\n' if tool == 'codex' else b'{"model": "old"}'
                native.atomic_write(file, original)
                self.call(tool)
                native.atomic_write(file, corrupt)

                status = native.dispatch({'action': 'cli-status', 'tool': tool}, self.home)

                self.assertTrue(status['active'])
                self.assertTrue(status['changed'])
                self.assertTrue(status['conflict'])
                self.assertTrue(status['configurationMismatch'])
                self.assertFalse(status['canRestore'])

    def test_cloud_claude_direct_apply_refreshes_the_protocol_specific_cache(self):
        file = Path(self.home) / '.claude/settings.json'
        native.atomic_write(file, json.dumps({'model': 'old'}).encode())
        payload = json.dumps({'data': [
            {'id': 'anthropic/magpie-one', 'display_name': 'One'},
            {'id': 'auto/claude-opus-5', 'display_name': 'Claude Opus'},
        ]}).encode()

        class Response:
            status = 200
            def __enter__(self):
                return self
            def __exit__(self, *args):
                return False
            def getcode(self):
                return self.status
            def read(self, limit=-1):
                return payload
        class Opener:
            def open(self, request, timeout=0):
                self.request = request
                self.timeout = timeout
                return Response()
        opener = Opener()

        request = {'action': 'apply', 'tool': 'claude', 'model': 'anthropic/magpie-one',
                   'direct': {'provider': 'magpie-cloud', 'baseUrl': 'https://cloud.invalid',
                              'apiKey': self.key, 'auth': 'bearer', 'syncClaudeCatalog': True}}
        with patch.object(native.urllib.request, 'build_opener', return_value=opener):
            result = native.dispatch(request, self.home)
        self.assertEqual(result['cacheCount'], 2)
        self.assertTrue(result['cacheChanged'])
        self.assertEqual(opener.request.full_url, 'https://cloud.invalid/v1/models?limit=1000')
        cache = json.loads((Path(self.home) / '.claude/cache/gateway-models.json').read_bytes())
        self.assertEqual(cache['baseUrl'], 'https://cloud.invalid')
        self.assertEqual([item['id'] for item in cache['models']], ['anthropic/magpie-one', 'auto/claude-opus-5'])
        self.assertTrue(cache['magpiePanelManaged'])
        self.assertNotIn(self.key, json.dumps(result))

    def test_cloud_claude_uses_its_own_catalog_count_and_falls_back_to_a_compatible_model(self):
        file = Path(self.home) / '.claude/settings.json'
        native.atomic_write(file, json.dumps({'model': 'old'}).encode())
        payload = json.dumps({'data': [
            {'id': 'vendor/claude-sonnet', 'display_name': 'Sonnet'},
            {'id': 'auto/claude-opus-5', 'display_name': 'Opus'},
        ]}).encode()

        class Response:
            def __enter__(self): return self
            def __exit__(self, *args): return False
            def getcode(self): return 200
            def read(self, limit=-1): return payload
        class Opener:
            def open(self, request, timeout=0): return Response()

        request = {'action': 'apply', 'tool': 'claude', 'model': 'openai/only-model',
                   'direct': {'provider': 'magpie-cloud', 'baseUrl': 'https://cloud.invalid/v1',
                              'apiKey': self.key, 'auth': 'bearer', 'syncClaudeCatalog': True}}
        with patch.object(native.urllib.request, 'build_opener', return_value=Opener()):
            result = native.dispatch(request, self.home)
        self.assertEqual(result['count'], 2)
        self.assertEqual(result['model'], 'vendor/claude-sonnet')
        config = json.loads(file.read_bytes())
        self.assertEqual(config['model'], 'vendor/claude-sonnet')
        self.assertEqual(config['env']['ANTHROPIC_MODEL'], 'vendor/claude-sonnet')

    def test_cloud_claude_catalog_paginates_and_rejects_duplicate_ids(self):
        pages = [
            {'data': [{'id': 'anthropic/one'}], 'has_more': True, 'last_id': 'anthropic/one'},
            {'data': [{'id': 'anthropic/two'}], 'has_more': False},
        ]
        class Response:
            def __init__(self, body): self.body = body
            def __enter__(self): return self
            def __exit__(self, *args): return False
            def getcode(self): return 200
            def read(self, limit=-1): return json.dumps(self.body).encode()
        class Opener:
            def __init__(self, responses): self.responses = iter(responses); self.urls = []
            def open(self, request, timeout=0):
                self.urls.append(request.full_url)
                return Response(next(self.responses))
        direct = {'baseUrl': 'https://cloud.invalid', 'apiKey': self.key, 'auth': 'apiKey'}
        opener = Opener(pages)
        with patch.object(native.urllib.request, 'build_opener', return_value=opener):
            models = native.discover_direct_claude_models(direct)
        self.assertEqual([item['id'] for item in models], ['anthropic/one', 'anthropic/two'])
        self.assertIn('after_id=anthropic%2Fone', opener.urls[1])

        duplicate = Opener([{'data': [{'id': 'same'}, {'id': 'same'}], 'has_more': False}])
        with patch.object(native.urllib.request, 'build_opener', return_value=duplicate):
            with self.assertRaisesRegex(ValueError, 'duplicate model ID'):
                native.discover_direct_claude_models(direct)

    def test_cloud_claude_cache_failure_rolls_back_config_record_and_cache(self):
        file = Path(self.home) / '.claude/settings.json'
        cache_file = Path(self.home) / '.claude/cache/gateway-models.json'
        cache_file.parent.mkdir(parents=True)
        previous_cache = json.dumps({'baseUrl': 'https://cloud.invalid', 'models': [{'id': 'old'}],
                                     'magpiePanelManaged': True}).encode()
        cache_file.write_bytes(previous_cache)
        catalog = json.dumps({'data': [{'id': 'claude-new'}]}).encode()
        class Response:
            def __enter__(self): return self
            def __exit__(self, *args): return False
            def getcode(self): return 200
            def read(self, limit=-1): return catalog
        class Opener:
            def open(self, request, timeout=0): return Response()
        request = {'action': 'apply', 'tool': 'claude', 'model': 'claude-new',
                   'direct': {'provider': 'magpie-cloud', 'baseUrl': 'https://cloud.invalid',
                              'apiKey': self.key, 'auth': 'bearer', 'syncClaudeCatalog': True}}
        atomic_write = native.atomic_write
        failed_once = [False]
        def fail_cache_write(path, raw):
            if str(path) == str(cache_file) and not failed_once[0]:
                failed_once[0] = True
                raise OSError('simulated cache write failure')
            return atomic_write(path, raw)
        with patch.object(native.urllib.request, 'build_opener', return_value=Opener()), \
                patch.object(native, 'atomic_write', side_effect=fail_cache_write):
            with self.assertRaisesRegex(ValueError, 'previous configuration was restored'):
                native.dispatch(request, self.home)
        self.assertFalse(file.exists())
        self.assertFalse((Path(self.home) / '.config/magpie-panel/native/claude.json').exists())
        self.assertEqual(cache_file.read_bytes(), previous_cache)

    def test_claude_direct_switch_auth_sync_and_restore(self):
        file = Path(self.home) / '.claude/settings.json'
        original = {'model': 'old', 'apiKeyHelper': 'old-helper', 'permissions': {'allow': ['Read']}, 'env': {
            'ANTHROPIC_AUTH_TOKEN': 'magpie', 'ANTHROPIC_DEFAULT_OPUS_MODEL': 'old/alias', 'OTHER': 'keep',
            'CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY': '1', 'ANTHROPIC_CUSTOM_HEADERS': 'old'}}
        raw = json.dumps(original).encode()
        native.atomic_write(file, raw)
        self.call('claude')
        self.assertEqual(json.loads(file.read_bytes())['env']['ANTHROPIC_AUTH_TOKEN'], self.key)
        self.call('claude', direct={'baseUrl': 'https://vendor.invalid', 'provider': 'other',
                                  'auth': 'apiKey', 'apiKey': self.key})
        updated = json.loads(file.read_bytes())
        self.assertEqual(updated, {'model': 'model-x', 'permissions': original['permissions'], 'env': {
            'ANTHROPIC_BASE_URL': 'https://vendor.invalid', 'ANTHROPIC_MODEL': 'model-x',
            'ANTHROPIC_AUTH_TOKEN': self.key, 'OTHER': 'keep'}})
        updated['permissions']['allow'].append('Write')
        native.atomic_write(file, json.dumps(updated).encode())
        self.assertTrue(self.call('claude', 'claude-catalog', extra=['gateway/model'])['skipped'])
        self.assertEqual(json.loads(file.read_bytes()), updated)
        with self.assertRaisesRegex(ValueError, 'changed after activation'):
            self.call('claude', 'restore')
        self.call('claude', 'restore', force=True)
        original['permissions'] = updated['permissions']
        self.assertEqual(json.loads(file.read_bytes()), original)

    def test_claude_direct_migrates_panel_cache_and_t3_catalog_without_backup_churn(self):
        file = Path(self.home) / '.claude/settings.json'
        native.atomic_write(file, json.dumps({'model': 'old'}).encode())
        native.dispatch({'action': 'apply', 'tool': 'claude', 'port': 3425, 'model': 'old'}, self.home)
        claude_cache = Path(self.home) / '.claude/cache/gateway-models.json'
        native.atomic_write(claude_cache, json.dumps({
            'baseUrl': 'http://127.0.0.1:3425',
            'models': [{'id': 'old-route'}],
        }).encode())
        t3_cache = Path(self.home) / '.t3/caches/claudeAgent.json'
        native.atomic_write(t3_cache, json.dumps({
            'status': 'ready',
            'models': [{'slug': 'claude-sonnet-5', 'name': 'Claude Sonnet 5'},
                       {'slug': 'user/custom', 'name': 'User Custom'}],
        }).encode())
        models = [{'id': 'auto/deepseek-v4.1-flash', 'display_name': 'DeepSeek'},
                  {'id': 'anthropic/magpie-new', 'display_name': 'Magpie New'}]
        direct = {'provider': 'magpie-cloud', 'baseUrl': 'https://cloud.invalid/v1',
                  'apiKey': self.key, 'auth': 'bearer', 'syncClaudeCatalog': True}
        with patch.object(native, 'discover_direct_claude_models', return_value=models):
            result = native.dispatch({'action': 'apply', 'tool': 'claude', 'model': 'auto/deepseek-v4.1-flash',
                                      'direct': direct}, self.home)
            self.assertEqual(result['cacheCount'], 2)
            self.assertEqual(result['t3CacheCount'], 2)
            self.assertTrue(result['t3CacheChanged'])
            self.assertEqual(json.loads(claude_cache.read_bytes())['baseUrl'], 'https://cloud.invalid/v1')
            self.assertEqual([item['id'] for item in json.loads(claude_cache.read_bytes())['models']],
                             ['auto/deepseek-v4.1-flash', 'anthropic/magpie-new'])
            t3_ids = {item['slug'] for item in json.loads(t3_cache.read_bytes())['models']}
            self.assertEqual(t3_ids, {'claude-sonnet-5', 'user/custom', 'auto/deepseek-v4.1-flash', 'anthropic/magpie-new'})
            self.assertFalse((Path(self.home) / '.claude/settings.json.magpie-panel.bak').exists())
            self.assertFalse((Path(self.home) / '.t3/caches/claudeAgent.json.magpie-panel.bak').exists())
            again = native.dispatch({'action': 'apply', 'tool': 'claude', 'model': 'auto/deepseek-v4.1-flash',
                                     'direct': direct}, self.home)
            self.assertFalse(again['cacheChanged'])
            self.assertFalse(again['t3CacheChanged'])

    def test_t3_claude_tracks_only_added_models_across_catalog_changes(self):
        file = Path(self.home) / '.t3/caches/claudeAgent.json'
        custom = [{'slug': 'user/custom', 'name': 'My model'}, {'id': 'native', 'name': 'Native', 'extra': True}]
        native.atomic_write(file, json.dumps({'models': custom}).encode())
        models = [{'id': 'user/custom'}, {'id': 'native'}, {'id': 'vendor/old'}, {'id': 'vendor/keep'}]
        first = native.prepare_t3_claude_cache(self.home, models)
        self.assertEqual(native.commit_t3_claude_cache(first), (4, True))
        self.assertEqual(native.commit_t3_claude_cache(native.prepare_t3_claude_cache(self.home, models)), (4, False))
        new = [{'id': 'vendor/keep', 'display_name': 'Renamed'}, {'id': 'vendor/new'}]
        second = native.prepare_t3_claude_cache(self.home, new)
        self.assertEqual(native.commit_t3_claude_cache(second), (2, True))
        self.assertEqual(json.loads(file.read_bytes())['models'], custom + [
            {'slug': 'vendor/keep', 'name': 'Renamed'}, {'slug': 'vendor/new', 'name': 'vendor/new'}])

    def test_gateway_direct_roundtrip_preserves_edits_and_first_backup(self):
        template = type('Result', (), {'stdout': json.dumps({'models': [{'slug': 'template'}]})})()
        with patch.object(native.subprocess, 'run', return_value=template):
            for tool in ('codex', 'claude'):
                gateway = {'action': 'apply', 'tool': tool, 'port': 3425, 'model': 'gateway/model', 'bypass': True}
                native.dispatch(gateway, self.home)
                file = Path(native.paths(self.home, tool))
                self.call(tool)
                self.assertNotIn('gateway/model', file.read_text())
                if tool == 'codex':
                    file.write_bytes(file.read_bytes() + b'\n# user edit\n')
                else:
                    file.write_bytes(json.dumps(dict(json.loads(file.read_bytes()), note='user edit')).encode())
                native.dispatch(gateway, self.home)
                self.assertIn('user edit', file.read_text())
                native.dispatch(dict(gateway, force=True), self.home)
                self.assertNotIn(self.key, file.read_text())
                self.assertIn('user edit', file.read_text())
                self.call(tool)
                self.call(tool, 'restore')
                self.assertIn('user edit', file.read_text())
                self.assertNotIn(self.key, file.read_text())
                self.assertNotIn('gateway/model', file.read_text())

    def test_invalid_direct_input_never_modifies_original(self):
        file = Path(self.home) / '.codex/config.toml'
        original = b'model="old"\n'
        native.atomic_write(file, original)
        for url in ['http://example.invalid', 'https://user@example.invalid', 'https://example.invalid/?key=test',
                    'https://example.invalid/v1/responses/', 'https://example.invalid/v1/messages']:
            with self.assertRaises(ValueError):
                self.call('codex', direct={'provider': 'test', 'baseUrl': url, 'apiKey': self.key})
            self.assertEqual(file.read_bytes(), original)
        self.assertFalse(self.call('codex', 'cli-status')['active'])


class CatalogTests(unittest.TestCase):
    @unittest.skipUnless(os.name == 'posix', 'Directory symlink fixtures require POSIX')
    def test_claude_cache_accepts_home_alias_but_not_redirected_cache(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            home, alias = root / 'home', root / 'alias'
            (home / '.claude').mkdir(parents=True)
            alias.symlink_to(home, target_is_directory=True)
            cache = home / '.claude/cache'
            self.assertEqual(native.claude_cache_file(alias), str(cache / 'gateway-models.json'))
            other = root / 'outside'
            other.mkdir()
            cache.symlink_to(other, target_is_directory=True)
            self.assertIsNone(native.claude_cache_file(alias))
            self.assertEqual(native.sync_claude_cache(alias, 3425, 1), (None, False))
            with self.assertRaisesRegex(ValueError, 'Refusing symlink'):
                native.prepare_direct_claude_cache(alias, 'https://cloud.invalid', [{'id': 'model'}])
            self.assertEqual(list(other.iterdir()), [])

    def test_claude_cache_reconciles_aliases_and_preserves_selection(self):
        models = [{'id': 'anthropic/magpie-%d' % i, 'display_name': 'Model %d' % i} for i in range(88)]
        with tempfile.TemporaryDirectory() as home, patch.object(native, 'discover_claude_models', return_value=models) as discovery:
            native.dispatch({'action': 'apply', 'tool': 'claude', 'port': 3425, 'model': 'raw-0'}, home)
            cfg = Path(home) / '.claude/settings.json'
            settings = json.loads(cfg.read_bytes())
            settings['model'] = models[5]['id']
            cfg.write_text(json.dumps(settings), encoding='utf8')
            cache = cfg.parent / 'cache/gateway-models.json'
            cache.parent.mkdir()
            request = {'action': 'claude-catalog', 'extra': ['raw-%d' % i for i in range(88)]}
            self.assertIsNone(native.dispatch(request, home)['cacheCount'])
            self.assertFalse(cache.exists())
            cache.write_text(json.dumps({'baseUrl': 'http://127.0.0.1:3425', 'models': models[:85]}))
            result = native.dispatch(request, home)
            self.assertEqual(result['cacheCount'], 88)
            self.assertTrue(result['cacheChanged'])
            self.assertEqual(json.loads(cache.read_bytes())['models'], models)
            self.assertEqual(json.loads(cfg.read_bytes())['model'], models[5]['id'])
            discovery.return_value = models[::-1]
            with patch.object(native, 'atomic_write', side_effect=AssertionError('unexpected rewrite')):
                self.assertFalse(native.dispatch(request, home)['cacheChanged'])
            discovery.return_value = models[:-1] + [{'id': 'claude-new'}]
            self.assertTrue(native.dispatch(request, home)['cacheChanged'])
            self.assertEqual(json.loads(cache.read_bytes())['models'][-1]['id'], 'claude-new')

    def test_claude_cache_rejects_partial_duplicate_and_foreign_catalogs(self):
        with tempfile.TemporaryDirectory() as home, patch.object(native, 'discover_claude_models') as discovery:
            cache = Path(home) / '.claude/cache/gateway-models.json'
            cache.parent.mkdir(parents=True)
            original = b'{"baseUrl":"http://127.0.0.1:3425","models":[{"id":"claude-old"}]}'
            cache.write_bytes(original)
            self.assertEqual(native.sync_claude_cache(home, 3426, 2), (None, False))
            self.assertEqual(native.sync_claude_cache(home, 3425, 0), (None, False))
            discovery.assert_not_called()
            discovery.return_value = [{'id': 'claude-new'}]
            result = native.sync_claude_cache(home, 3425, 2)
            self.assertEqual(result, (1, True), 'Claude protocol count is independent of the generic Magpie inventory')
            cache.write_bytes(original)
            discovery.return_value = [{'id': 'claude-new'}, {'id': 'claude-new'}]
            with self.assertRaisesRegex(ValueError, 'duplicate IDs'):
                native.sync_claude_cache(home, 3425, 2)
            self.assertEqual(cache.read_bytes(), original)

    def test_local_claude_catalog_sync_updates_t3_without_touching_native_preferences(self):
        with tempfile.TemporaryDirectory() as home, patch.object(native, 'discover_claude_models', return_value=[
                {'id': 'auto/deepseek-v4.1-flash', 'display_name': 'DeepSeek'},
                {'id': 'anthropic/magpie-new', 'display_name': 'Magpie New'}]) as discovery:
            native.dispatch({'action': 'apply', 'tool': 'claude', 'port': 3425, 'model': 'old'}, home)
            t3_cache = Path(home) / '.t3/caches/claudeAgent.json'
            native.atomic_write(t3_cache, json.dumps({
                'models': [{'slug': 'claude-sonnet-5', 'name': 'Claude Sonnet 5'}],
                'status': 'ready',
            }).encode())
            result = native.dispatch({'action': 'claude-catalog', 'extra': ['old'], 'model': 'old'}, home)
            self.assertEqual(result['t3CacheCount'], 2)
            self.assertTrue(result['t3CacheChanged'])
            self.assertEqual({item['slug'] for item in json.loads(t3_cache.read_bytes())['models']},
                             {'claude-sonnet-5', 'auto/deepseek-v4.1-flash', 'anthropic/magpie-new'})
            discovery.assert_called_once_with(3425)

    def test_unicode_routes_round_trip_through_native_catalogs_and_settings(self):
        model = 'cz/deepseek-v4.1-flash-官方'
        template = type('Result', (), {'stdout': json.dumps({'models': [{'slug': 'template'}]})})()
        with tempfile.TemporaryDirectory() as home, patch.object(native.subprocess, 'run', return_value=template):
            for tool in ('codex', 'claude', 'agy-gateway'):
                native.dispatch({'action': 'apply', 'tool': tool, 'port': 3425, 'model': 'old'}, home)
            result = native.dispatch({'action': 'sync-batch', 'requests': [
                {'action': 'catalog', 'model': 'old', 'extra': [model], 'authoritative': True},
                {'action': 'claude-catalog', 'extra': [model], 'windows': {model: 300000}},
                {'action': 'agy-gateway-catalog', 'extra': [model]},
            ]}, home)
            self.assertTrue(all(item['ok'] for item in result['results']), result)
            catalog = json.loads((Path(home) / '.codex/magpie-models.json').read_bytes())
            self.assertEqual([item['slug'] for item in catalog['models']], [model])
            claude = json.loads((Path(home) / '.claude/settings.json').read_bytes())
            self.assertEqual(claude['env']['ANTHROPIC_MODEL'], model)
            self.assertEqual(claude['modelSettings'][model]['autoCompactWindow'], 240000)
            gateway = json.loads((Path(home) / '.gemini/config/config.json').read_bytes())['gateway']
            self.assertEqual(gateway['defaultModel'], model)
            self.assertEqual(gateway['models'][0]['id'], model)
            for invalid in ('模 型', '模型;cmd', '模型\n', '模' * 129):
                with self.assertRaisesRegex(ValueError, 'Invalid model'):
                    native.dispatch({'action': 'claude-catalog', 'extra': [invalid]}, home)

    def test_sync_batch_keeps_failures_isolated_between_agent_actions(self):
        with tempfile.TemporaryDirectory() as home:
            result = native.dispatch({'action': 'sync-batch', 'requests': [
                {'action': 'unknown-sync-action'}, {'action': 'status'},
            ]}, home)
            self.assertEqual(len(result['results']), 2)
            self.assertFalse(result['results'][0]['ok'])
            self.assertEqual(result['results'][0]['action'], 'unknown-sync-action')
            self.assertTrue(result['results'][1]['ok'])
            self.assertIn('codex', result['results'][1]['data'])

    def test_codex_apply_reapply_and_restore_parse_toml_and_use_custom_home(self):
        with tempfile.TemporaryDirectory() as home:
            custom = os.path.join(home, 'custom codex')
            file = os.path.join(custom, 'config.toml')
            original = b'''# preserve this comment
model_provider = 'Open.AI'
model = "old-model"
model_reasoning_effort = "high"
note = """multiline
[literal bracket]
"""
[model_providers."Open.AI"]
name = "original"
base_url = "https://example.invalid"
request_max_retries = 3
[model_providers.Other]
name = "keep"
'''
            native.atomic_write(file, original)
            template = type('Result', (), {'stdout': json.dumps({'models': [{'slug': 'template'}]})})()
            with patch.object(native.subprocess, 'run', return_value=template):
                request = {'action': 'apply', 'tool': 'codex', 'port': 3425, 'model': 'model/a', 'codexHome': custom}
                result = native.dispatch(request, home)
                parsed = native.toml.loads(native.read_bytes(file).decode())
                self.assertEqual(parsed['model_provider'], 'Open.AI')
                self.assertEqual(parsed['model'], 'model/a')
                self.assertEqual(parsed['model_reasoning_effort'], 'high')
                self.assertEqual(parsed['model_providers']['Other'], {'name': 'keep'})
                self.assertEqual(parsed['model_providers']['Open.AI']['request_max_retries'], 3)
                self.assertEqual(parsed['model_catalog_json'], os.path.join(os.path.realpath(custom), 'magpie-models.json'))
                native.dispatch(dict(request, model='model/b'), home)
                self.assertTrue(native.dispatch({'action': 'status', 'codexHome': custom}, home)['codex']['active'])
                self.assertFalse(native.dispatch({'action': 'status', 'codexHome': os.path.join(home, 'other')}, home)['codex']['active'])
                native.dispatch({'action': 'restore', 'tool': 'codex', 'codexHome': custom}, home)
            self.assertEqual(native.read_bytes(file), original)
            self.assertTrue(result['applied'])
            self.assertFalse(os.path.exists(os.path.join(home, '.codex/config.toml')))

    def test_forced_codex_restore_reverts_only_managed_fields(self):
        with tempfile.TemporaryDirectory() as home:
            file = Path(home) / '.codex/config.toml'
            original = b'''model_provider = "Open.AI"
model = "before"
model_reasoning_effort = "low"
[model_providers."Open.AI"]
name = "original"
base_url = "https://original.invalid"
request_max_retries = 3
[model_providers.Other]
name = "keep"
'''
            native.atomic_write(str(file), original)
            template = type('Result', (), {'stdout': json.dumps({'models': [{'slug': 'template'}]})})()
            with patch.object(native.subprocess, 'run', return_value=template):
                native.dispatch({'action': 'apply', 'tool': 'codex', 'port': 3425, 'model': 'magpie/model'}, home)
            current = native.read_bytes(str(file)).decode()
            current = native.toml.update(current, {
                ('model',): 'user-selected-model', ('model_reasoning_effort',): 'high',
                ('model_providers', 'Open.AI', 'name'): 'user-provider-name',
                ('model_providers', 'Open.AI', 'request_max_retries'): 9,
                ('profiles', 'work', 'model'): 'independent-model',
            })
            native.atomic_write(str(file), current.encode())
            with self.assertRaisesRegex(ValueError, 'changed after activation'):
                native.dispatch({'action': 'restore', 'tool': 'codex'}, home)
            restored = native.dispatch({'action': 'restore', 'tool': 'codex', 'force': True}, home)
            parsed = native.toml.loads(native.read_bytes(str(file)).decode())
            self.assertTrue(restored['preservedUserChanges'])
            self.assertEqual(parsed['model_provider'], 'Open.AI')
            self.assertEqual(parsed['model'], 'before')
            self.assertEqual(parsed['model_reasoning_effort'], 'high')
            self.assertEqual(parsed['model_providers']['Open.AI']['name'], 'original')
            self.assertEqual(parsed['model_providers']['Open.AI']['base_url'], 'https://original.invalid')
            self.assertEqual(parsed['model_providers']['Open.AI']['request_max_retries'], 9)
            self.assertEqual(parsed['model_providers']['Other']['name'], 'keep')
            self.assertEqual(parsed['profiles']['work']['model'], 'independent-model')

    def test_forced_codex_restore_keeps_comment_only_user_config(self):
        with tempfile.TemporaryDirectory() as home:
            file = Path(home) / '.codex/config.toml'
            template = type('Result', (), {'stdout': json.dumps({'models': [{'slug': 'template'}]})})()
            with patch.object(native.subprocess, 'run', return_value=template):
                native.dispatch({'action': 'apply', 'tool': 'codex', 'port': 3425, 'model': 'magpie/model'}, home)
            note = b'# Keep this local Codex note.\n'
            native.atomic_write(str(file), note)

            result = native.dispatch({'action': 'restore', 'tool': 'codex', 'force': True}, home)

            self.assertTrue(result['preservedUserChanges'])
            self.assertEqual(native.read_bytes(str(file)), note)

    def test_forced_claude_restore_preserves_unmanaged_fields_and_restores_managed_values(self):
        with tempfile.TemporaryDirectory() as home:
            file = Path(home) / '.claude/settings.json'
            original = {
                'model': 'claude-user-choice',
                'env': {'ANTHROPIC_API_KEY': 'original-key', 'USER_SETTING': 'before'},
                'permissions': {'defaultMode': 'acceptEdits', 'allow': ['Read']},
                'modelSettings': {
                    'magpie/a': {'autoCompactWindow': 111111, 'effort': 'max'},
                    'magpie/b': {'effort': 'low'},
                    'native/model': {'autoCompactWindow': 555555, 'userValue': True},
                },
            }
            native.atomic_write(str(file), json.dumps(original).encode())
            request = {'action': 'apply', 'tool': 'claude', 'port': 3425, 'model': 'magpie/selected',
                'windows': {'magpie/a': 300000, 'magpie/b': 400000}, 'contextWindow': 500000}
            native.dispatch(request, home)
            current = native.load_json(native.read_bytes(str(file)))
            current['model'] = 'user-model-choice'
            current['env']['USER_SETTING'] = 'keep-after-connection'
            current['env']['ANTHROPIC_BASE_URL'] = 'https://user-edited.invalid'
            current['permissions']['defaultMode'] = 'bypassPermissions'
            current['permissions']['allow'].append('Write')
            current['modelSettings']['magpie/a']['effort'] = 'medium'
            current['modelSettings']['magpie/b']['custom'] = 'keep'
            native.atomic_write(str(file), json.dumps(current).encode())
            with self.assertRaisesRegex(ValueError, 'changed after activation'):
                native.dispatch({'action': 'restore', 'tool': 'claude'}, home)
            restored = native.dispatch({'action': 'restore', 'tool': 'claude', 'force': True}, home)
            result = native.load_json(native.read_bytes(str(file)))
            self.assertTrue(restored['preservedUserChanges'])
            self.assertEqual(result['model'], 'claude-user-choice')
            self.assertEqual(result['env']['ANTHROPIC_API_KEY'], 'original-key')
            self.assertNotIn('ANTHROPIC_BASE_URL', result['env'])
            self.assertEqual(result['env']['USER_SETTING'], 'keep-after-connection')
            self.assertEqual(result['permissions'], {'defaultMode': 'acceptEdits', 'allow': ['Read', 'Write']})
            self.assertEqual(result['modelSettings']['magpie/a'], {'autoCompactWindow': 111111, 'effort': 'medium'})
            self.assertEqual(result['modelSettings']['magpie/b'], {'custom': 'keep', 'effort': 'low'})
            self.assertEqual(result['modelSettings']['native/model'], original['modelSettings']['native/model'])

    def test_legacy_claude_permission_record_migrates_from_original_backup(self):
        with tempfile.TemporaryDirectory() as home:
            file = os.path.join(home, '.claude/settings.json')
            original = {'permissions': {'defaultMode': 'acceptEdits', 'allow': ['Read']}}
            native.atomic_write(file, json.dumps(original).encode())
            request = {'action': 'apply', 'tool': 'claude', 'port': 3425, 'model': 'model/a', 'bypass': True}
            native.dispatch(request, home)
            record_path = os.path.join(home, '.config/magpie-panel/native/claude.json')
            record = native.load_json(native.read_bytes(record_path))
            record.pop('originalDefaultMode')
            record.pop('bypassApplied')
            native.atomic_write(record_path, json.dumps(record).encode())
            native.dispatch(dict(request, bypass=False, force=True), home)
            self.assertEqual(native.load_json(native.read_bytes(file))['permissions'], original['permissions'])
            # Changing Codex home must not create a second Claude original snapshot.
            status = native.dispatch({'action': 'status', 'codexHome': os.path.join(home, 'other')}, home)
            self.assertTrue(status['claude']['active'])

    def test_authoritative_catalog_removes_models_and_does_not_rewrite_unchanged_files(self):
        with tempfile.TemporaryDirectory() as home:
            file = os.path.join(home, '.codex/config.toml')
            native.atomic_write(file, b'model_provider="OpenAI"\n[model_providers.OpenAI]\nname="old"\n')
            template = type('Result', (), {'stdout': json.dumps({'models': [{'slug': 'template'}]})})()
            with patch.object(native.subprocess, 'run', return_value=template):
                native.dispatch({'action': 'apply', 'tool': 'codex', 'port': 3425, 'model': 'old-model'}, home)
                request = {'action': 'catalog', 'model': 'new-model', 'extra': ['new-model'], 'authoritative': True,
                           'updateModel': True}
                native.dispatch(request, home)
                catalog = Path(home) / '.codex/magpie-models.json'
                self.assertEqual([item['slug'] for item in json.loads(catalog.read_text())['models']], ['new-model'])
                self.assertEqual(native.toml.loads(Path(file).read_text())['model'], 'new-model')
                before = {path.name: (path.read_bytes(), path.stat().st_mtime_ns) for path in catalog.parent.iterdir()}
                native.dispatch(request, home)
                self.assertEqual(before, {path.name: (path.read_bytes(), path.stat().st_mtime_ns) for path in catalog.parent.iterdir()})
                native.dispatch(dict(request, extra=[]), home)
                self.assertEqual(json.loads(catalog.read_text())['models'], [])
                Path(file).write_bytes(Path(file).read_bytes() + b'# user edit\n')
                before = Path(file).read_bytes()
                self.assertTrue(native.dispatch(request, home)['changed'])
                self.assertEqual(Path(file).read_bytes(), before)
                self.assertTrue(native.dispatch({'action': 'status'}, home)['codex']['changed'])
                with self.assertRaisesRegex(ValueError, 'changed after activation'):
                    native.dispatch({'action': 'restore', 'tool': 'codex'}, home)

    def test_catalog_preserves_model_edits_config_bytes_backups_and_restore_baseline(self):
        for legacy in (False, True):
            with self.subTest(legacy=legacy), tempfile.TemporaryDirectory() as home:
                custom = os.path.join(home, 'custom codex')
                file = os.path.join(custom, 'config.toml')
                native.atomic_write(file, b'model_provider="Original.Provider"\nmodel="original"\n')
                proc = type('Result', (), {'stdout': json.dumps({'models': [{'slug': 'template'}]})})()
                request = {'action': 'apply', 'tool': 'codex', 'model': 'old', 'port': 3425, 'codexHome': custom}
                with patch.object(native.subprocess, 'run', return_value=proc):
                    native.dispatch(request, home)
                    state = native.state_directory(home, 'codex', os.path.realpath(custom))
                    record_file = os.path.join(state, 'codex.json')
                    if legacy:
                        record = native.load_json(native.read_bytes(record_file))
                        record.pop('managedHash')
                        native.atomic_write(record_file, json.dumps(record).encode())
                    edited = native.toml.update(native.read_bytes(file).decode(), {
                        ('model',): 'user-choice', ('model_reasoning_effort',): 'high',
                        ('plugins', 'sample', 'enabled'): True})
                    # Formatting and inline comments on managed fields must survive too.
                    edited = edited.replace('name = "magpie"', "name = 'magpie' # keep comment")
                    native.atomic_write(file, edited.encode())
                    tracked = [file, record_file, os.path.join(state, 'codex.original.bak')]
                    before = {p: (Path(p).read_bytes(), Path(p).stat().st_mtime_ns) for p in tracked}
                    result = native.dispatch({'action': 'catalog', 'activeOnly': True, 'model': 'cached-model',
                        'extra': ['new'], 'authoritative': True, 'codexHome': custom}, home)
                    self.assertTrue(result['changed'])
                    self.assertEqual(result['native']['model'], 'user-choice')
                    self.assertTrue(result['native']['changed'])
                    self.assertFalse(result['native']['conflict'])
                    self.assertFalse(result['native']['canRestore'])
                    self.assertEqual(before, {p: (Path(p).read_bytes(), Path(p).stat().st_mtime_ns) for p in tracked})
                    self.assertFalse(Path(file + '.magpie-panel.bak').exists())
                    self.assertEqual([m['slug'] for m in json.loads(Path(result['catalog']).read_text())['models']], ['new'])
                    with self.assertRaisesRegex(ValueError, 'changed after activation'):
                        native.dispatch({'action': 'restore', 'tool': 'codex', 'codexHome': custom}, home)

    def test_catalog_rejects_managed_integration_edits_before_writing(self):
        edits = [{('model_provider',): 'other'}, {('model_catalog_json',): '/other/catalog.json'},
                 {('model_providers', 'OpenAI', 'base_url'): 'https://other.invalid'},
                 {('model_providers', 'OpenAI', 'env_key'): 'OTHER_KEY'},
                 {('model_providers', 'OpenAI', 'wire_api'): 'chat'},
                 {('model_providers', 'OpenAI', 'requires_openai_auth'): True}]
        for changes in edits:
            with self.subTest(changes=changes), tempfile.TemporaryDirectory() as home:
                proc = type('Result', (), {'stdout': json.dumps({'models': [{'slug': 'template'}]})})()
                with patch.object(native.subprocess, 'run', return_value=proc):
                    result = native.dispatch({'action': 'apply', 'tool': 'codex', 'model': 'old', 'port': 3425}, home)
                file = Path(result['file'])
                file.write_text(native.toml.update(file.read_text(), changes))
                catalog = file.parent / 'magpie-models.json'
                before = catalog.read_bytes()
                with patch.object(native.subprocess, 'run', side_effect=AssertionError('must validate first')):
                    with self.assertRaisesRegex(ValueError, 'changed after activation'):
                        native.dispatch({'action': 'catalog', 'model': 'new'}, home)
                self.assertEqual(catalog.read_bytes(), before)

    def test_inactive_catalog_sync_does_not_create_a_catalog_or_require_a_model(self):
        with tempfile.TemporaryDirectory() as home:
            with patch.object(native.subprocess, 'run', side_effect=AssertionError('inactive')):
                result = native.dispatch({'action': 'catalog', 'activeOnly': True}, home)
            self.assertTrue(result['skipped'])
            self.assertFalse(result['native']['active'])
            self.assertFalse((Path(home) / '.codex').exists())

    def test_legacy_catalog_conflict_guard_rejects_a_corrupt_original_backup(self):
        with tempfile.TemporaryDirectory() as home:
            file = Path(home) / '.codex/config.toml'
            native.atomic_write(str(file), b'model="before"\n')
            proc = type('Result', (), {'stdout': json.dumps({'models': [{'slug': 'template'}]})})()
            with patch.object(native.subprocess, 'run', return_value=proc):
                result = native.dispatch({'action': 'apply', 'tool': 'codex', 'model': 'first', 'port': 3425}, home)
            record_file = Path(home) / '.config/magpie-panel/native/codex.json'
            record = json.loads(record_file.read_text())
            record.pop('managedHash')
            record_file.write_text(json.dumps(record))
            file.write_text(native.toml.update(file.read_text(), {('model',): 'user-choice'}))
            Path(result['backup']).write_bytes(b'model="altered-original"\n')
            before = {p: p.read_bytes() for p in [file, record_file, file.parent / 'magpie-models.json']}
            with patch.object(native.subprocess, 'run', side_effect=AssertionError('must validate first')):
                with self.assertRaisesRegex(ValueError, 'changed after activation'):
                    native.dispatch({'action': 'catalog', 'model': 'new'}, home)
            self.assertEqual(before, {p: p.read_bytes() for p in before})

    def test_invalid_toml_does_not_write_catalog_or_native_state(self):
        with tempfile.TemporaryDirectory() as home:
            file = Path(home) / '.codex/config.toml'
            native.atomic_write(str(file), b'model = "SECRET" invalid\n')
            with patch.object(native.subprocess, 'run', side_effect=AssertionError('must validate first')):
                with self.assertRaisesRegex(ValueError, 'Invalid TOML'):
                    native.dispatch({'action': 'apply', 'tool': 'codex', 'port': 3425, 'model': 'new'}, home)
            self.assertEqual(file.read_bytes(), b'model = "SECRET" invalid\n')
            self.assertFalse((file.parent / 'magpie-models.json').exists())

    def test_claude_sets_per_model_compact_window(self):
        with tempfile.TemporaryDirectory() as home:
            settings = os.path.join(home, '.claude/settings.json')
            original = {'model': 'auto/claude-opus-5-5', 'env': {'ANTHROPIC_BASE_URL': 'http://127.0.0.1:3425'}}
            native.atomic_write(settings, json.dumps(original).encode())
            result = native.dispatch({'action': 'apply', 'tool': 'claude', 'port': 3425,
                'model': 'auto/claude-opus-5-5', 'contextWindow': 400000, 'bypass': True}, home)
            config = json.loads(native.read_bytes(settings))
            self.assertEqual(config['modelSettings']['auto/claude-opus-5-5']['autoCompactWindow'], 320000)
            self.assertEqual(config['permissions']['defaultMode'], 'bypassPermissions')
            self.assertEqual(config['model'], 'auto/claude-opus-5-5')
            self.assertNotIn('CLAUDE_CODE_MAX_OUTPUT_TOKENS', config['env'])
            self.assertNotIn('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', config['env'])
            self.assertNotIn('autoCompactWindow', config)
            self.assertTrue(result['applied'])

    def test_claude_preserves_user_output_and_compaction_preferences_across_sync(self):
        with tempfile.TemporaryDirectory() as home:
            file = Path(home) / '.claude/settings.json'
            key = 'CLAUDE_CODE_MAX_OUTPUT_TOKENS'
            original = {'env': {key: '96000', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC': '0'},
                        'modelSettings': {'m': {'autoCompactWindow': 221000}}, 'hooks': {'Stop': []}}
            native.atomic_write(file, json.dumps(original).encode())
            native.dispatch({'action': 'apply', 'tool': 'claude', 'port': 3425, 'model': 'm'}, home)
            sync = {'action': 'claude-catalog', 'extra': ['m'], 'contextWindow': 900000}
            self.assertFalse(native.dispatch(sync, home)['changed'])
            config = json.loads(file.read_bytes())
            self.assertEqual(config['modelSettings'], original['modelSettings'])
            self.assertEqual(config['hooks'], original['hooks'])
            self.assertEqual(config['env'][key], '96000')
            self.assertEqual(config['env']['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'], '0')
            config['env'][key] = '64000'
            config['modelSettings']['m']['autoCompactWindow'] = 234000
            native.atomic_write(file, json.dumps(config).encode())
            self.assertFalse(native.dispatch(sync, home)['changed'])
            native.dispatch({'action': 'restore', 'tool': 'claude', 'force': True}, home)
            restored = json.loads(file.read_bytes())
            self.assertEqual(restored['env'][key], '64000')
            self.assertEqual(restored['modelSettings']['m']['autoCompactWindow'], 234000)

    def test_claude_migrates_legacy_panel_limit_only_if_unchanged(self):
        for before, user_change, expected in [(None, None, None), ('96000', None, '96000'), (None, '65536', '65536')]:
            with self.subTest(before=before, user_change=user_change), tempfile.TemporaryDirectory() as home:
                file = Path(home) / '.claude/settings.json'
                key = 'CLAUDE_CODE_MAX_OUTPUT_TOKENS'
                if before:
                    native.atomic_write(file, json.dumps({'env': {key: before}}).encode())
                result = native.dispatch({'action': 'apply', 'tool': 'claude', 'port': 3425, 'model': 'm'}, home)
                state = Path(result['backup']).with_name('claude.json')
                record = json.loads(state.read_bytes())
                record.pop('nativeClaudeDefaults')
                config = json.loads(file.read_bytes())
                config['env'][key] = '32768'
                record['appliedHash'] = native.digest(json.dumps(config).encode())
                native.atomic_write(state, json.dumps(record).encode())
                if user_change:
                    config['env'][key] = user_change
                native.atomic_write(file, json.dumps(config).encode())
                sync = {'action': 'claude-catalog', 'extra': ['m']}
                native.dispatch(sync, home)
                self.assertEqual(json.loads(file.read_bytes())['env'].get(key), expected)
                self.assertFalse(native.dispatch(sync, home)['changed'])

    def test_claude_legacy_sync_restores_custom_windows_and_leaves_traffic_disabled_until_restore(self):
        with tempfile.TemporaryDirectory() as home:
            file = Path(home) / '.claude/settings.json'
            traffic = 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'
            original = {'modelSettings': {'m': {'autoCompactWindow': 165000}}, 'env': {traffic: '0'}}
            native.atomic_write(file, json.dumps(original).encode())
            result = native.dispatch({'action': 'apply', 'tool': 'claude', 'port': 3425, 'model': 'm'}, home)
            state = Path(result['backup']).with_name('claude.json')
            record = json.loads(state.read_bytes())
            record.pop('managedWindows')
            record.pop('nativeClaudeDefaults')
            config = json.loads(file.read_bytes())
            config['env'].update({traffic: '1', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS': '32768'})
            config['modelSettings']['m']['autoCompactWindow'] = 320000
            file.write_bytes(json.dumps(config).encode())
            record['appliedHash'] = native.digest(file.read_bytes())
            state.write_bytes(json.dumps(record).encode())
            request = {'action': 'claude-catalog', 'extra': ['m'], 'contextWindow': 900000}
            self.assertTrue(native.dispatch(request, home)['changed'])
            self.assertFalse(native.dispatch(request, home)['changed'])
            current = json.loads(file.read_bytes())
            self.assertEqual(current['env'][traffic], '1')
            self.assertEqual(current['modelSettings'], original['modelSettings'])
            file.write_bytes(json.dumps(dict(current, theme='dark')).encode())
            native.dispatch({'action': 'restore', 'tool': 'claude', 'force': True}, home)
            self.assertEqual(json.loads(file.read_bytes()), dict(original, theme='dark'))

    def test_claude_deleted_or_edited_windows_stay_user_controlled(self):
        with tempfile.TemporaryDirectory() as home:
            file = Path(home) / '.claude/settings.json'
            native.dispatch({'action': 'apply', 'tool': 'claude', 'port': 3425, 'model': 'm',
                             'windows': {'a': 200000, 'b': 400000}}, home)
            current = json.loads(file.read_bytes())
            del current['modelSettings']['m']
            current['modelSettings']['a']['autoCompactWindow'] = 123456
            file.write_bytes(json.dumps(current).encode())
            request = {'action': 'claude-catalog', 'extra': ['m', 'a', 'b'], 'windows': {'a': 800000, 'b': 900000}}
            self.assertTrue(native.dispatch(request, home)['changed'])
            self.assertFalse(native.dispatch(request, home)['changed'])
            self.assertEqual(json.loads(file.read_bytes())['modelSettings'],
                             {'a': {'autoCompactWindow': 123456}, 'b': {'autoCompactWindow': 820000}})
            native.dispatch({'action': 'restore', 'tool': 'claude', 'force': True}, home)
            self.assertEqual(json.loads(file.read_bytes()), {'modelSettings': {'a': {'autoCompactWindow': 123456}}})

    def test_claude_bypass_is_off_by_default(self):
        with tempfile.TemporaryDirectory() as home:
            settings = os.path.join(home, '.claude/settings.json')
            native.atomic_write(settings, json.dumps({'permissions': {'allow': ['Read']}}).encode())
            native.dispatch({'action': 'apply', 'tool': 'claude', 'port': 3425, 'model': 'auto/claude-opus-5-5'}, home)
            config = json.loads(native.read_bytes(settings))
            self.assertNotIn('defaultMode', config['permissions'])
            self.assertEqual(config['permissions']['allow'], ['Read'])
            self.assertEqual(config['env']['ANTHROPIC_BASE_URL'], 'http://127.0.0.1:3425')

    def test_codex_live_efforts_override_opencode_per_route_on_apply_and_sync(self):
        full = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
        route = 'codex/gpt-6.3-astra'
        other = 'other/gpt-6.3-astra'
        template = {'slug': 'gpt-6.3-astra', 'default_reasoning_level': 'medium',
                    'supported_reasoning_levels': [{'effort': x, 'description': 'hint ' + x} for x in full]}
        proc = type('Result', (), {'stdout': json.dumps({'models': [template]})})()
        with tempfile.TemporaryDirectory() as home, patch.object(native.subprocess, 'run', return_value=proc):
            request = {'action': 'apply', 'tool': 'codex', 'model': route, 'port': 3425,
                       'extra': [other, route, 'no-reasoning'],
                       'metadata': {route: {'variants': {x: {} for x in full[:5]}}},
                       'codexLevels': {route: full, other: ['high', 'high', 'max'], 'no-reasoning': []}}
            native.dispatch(request, home)
            path = Path(home) / '.codex/magpie-models.json'
            def read():
                return {m['slug']: m for m in json.loads(path.read_bytes())['models']}
            first = read()
            self.assertEqual(first[route]['supported_reasoning_levels'], template['supported_reasoning_levels'])
            self.assertEqual(first[route]['default_reasoning_level'], 'medium')
            self.assertEqual([x['effort'] for x in first[other]['supported_reasoning_levels']], ['high', 'max'])
            self.assertEqual(first[other]['default_reasoning_level'], 'high')
            self.assertEqual(first['no-reasoning']['supported_reasoning_levels'], [])
            self.assertIsNone(first['no-reasoning']['default_reasoning_level'])
            request.update(action='catalog', authoritative=True)
            self.assertFalse(native.dispatch(request, home)['changed'])
            request['codexLevels'][route] = full[:-1]
            self.assertTrue(native.dispatch(request, home)['changed'])
            self.assertEqual([x['effort'] for x in read()[route]['supported_reasoning_levels']], full[:-1])

    def test_codex_route_capabilities_keep_trusted_prompts_and_filter_foreign_fields(self):
        template = {'slug': 'known', 'base_instructions': 'bundled', 'model_messages': {'instructions': 'local'},
                    'context_window': 512000, 'max_context_window': 1000000, 'multi_agent_version': 'v2',
                    'supported_reasoning_levels': [{'effort': name} for name in ('high', 'ultra', 'persistent')],
                    'input_modalities': ['text', 'image'], 'additional_speed_tiers': ['fast'],
                    'service_tiers': [{'id': 'priority', 'name': 'Fast'}], 'experimental_supported_tools': ['clock']}
        proc = type('Result', (), {'stdout': json.dumps({'models': [template]})})()
        with tempfile.TemporaryDirectory() as home, patch.object(native.subprocess, 'run', return_value=proc):
            route = 'gw/known'
            caps = {'base_instructions': 'foreign', 'experimental_supported_tools': ['foreign'],
                    'model_messages': {'instructions': 'foreign'}, 'context_window': 800000,
                    'default_reasoning_level': 'ultra', 'input_modalities': ['text', 'audio'],
                    'service_tiers': [{'id': 'priority', 'name': 'Fast'}, {'id': 'ultrafast', 'name': 'Ultrafast'}],
                    'auto_compact_token_limit': 540000, 'supports_search_tool': False, 'supports_parallel_tool_calls': False}
            request = {'action': 'apply', 'tool': 'codex', 'port': 3425, 'model': route,
                       'extra': [route, 'other/known', 'gw/other'], 'codexCapabilities': {route: caps}}
            native.dispatch(request, home)
            file = Path(home) / '.codex/magpie-models.json'
            main, other, unrelated = json.loads(file.read_bytes())['models']
            self.assertNotIn('foreign', file.read_text())
            self.assertEqual(main['model_messages'], template['model_messages'])
            self.assertEqual(main['base_instructions'], 'bundled')
            self.assertEqual(main['default_reasoning_level'], 'ultra')
            self.assertEqual(main['input_modalities'], ['text'])
            self.assertEqual(main['context_window'], 800000)
            self.assertEqual(main['auto_compact_token_limit'], 540000)
            self.assertFalse(main['supports_search_tool'])
            self.assertFalse(main['supports_parallel_tool_calls'])
            self.assertEqual([t['id'] for t in main['service_tiers']], ['priority', 'ultrafast'])
            self.assertEqual(other['context_window'], 512000)
            self.assertEqual(other['additional_speed_tiers'], ['fast'])
            self.assertNotIn('model_messages', unrelated)
            self.assertNotIn('service_tiers', unrelated)
            request.update(action='catalog', authoritative=True)
            self.assertFalse(native.dispatch(request, home)['changed'])
            caps['service_tiers'] = []
            self.assertTrue(native.dispatch(request, home)['changed'])
            self.assertFalse(json.loads(file.read_bytes())['models'][0].get('additional_speed_tiers'))

    def test_running_legacy_panel_can_complete_only_an_exact_bundled_preset(self):
        base = ['low', 'medium', 'high', 'xhigh', 'max']
        full = base + ['ultra', 'persistent']
        variants = {x: {} for x in base}
        variants['high-fast'] = {'reasoningEffort': 'high'}
        for matched, live, expected in [(True, None, full), (False, None, base), (True, base, base)]:
            entry = {'supported_reasoning_levels': [{'effort': level} for level in full]}
            native.codex_reasoning(entry, variants, live, matched, set(full))
            self.assertEqual([item['effort'] for item in entry['supported_reasoning_levels']], expected)

    def test_codex_does_not_emit_advanced_efforts_unknown_to_the_installed_cli(self):
        entry = {'supported_reasoning_levels': [{'effort': 'max', 'description': 'Max'}]}
        native.codex_reasoning(entry, None, ['max', 'ultra', 'persistent'], True, {'max'})
        self.assertEqual([level['effort'] for level in entry['supported_reasoning_levels']], ['max'])

    def test_catalog_does_not_inherit_another_models_context_or_empty_reasoning_default(self):
        with tempfile.TemporaryDirectory() as home:
            template = {'models': [{'slug': 'gpt-6.1-sol', 'context_window': 400000,
                'supported_reasoning_levels': [{'effort': 'low'}, {'effort': 'high'}],
                'default_reasoning_level': 'low'}]}
            proc = type('Result', (), {'stdout': json.dumps(template)})()
            with patch.object(native.subprocess, 'run', return_value=proc):
                native.codex_catalog(home, 'gpt-6.1-sol', extra=['unknown/model'],
                    metadata={'gpt-6.1-sol': {'variants': {'high': {'reasoningEffort': 'high'}},
                                               'limit': {'context': 400000}}})
            with open(os.path.join(home, '.codex/magpie-models.json'), encoding='utf-8') as handle:
                models = {model['slug']: model for model in json.load(handle)['models']}
            primary, unknown = models['gpt-6.1-sol'], models['unknown/model']
            self.assertEqual(primary['context_window'], 400000)
            self.assertEqual([level['effort'] for level in primary['supported_reasoning_levels']], ['high'])
            self.assertEqual(primary['default_reasoning_level'], 'high')
            self.assertEqual(unknown['context_window'], 128000)
            self.assertEqual([level['effort'] for level in unknown['supported_reasoning_levels']], ['low', 'high'])
            self.assertEqual(unknown['default_reasoning_level'], 'low')

    def test_claude_force_connect_uses_requested_model_and_restores_original_permissions(self):
        with tempfile.TemporaryDirectory() as home:
            settings = os.path.join(home, '.claude/settings.json')
            native.atomic_write(settings, json.dumps({
                'model': 'claude-user-choice',
                'permissions': {'defaultMode': 'acceptEdits', 'allow': ['Read']},
            }).encode())
            native.dispatch({'action': 'apply', 'tool': 'claude', 'port': 3425,
                'model': 'magpie/model-a', 'bypass': True, 'force': True}, home)
            enabled = json.loads(native.read_bytes(settings))
            self.assertEqual(enabled['model'], 'magpie/model-a')
            self.assertEqual(enabled['permissions']['defaultMode'], 'bypassPermissions')
            native.dispatch({'action': 'apply', 'tool': 'claude', 'port': 3425,
                'model': 'magpie/model-b', 'bypass': False, 'force': True}, home)
            restored = json.loads(native.read_bytes(settings))
            self.assertEqual(restored['model'], 'magpie/model-b')
            self.assertEqual(restored['permissions']['defaultMode'], 'acceptEdits')
            self.assertEqual(restored['permissions']['allow'], ['Read'])

    def test_claude_does_not_remove_a_bypass_mode_the_user_already_had(self):
        with tempfile.TemporaryDirectory() as home:
            settings = os.path.join(home, '.claude/settings.json')
            native.atomic_write(settings, json.dumps({
                'permissions': {'defaultMode': 'bypassPermissions'},
            }).encode())
            native.dispatch({'action': 'apply', 'tool': 'claude', 'port': 3425,
                'model': 'magpie/model', 'bypass': False, 'force': True}, home)
            config = json.loads(native.read_bytes(settings))
            self.assertEqual(config['permissions']['defaultMode'], 'bypassPermissions')

    def test_sync_preserves_provider_history_and_registers_live_models(self):
        with tempfile.TemporaryDirectory() as home:
            config = os.path.join(home, '.codex/config.toml')
            original = b'model_provider = "OpenAI"\nmodel = "codex/gpt-6.1-sol"\nmodel_reasoning_effort = "max"\n[model_providers.OpenAI]\nname = "OpenAI"\nbase_url = "http://127.0.0.1:3425/v1"\n'
            native.atomic_write(config, original)
            record = os.path.join(home, '.config/magpie-panel/native/codex.json')
            native.atomic_write(record, json.dumps({'active': True, 'appliedHash': native.digest(original)}).encode())
            template = {'models': [{'slug': 'gpt-6.1-sol', 'model_messages': {'instructions': 'unrelated'}, 'service_tiers': ['fast']}]}
            proc = type('Result', (), {'stdout': json.dumps(template)})()
            with patch.object(native.subprocess, 'run', return_value=proc):
                result = native.dispatch({'action': 'catalog', 'model': 'codex/gpt-6.1-sol',
                    'extra': ['workbuddy-ai/deepseek-v4.1-flash'],
                    'metadata': {'workbuddy-ai/deepseek-v4.1-flash': {'variants': {'high': {'reasoningEffort': 'high'}}}}}, home)
            content = native.read_bytes(config).decode()
            self.assertIn('model_provider = "OpenAI"', content)
            self.assertIn('model_reasoning_effort = "max"', content)
            self.assertIn('name = "magpie"', content)
            self.assertIn(json.dumps(result['catalog']), content)
            self.assertTrue(os.path.isabs(result['catalog']))
            with open(result['catalog'], encoding='utf-8') as handle:
                models = json.load(handle)['models']
            model = next(m for m in models if m['slug'].startswith('workbuddy'))
            self.assertEqual([x['effort'] for x in model['supported_reasoning_levels']], ['high'])
            self.assertNotIn('model_messages', model)
            self.assertNotIn('service_tiers', model)
            self.assertFalse(Path(config + '.magpie-panel.bak').exists())

    def test_claude_picker_edits_survive_catalog_sync_but_gateway_conflicts_stop_writes(self):
        with tempfile.TemporaryDirectory() as home:
            native.dispatch({'action': 'apply', 'tool': 'claude', 'port': 3425, 'model': 'old', 'bypass': True}, home)
            file = Path(home) / '.claude/settings.json'
            config = json.loads(file.read_bytes())
            config.update(model='anthropic/magpie-1461116800', theme='dark', permissions={'defaultMode': 'plan'})
            file.write_bytes(json.dumps(config).encode())
            request = {'action': 'claude-catalog', 'extra': ['new'], 'model': 'new'}
            result = native.dispatch(request, home)
            self.assertFalse(result['native']['conflict'])
            self.assertFalse(result['native']['canRestore'])
            merged = json.loads(file.read_bytes())
            self.assertEqual(merged['env']['ANTHROPIC_MODEL'], 'new')
            for field in ('model', 'theme', 'permissions'):
                self.assertEqual(merged[field], config[field])
            self.assertFalse(native.dispatch(request, home)['changed'])
            for key in ('ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'):
                edited = dict(merged, env=dict(merged['env'], **{key: 'custom'}))
                before = json.dumps(edited).encode()
                file.write_bytes(before)
                self.assertTrue(native.dispatch({'action': 'status'}, home)['claude']['conflict'])
                with self.assertRaisesRegex(ValueError, 'changed after activation'):
                    native.dispatch(request, home)
                self.assertEqual(file.read_bytes(), before)

    def test_claude_catalog_sync_updates_models_without_creating_bak(self):
        with tempfile.TemporaryDirectory() as home:
            native.dispatch({
                'action': 'apply', 'tool': 'claude', 'port': 3425, 'model': 'claude-old',
                'windows': {'claude-old': 200000},
            }, home)
            cfg = Path(home) / '.claude' / 'settings.json'
            self.assertFalse(Path(str(cfg) + '.magpie-panel.bak').exists())
            synced = native.dispatch({
                'action': 'claude-catalog', 'model': 'claude-new',
                'extra': ['claude-new'],
                'windows': {'claude-new': 500000},
                'metadata': {'claude-new': {'limit': {'context': 500000}}},
            }, home)
            self.assertTrue(synced['changed'])
            self.assertEqual(synced['model'], 'claude-new')
            data = json.loads(cfg.read_text(encoding='utf-8'))
            self.assertEqual(data['model'], 'claude-new')
            self.assertEqual(data['env']['ANTHROPIC_MODEL'], 'claude-new')
            self.assertIn('claude-new', data['modelSettings'])
            self.assertFalse(Path(str(cfg) + '.magpie-panel.bak').exists())
            # No-op sync
            noop = native.dispatch({
                'action': 'claude-catalog', 'model': 'claude-new',
                'extra': ['claude-new'],
                'windows': {'claude-new': 500000},
                'metadata': {'claude-new': {'limit': {'context': 500000}}},
            }, home)
            self.assertFalse(noop['changed'])


CLOUD_ROOT = 'https://magpie.invalid/gateway'
CLOUD_KEY = 'test-only-cloud-gateway-key'
cloud_spec = importlib.util.spec_from_file_location(
    'cloud_direct', Path(__file__).resolve().parent / 'tools' / 'cloud-direct.py')
cloud = importlib.util.module_from_spec(cloud_spec)
cloud_spec.loader.exec_module(cloud)


class CloudResponse(io.BytesIO):
    def getcode(self):
        return 200


class CloudCatalogOpener:
    def __init__(self, case, pages, auth='bearer'):
        self.case = case
        self.pages = pages
        self.auth = auth
        self.requests = []

    def open(self, request, timeout):
        url = urlsplit(request.full_url)
        self.case.assertEqual(request.get_method(), 'GET')
        self.case.assertEqual(url._replace(query='').geturl(), CLOUD_ROOT + '/v1/models')
        headers = {key.lower(): value for key, value in request.header_items()}
        self.case.assertEqual(headers.get('authorization'), 'Bearer ' + CLOUD_KEY)
        self.case.assertNotIn('x-api-key', headers)
        params = parse_qs(url.query)
        if 'client_version' in params:
            self.case.assertEqual(params['client_version'], [cloud.CODEX_VERSION])
            self.case.assertEqual(headers['user-agent'], 'codex_cli_rs/' + cloud.CODEX_VERSION)
            self.case.assertNotIn('anthropic-version', headers)
            kind = 'codex'
        elif 'anthropic-version' in headers:
            self.case.assertEqual(headers['anthropic-version'], '2023-06-01')
            kind = 'anthropic'
        else:
            kind = 'generic'
        page = (kind, params.get('after_id', [None])[0])
        self.requests.append(page)
        self.case.assertIn(page, self.pages)
        payload = self.pages[page]
        if isinstance(payload, int):
            # Some gateways reflect the rejected header in their error response.
            raise urllib.error.HTTPError(request.full_url, payload, 'Rejected ' + CLOUD_KEY, {},
                                         io.BytesIO(CLOUD_KEY.encode('utf-8')))
        return CloudResponse(json.dumps(payload).encode('utf-8'))


class CloudDirectCatalogTests(unittest.TestCase):
    def test_legacy_auth_preference_is_normalized_to_bearer(self):
        headers = cloud.auth_headers(CLOUD_KEY, 'apiKey')
        self.assertEqual(headers['Authorization'], 'Bearer ' + CLOUD_KEY)
        self.assertNotIn('x-api-key', headers)

    def test_merges_and_deduplicates_both_paginated_catalogs(self):
        opener = CloudCatalogOpener(self, {
            ('generic', None): {'data': ['gemini-pro', {'slug': 'openai/gpt-cloud',
                'display_name': 'Original name', 'description': 'Kept description'}, None, 'bad model'],
                'has_more': True, 'last_id': 'page +/2'},
            ('generic', 'page +/2'): {'models': [{'id': 'gemini-pro', 'name': 'Late duplicate'},
                {'name': 'adapter/custom'}]},
            ('anthropic', None): {'data': [{'id': 'openai/gpt-cloud', 'display_name': 'Gateway name',
                'description': None}, {'id': 'claude/sonnet'}], 'has_more': True, 'after_id': 'claude/sonnet'},
            ('anthropic', 'claude/sonnet'): {'data': [{'id': 'claude/opus', 'display_name': 'Claude Opus'},
                {'id': 'claude/sonnet'}]},
            ('codex', None): 404,
        }, auth='apiKey')
        with patch.object(cloud.urllib.request, 'build_opener', return_value=opener):
            catalog = cloud.catalog_from_cloud(CLOUD_ROOT, CLOUD_KEY, 'apiKey')
        self.assertEqual(opener.requests, [
            ('generic', None), ('generic', 'page +/2'),
            ('anthropic', None), ('anthropic', 'claude/sonnet'), ('codex', None),
        ])
        self.assertEqual(catalog['models'], ['adapter/custom', 'claude/opus', 'claude/sonnet',
                                             'gemini-pro', 'openai/gpt-cloud'])
        self.assertEqual(catalog['claudeModels'], [
            {'id': 'adapter/custom', 'display_name': 'adapter/custom'},
            {'id': 'claude/opus', 'display_name': 'Claude Opus'},
            {'id': 'claude/sonnet', 'display_name': 'claude/sonnet'},
            {'id': 'gemini-pro', 'display_name': 'gemini-pro'},
            {'id': 'openai/gpt-cloud', 'display_name': 'Gateway name', 'description': 'Kept description'},
        ])

    def test_repeated_cursor_rejects_an_incomplete_generic_catalog(self):
        opener = CloudCatalogOpener(self, {
            ('generic', None): {'data': ['gpt-cloud'], 'has_more': True, 'last_id': 'repeat'},
            ('generic', 'repeat'): {'data': ['claude-cloud'], 'has_more': True, 'last_id': 'repeat'},
        })
        with patch.object(cloud.urllib.request, 'build_opener', return_value=opener):
            with self.assertRaisesRegex(ValueError, 'invalid model pagination cursor'):
                cloud.catalog_from_cloud(CLOUD_ROOT, CLOUD_KEY, 'bearer')
        self.assertEqual(opener.requests, [('generic', None), ('generic', 'repeat')])

    def test_codex_versioned_subset_enriches_only_exact_or_unambiguous_matches(self):
        opener = CloudCatalogOpener(self, {
            ('generic', None): {'data': ['north/ambiguous', 'south/ambiguous', 'claude-cloud',
                                         'openai/gpt-cloud', 'gpt-exact']},
            ('anthropic', None): 404,
            ('codex', None): {'models': [
                {'slug': 'gpt-cloud', 'supported_reasoning_levels': [
                    {'effort': 'high'}, 'ultra', 'persistent', 'high'],
                 'default_reasoning_level': 'ultra', 'context_window': 400000,
                 'max_output_tokens': 32000, 'supports_reasoning_effort_updates': True,
                 'service_tiers': [{'id': 'priority', 'name': 'Priority'}],
                 'base_instructions': 'Remote instructions should never reach the client'},
                {'id': 'gpt-exact', 'reasoning_levels': ['medium'], 'max_context_window': 200000},
                {'slug': 'ambiguous', 'context_window': 9000},
                {'slug': 'versioned-only', 'reasoning_levels': ['ultra']},
            ]},
        })
        with patch.object(cloud.urllib.request, 'build_opener', return_value=opener):
            catalog = cloud.catalog_from_cloud(CLOUD_ROOT + '/v1', CLOUD_KEY, 'bearer')
        self.assertEqual(catalog['models'], ['claude-cloud', 'gpt-exact', 'north/ambiguous',
                                             'openai/gpt-cloud', 'south/ambiguous'])
        levels = ['high', 'ultra', 'persistent']
        self.assertEqual(catalog['codexLevels'], {'openai/gpt-cloud': levels, 'gpt-exact': ['medium']})
        self.assertEqual(catalog['metadata']['openai/gpt-cloud'], {
            'limit': {'context': 400000, 'output': 32000},
            'variants': {level: {'reasoningEffort': level} for level in levels},
        })
        self.assertEqual(catalog['metadata']['gpt-exact']['limit'], {'context': 200000})
        capabilities = catalog['codexCapabilities']['openai/gpt-cloud']
        self.assertEqual(capabilities['context_window'], 400000)
        self.assertEqual(capabilities['default_reasoning_level'], 'ultra')
        self.assertTrue(capabilities['supports_reasoning_effort_updates'])
        self.assertEqual(capabilities['service_tiers'][0]['id'], 'priority')
        self.assertEqual(capabilities['service_tiers'][0]['name'], 'Priority')
        self.assertEqual(set(catalog['metadata']), {'gpt-exact', 'openai/gpt-cloud'})
        self.assertEqual([model['id'] for model in catalog['claudeModels']], catalog['models'])


class CloudDirectConfigurationTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.home = Path(directory.name).resolve()
        env = patch.dict(os.environ, {'CODEX_HOME': '', 'SHELL': ''})
        env.start()
        self.addCleanup(env.stop)
        cli = patch.object(native.subprocess, 'run', side_effect=self.fake_cli)
        cli.start()
        self.addCleanup(cli.stop)

    def fake_cli(self, command, **kwargs):
        if 'codex debug models --bundled' in command[2]:
            model = {'slug': 'gpt-cloud', 'supported_reasoning_levels': [
                {'effort': level} for level in ('high', 'ultra', 'persistent')]}
            return SimpleNamespace(stdout=json.dumps({'models': [model]}))
        if 'agy --help' in command[2]:
            return SimpleNamespace(stdout='--settings', stderr='', returncode=0)
        self.fail('unexpected external command: ' + command[0])

    def write(self, name, data):
        file = self.home / name
        native.atomic_write(file, data)
        return file

    def read_json(self, name):
        return json.loads((self.home / name).read_bytes())

    def setup_t3_cloud_bridge(self, original=None):
        """Create the project-managed T3 bridge fixture used by cloud direct."""
        binary = self.home / '.t3/tools/antigravity-magpie/bin/agy'
        binary.parent.mkdir(parents=True, exist_ok=True)
        binary.write_bytes(b'#!/bin/sh\n')
        binary.chmod(0o700)
        settings = {
            'providerInstances': {
                'antigravity': {
                    'driver': 'antigravity',
                    'enabled': True,
                    'config': {'binaryPath': str(binary)},
                },
            },
        }
        self.write('.t3/userdata/settings.json', json.dumps(settings).encode())
        original = original or {'baseUrl': 'https://original.invalid', 'apiKey': 'original-key', 'auth': 'bearer'}
        self.write('.t3/userdata/antigravity-magpie-cloud.json', json.dumps(original).encode())
        return original

    def opener(self, extra=()):
        return CloudCatalogOpener(self, {
            ('generic', None): {'data': ['openai/gpt-cloud', 'gemini-pro', *extra]},
            ('anthropic', None): {'data': [{'id': 'claude-cloud', 'display_name': 'Claude Cloud'}]},
            ('codex', None): {'models': [{'slug': 'gpt-cloud',
                'supported_reasoning_levels': ['high', 'ultra', 'persistent']}]},
        })

    def call(self, opener=None, **settings):
        request = {'home': str(self.home), **settings}
        if request.get('operation') != 'restore':
            request = {'baseUrl': CLOUD_ROOT + '/v1/', 'apiKey': CLOUD_KEY, 'auth': 'bearer', **request}
        stdout, stderr = io.StringIO(), io.StringIO()
        build_opener = (Mock(return_value=opener) if opener is not None else
                        Mock(side_effect=AssertionError('unexpected model catalog request')))
        with patch.object(cloud.urllib.request, 'build_opener', build_opener), \
                patch('sys.stdin', io.StringIO(json.dumps(request))), \
                redirect_stdout(stdout), redirect_stderr(stderr):
            cloud.main()
        self.assertNotIn(CLOUD_KEY, stdout.getvalue())
        self.assertEqual(stderr.getvalue(), '')
        if opener is None:
            build_opener.assert_not_called()
        return json.loads(stdout.getvalue())

    def test_missing_home_uses_remote_user_home_for_t3_bridge_checks(self):
        opener = self.opener()
        with patch.object(cloud.os.path, 'expanduser', return_value=str(self.home)):
            result = self.call(opener, tools=['agy'])
        self.assertTrue(result['ok'], result)
        self.assertTrue(result['data']['success'], result)
        self.assertEqual(result['data']['results'][0]['tool'], 'agy')
        self.assertFalse(result['data']['results'][0]['data']['t3Bridge']['managed'])

    def test_all_agents_receive_one_complete_catalog_and_keep_fixed_original_snapshots(self):
        originals = {
            '.codex/config.toml': b'# Original Codex\nmodel = "native-codex"\n',
            '.claude/settings.json': b'{"model":"native-claude","theme":"dark"}\n',
            '.gemini/config/config.json': b'{"theme":"original-agy"}\n',
            '.bashrc': b'# Original shell profile\n',
        }
        for name, raw in originals.items():
            self.write(name, raw)
        user_model = {'slug': 'user/custom', 'name': 'User Custom'}
        self.write('.t3/caches/claudeAgent.json', json.dumps({'models': [user_model]}).encode('utf-8'))
        opener = self.opener()
        first = self.call(opener)
        self.assertTrue(first['ok'], first)
        self.assertTrue(first['data']['success'], first)
        self.assertEqual(first['data']['modelCount'], 3)
        self.assertEqual(opener.requests, [('generic', None), ('anthropic', None), ('codex', None)])
        models = ['claude-cloud', 'gemini-pro', 'openai/gpt-cloud']

        codex = native.toml.loads((self.home / '.codex/config.toml').read_text(encoding='utf-8'))
        provider = codex['model_providers'][codex['model_provider']]
        self.assertEqual(provider['base_url'], CLOUD_ROOT + '/v1')
        self.assertEqual(provider['experimental_bearer_token'], CLOUD_KEY)
        codex_catalog = self.read_json('.codex/magpie-cloud-models.json')['models']
        self.assertEqual([model['slug'] for model in codex_catalog], models)
        self.assertEqual([level['effort'] for level in codex_catalog[-1]['supported_reasoning_levels']],
                         ['high', 'ultra', 'persistent'])
        claude_env = self.read_json('.claude/settings.json')['env']
        self.assertEqual(claude_env['ANTHROPIC_BASE_URL'], CLOUD_ROOT)
        self.assertEqual(claude_env['ANTHROPIC_AUTH_TOKEN'], CLOUD_KEY)
        claude_models = self.read_json('.claude/cache/gateway-models.json')['models']
        self.assertEqual([model['id'] for model in claude_models], models)
        t3_models = self.read_json('.t3/caches/claudeAgent.json')['models']
        self.assertIn(user_model, t3_models)
        self.assertEqual({model['slug'] for model in t3_models}, {*models, user_model['slug']})
        agy = self.read_json('.gemini/antigravity-cli/magpie-ssh-settings.json')
        self.assertEqual(agy['gateway'], {'baseUrl': CLOUD_ROOT, 'apiKey': CLOUD_KEY})
        self.assertEqual({model['modelName'] for model in agy['customModelsConfig']['customModels'].values()},
                         set(models))
        gateway = self.read_json('.gemini/config/config.json')['gateway']
        self.assertEqual(gateway['baseUrl'], CLOUD_ROOT)
        self.assertEqual([model['id'] for model in gateway['models']], models)

        def backups():
            return {file: file.read_bytes() for file in self.home.rglob('*.bak')}

        before = backups()
        for raw in originals.values():
            self.assertEqual(list(before.values()).count(raw), 1)
        self.assertTrue(all(file.name.endswith('.original.bak') for file in before))
        updated = self.call(self.opener(extra=['adapter/new-model']))
        self.assertTrue(updated['ok'], updated)
        self.assertTrue(updated['data']['success'], updated)
        self.assertEqual(updated['data']['modelCount'], 4)
        self.assertEqual(backups(), before)
        self.assertEqual([item['id'] for item in self.read_json('.claude/cache/gateway-models.json')['models']],
                         ['adapter/new-model', *models])
        refreshed = self.read_json('.gemini/antigravity-cli/magpie-ssh-settings.json')
        self.assertIn('magpie/adapter/new-model', refreshed['customModelsConfig']['customModels'])

        restored = self.call(operation='restore')
        self.assertTrue(restored['ok'], restored)
        self.assertTrue(restored['data']['success'], restored)
        self.assertTrue(all(item['data']['restored'] for item in restored['data']['results']))
        for name, raw in originals.items():
            self.assertEqual((self.home / name).read_bytes(), raw)
        self.assertFalse((self.home / '.gemini/antigravity-cli/magpie-ssh-settings.json').exists())
        self.assertTrue(set(backups()).issubset(before))

    def test_cloud_catalog_refresh_preserves_live_agent_choices_and_replaces_removed_models(self):
        tools = ['codex', 'claude']
        extra = ['vendor/gpt-custom', 'vendor/claude-custom']
        self.assertTrue(self.call(self.opener(extra=extra), tools=tools)['data']['success'])
        codex = self.home / '.codex/config.toml'
        codex.write_bytes(native.toml.update(codex.read_text(), {('model',): extra[0]}).encode())
        claude = self.read_json('.claude/settings.json')
        claude['model'] = claude['env']['ANTHROPIC_MODEL'] = extra[1]
        self.write('.claude/settings.json', json.dumps(claude).encode())
        refreshed = self.call(self.opener(extra=extra + ['added/model']), tools=tools)
        self.assertTrue(refreshed['data']['success'], refreshed)
        self.assertEqual(native.toml.loads(codex.read_text())['model'], extra[0])
        self.assertEqual(self.read_json('.claude/settings.json')['model'], extra[1])
        removed = self.call(self.opener(), tools=tools)
        self.assertTrue(removed['data']['success'], removed)
        self.assertEqual(native.toml.loads(codex.read_text())['model'], 'openai/gpt-cloud')
        self.assertEqual(self.read_json('.claude/settings.json')['model'], 'claude-cloud')

    def test_partial_apply_keeps_successful_agents_and_continues_after_failure(self):
        codex = self.write('.codex/config.toml', b'model = "native-codex"\n')
        claude = self.write('.claude/settings.json', b'{"model":"native-claude"}\n')
        broken_gateway = self.write('.gemini/config/config.json', b'{broken JSON')
        originals = {file: file.read_bytes() for file in (codex, claude, broken_gateway)}
        result = self.call(self.opener(), tools=['codex', 'claude', 'agy-gateway', 'agy'])
        self.assertTrue(result['ok'], result)
        self.assertFalse(result['data']['success'])
        self.assertEqual([(item['tool'], item['ok'], item.get('rolledBack'), item.get('notRun'))
                          for item in result['data']['results']], [
            ('codex', True, None, None), ('claude', True, None, None),
            ('agy-gateway', False, None, None), ('agy', False, None, None),
        ], result)
        self.assertNotEqual(codex.read_bytes(), originals[codex])
        self.assertNotEqual(claude.read_bytes(), originals[claude])
        self.assertEqual(broken_gateway.read_bytes(), originals[broken_gateway])
        self.assertFalse((self.home / '.gemini/antigravity-cli/magpie-ssh-settings.json').exists())

    def test_unsupported_agy_does_not_roll_back_other_agents_or_skip_shared_gateway(self):
        tools = ['codex', 'claude', 'agy', 'agy-gateway']
        real_run = native.subprocess.run

        def old_agy(command, **kwargs):
            if len(command) > 2 and 'agy --help' in command[2]:
                return SimpleNamespace(stdout='usage: agy [options]', stderr='', returncode=0)
            return real_run(command, **kwargs)

        with patch.object(native.subprocess, 'run', side_effect=old_agy):
            result = self.call(self.opener(), tools=tools)
        self.assertTrue(result['ok'], result)
        self.assertFalse(result['data']['success'])
        self.assertEqual([(item['tool'], item['ok'], item.get('notRun')) for item in result['data']['results']], [
            ('codex', True, None), ('claude', True, None), ('agy', False, None), ('agy-gateway', True, None),
        ], result)
        self.assertIn('support --settings', result['data']['results'][2]['error'])
        self.assertEqual(result['data']['results'][2]['errorCode'], 'cli-unsupported')
        codex_home = str((self.home / '.codex').resolve())
        state_dir = native.state_directory(str(self.home), 'codex', codex_home)
        self.assertTrue(native.status(str(self.home), 'codex', state_dir, codex_home)['active'])
        self.assertTrue(native.status(str(self.home), 'claude', state_dir, codex_home)['active'])
        self.assertTrue(self.read_json('.gemini/config/config.json')['gateway']['enabled'])
        self.assertFalse((self.home / '.gemini/antigravity-cli/magpie-ssh-settings.json').exists())

    def test_t3_cloud_bridge_uses_one_fixed_snapshot_and_restores_with_the_agents(self):
        original = self.setup_t3_cloud_bridge()
        self.assertTrue(native.t3_agy_cloud(str(self.home)), 'legacy auth metadata should remain readable')
        self.write('.gemini/config/config.json', b'{"theme":"original-agy"}\n')

        first = self.call(self.opener(), tools=['agy'])
        self.assertTrue(first['ok'], first)
        self.assertTrue(first['data']['success'], first)
        bridge = self.read_json('.t3/userdata/antigravity-magpie-cloud.json')
        self.assertEqual(bridge, {'baseUrl': CLOUD_ROOT, 'apiKey': CLOUD_KEY})
        state = self.read_json('.t3/userdata/antigravity-magpie-cloud.panel.json')
        self.assertTrue(state['active'])
        self.assertEqual(self.read_json('.t3/userdata/antigravity-magpie-cloud.original.bak'), original)

        before_snapshot = (self.home / '.t3/userdata/antigravity-magpie-cloud.original.bak').read_bytes()
        second = self.call(self.opener(extra=['new/model']), tools=['agy'])
        self.assertTrue(second['ok'], second)
        self.assertEqual((self.home / '.t3/userdata/antigravity-magpie-cloud.original.bak').read_bytes(), before_snapshot)

        restored = self.call(operation='restore', tools=['agy'])
        self.assertTrue(restored['ok'], restored)
        self.assertTrue(restored['data']['success'], restored)
        self.assertEqual(self.read_json('.t3/userdata/antigravity-magpie-cloud.json'), original)
        self.assertFalse(self.read_json('.t3/userdata/antigravity-magpie-cloud.panel.json')['active'])
        self.assertEqual((self.home / '.t3/userdata/antigravity-magpie-cloud.original.bak').read_bytes(), before_snapshot)

    def test_restoring_one_antigravity_adapter_keeps_the_other_cloud_bridge_active(self):
        original = self.setup_t3_cloud_bridge()
        bridge = '.t3/userdata/antigravity-magpie-cloud.json'
        for first, last in [('agy', 'agy-gateway'), ('agy-gateway', 'agy')]:
            with self.subTest(first=first):
                applied = self.call(self.opener(), tools=[first, last])
                self.assertTrue(applied['data']['success'], applied)
                self.assertTrue(self.call(operation='restore', tools=[first])['data']['success'])
                self.assertEqual(self.read_json(bridge)['baseUrl'], CLOUD_ROOT)
                skipped = self.call(operation='restore', tools=[first])
                self.assertTrue(skipped['data']['results'][0]['skipped'])
                self.assertEqual(self.read_json(bridge)['baseUrl'], CLOUD_ROOT)
                self.assertTrue(self.call(operation='restore', tools=[last])['data']['success'])
                self.assertEqual(self.read_json(bridge), original)

    def test_server_card_restores_cloud_bridge_and_still_handles_local_tunnel(self):
        original = self.setup_t3_cloud_bridge()
        gateway = self.write('.gemini/config/config.json', b'{"theme":"keep"}')
        self.assertTrue(self.call(self.opener(), tools=['agy-gateway'])['data']['success'])
        request = {'action': 'restore', 'home': str(self.home), 'tool': 'agy-gateway'}
        restored = cloud.run(request)
        self.assertTrue(restored['restored'])
        self.assertTrue(restored['t3Bridge']['changed'])
        self.assertEqual(self.read_json('.t3/userdata/antigravity-magpie-cloud.json'), original)
        self.assertEqual(gateway.read_bytes(), b'{"theme":"keep"}')
        native.dispatch({'action': 'apply', 'tool': 'agy-gateway', 'port': 3425, 'model': 'gemini'}, str(self.home))
        restored = cloud.run(request)
        self.assertTrue(restored['restored'])
        self.assertNotIn('t3Bridge', restored)
        self.assertEqual(gateway.read_bytes(), b'{"theme":"keep"}')

    def test_t3_cloud_bridge_refuses_a_manual_edit_and_keeps_agent_configuration_intact(self):
        self.setup_t3_cloud_bridge()
        original_agy = self.write('.gemini/antigravity-cli/settings.json', b'{"theme":"original"}\n').read_bytes()
        applied = self.call(self.opener(), tools=['agy'])
        self.assertTrue(applied['data']['success'], applied)
        bridge_file = self.home / '.t3/userdata/antigravity-magpie-cloud.json'
        bridge_file.write_text(json.dumps({'baseUrl': 'https://manual-edit.invalid', 'apiKey': 'changed', 'auth': 'bearer'}))

        restored = self.call(operation='restore', tools=['agy'])
        self.assertTrue(restored['ok'], restored)
        self.assertFalse(restored['data']['success'])
        agent = restored['data']['results'][0]
        self.assertFalse(agent['ok'])
        self.assertEqual(agent['errorCode'], 'config-changed')
        self.assertTrue(agent['rolledBack'])
        self.assertIn('changed after activation', agent['error'])
        self.assertEqual((self.home / '.gemini/antigravity-cli/settings.json').read_bytes(), original_agy)
        self.assertEqual(json.loads(bridge_file.read_text())['apiKey'], 'changed')

    def test_t3_bridge_failure_rolls_back_agent_files_and_fixed_snapshots(self):
        self.setup_t3_cloud_bridge()
        agy_file = self.write('.gemini/antigravity-cli/settings.json', b'{"theme":"original"}\n')
        original = agy_file.read_bytes()
        with patch.object(cloud, 't3_bridge_apply', side_effect=ValueError('simulated T3 bridge failure')):
            result = self.call(self.opener(), tools=['agy'])
        self.assertTrue(result['ok'], result)
        self.assertFalse(result['data']['success'])
        self.assertEqual(agy_file.read_bytes(), original)
        self.assertFalse((self.home / '.config/magpie-panel/native/agy/record.json').exists())
        self.assertFalse((self.home / '.t3/userdata/antigravity-magpie-cloud.panel.json').exists())

    def test_gateway_key_is_not_echoed_when_catalog_authentication_fails(self):
        result = self.call(CloudCatalogOpener(self, {('generic', None): 401}))
        self.assertEqual(result, {'ok': False, 'errorCode': 'gateway-auth', 'error': 'Cloud Magpie gateway key was rejected'})
        self.assertEqual(list(self.home.iterdir()), [])

    def test_apply_failure_does_not_rollback_another_agent_and_redacts_key(self):
        with patch.object(cloud, 'apply_one', side_effect=[
                {'applied': True}, ValueError('apply failed for ' + CLOUD_KEY), {'applied': True}]), patch.object(
                cloud, 'load_native', return_value=native):
            result = self.call(self.opener(), tools=['codex', 'claude', 'agy'])
        self.assertTrue(result['ok'], result)
        self.assertFalse(result['data']['success'])
        codex, claude, agy = result['data']['results']
        self.assertEqual(claude['error'], 'apply failed for [redacted]')
        self.assertTrue(codex['ok'])
        self.assertNotIn('rolledBack', codex)
        self.assertNotIn('rollbackError', codex)
        self.assertTrue(agy['ok'])
        self.assertNotIn('notRun', agy)


if __name__ == '__main__':
    unittest.main()
