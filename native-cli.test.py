"""Isolated catalog/config regressions. Never access the user's CLI home."""
import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('native', os.path.join(os.path.dirname(__file__), 'native-cli.py'))
native = importlib.util.module_from_spec(spec)
spec.loader.exec_module(native)


class CatalogTests(unittest.TestCase):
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
                self.assertEqual(parsed['model_catalog_json'], os.path.join(custom, 'magpie-models.json'))
                native.dispatch(dict(request, model='model/b'), home)
                self.assertTrue(native.dispatch({'action': 'status', 'codexHome': custom}, home)['codex']['active'])
                self.assertFalse(native.dispatch({'action': 'status', 'codexHome': os.path.join(home, 'other')}, home)['codex']['active'])
                native.dispatch({'action': 'restore', 'tool': 'codex', 'codexHome': custom}, home)
            self.assertEqual(native.read_bytes(file), original)
            self.assertTrue(result['applied'])
            self.assertFalse(os.path.exists(os.path.join(home, '.codex/config.toml')))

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
                request = {'action': 'catalog', 'model': 'old-model', 'extra': ['new-model'], 'authoritative': True}
                native.dispatch(request, home)
                catalog = Path(home) / '.codex/magpie-models.json'
                self.assertEqual([item['slug'] for item in json.loads(catalog.read_text())['models']], ['new-model'])
                before = {path.name: (path.read_bytes(), path.stat().st_mtime_ns) for path in catalog.parent.iterdir()}
                native.dispatch(request, home)
                self.assertEqual(before, {path.name: (path.read_bytes(), path.stat().st_mtime_ns) for path in catalog.parent.iterdir()})
                native.dispatch(dict(request, extra=[]), home)
                self.assertEqual(json.loads(catalog.read_text())['models'], [])
                Path(file).write_bytes(Path(file).read_bytes() + b'# user edit\n')
                before = catalog.read_bytes()
                with self.assertRaisesRegex(ValueError, 'changed after activation'):
                    native.dispatch(request, home)
                self.assertEqual(catalog.read_bytes(), before)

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
            self.assertEqual(config['env']['CLAUDE_CODE_MAX_OUTPUT_TOKENS'], '32768')
            self.assertNotIn('autoCompactWindow', config)
            self.assertTrue(result['applied'])

    def test_claude_bypass_is_off_by_default(self):
        with tempfile.TemporaryDirectory() as home:
            settings = os.path.join(home, '.claude/settings.json')
            native.atomic_write(settings, json.dumps({'permissions': {'allow': ['Read']}}).encode())
            native.dispatch({'action': 'apply', 'tool': 'claude', 'port': 3425, 'model': 'auto/claude-opus-5-5'}, home)
            config = json.loads(native.read_bytes(settings))
            self.assertNotIn('defaultMode', config['permissions'])
            self.assertEqual(config['permissions']['allow'], ['Read'])
            self.assertEqual(config['env']['ANTHROPIC_BASE_URL'], 'http://127.0.0.1:3425')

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
            self.assertEqual(native.read_bytes(config + '.magpie-panel.bak'), original)


if __name__ == '__main__':
    unittest.main()
