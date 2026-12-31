"""Isolated TOML and remote synchronization tests; no client/model invocation."""
import importlib.util
import builtins
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, str(Path(__file__).parent / file))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


toml = load("toml_config", "toml-config.py")
sync = load("sync_opencode", "sync-opencode.py")


class ConfigTests(unittest.TestCase):
    def test_ssh_test_bundle_includes_panel_modules_and_all_test_suites(self):
        root = Path(__file__).resolve().parent.parent
        files = load('test_ssh', 'test-ssh.py').test_files()
        required = {'app.js', 'app.css', 'index.html', 'tools/cloud-direct.py', 'tools/cloud-transaction.py',
                    'tools/codex-history-repair/windows_test_paths.py'}
        for pattern in ('lib/**/*.js', 'tools/**/*.test.py', 'tools/**/*.test.mjs', '*.test.py', '*.test.js'):
            required.update(file.relative_to(root).as_posix() for file in root.glob(pattern))
        self.assertFalse(required.difference(files))
        self.assertEqual(len(files), len(set(files)))
        for name in files:
            self.assertTrue((root / name).is_file(), name)
            self.assertNotIn(Path(name).name, ('hosts.json', 'cloud-direct.json', 'events.jsonl', 'panel.log'))

    def test_bundled_parser_works_without_stdlib_or_installed_toml_packages(self):
        original_import = builtins.__import__
        def without_optional(name, *args, **kwargs):
            if name in {"tomllib", "tomli", "pip"} or name.startswith("pip."):
                raise ImportError("Synthetic dependency-free Python")
            return original_import(name, *args, **kwargs)
        with patch("builtins.__import__", side_effect=without_optional):
            self.assertEqual(toml.parser().__version__, "2.0.1")
            text = 'note = """multiline\n[not.a.table]"""\n[model_providers."Open.AI"]\nname="old"\n'
            result = toml.update(text, {("model",): "new", ("model_providers", "Open.AI", "name"): "magpie"})
            self.assertEqual(toml.loads(result)["model_providers"]["Open.AI"]["name"], "magpie")
            self.assertIn('note = """multiline\n[not.a.table]"""\n', result)

    def test_toml_multiline_arrays_quoted_keys_and_comments_stay_intact(self):
        text = '''# user settings
model_provider = 'Open.AI'
model = "old"
note = """line one
[not.a.table]
line two"""
values = [
  "[literal]", # comment
  { nested = [1, 2] },
]
[model_providers."Open.AI"] # ] in comment
name = "old"
base_url = "https://old.example"
request_max_retries = 3
[model_providers.other]
name = "keep"
'''
        result = toml.update(text, {("model",): "new", ("model_providers", "Open.AI", "base_url"): "http://127.0.0.1:3425/v1"})
        self.assertEqual(toml.loads(result)["model"], "new")
        self.assertEqual(toml.loads(result)["note"], toml.loads(text)["note"])
        self.assertIn('request_max_retries = 3\n', result)
        self.assertIn('[model_providers.other]\nname = "keep"\n', result)
        self.assertIn('values = [\n  "[literal]", # comment\n', result)

    def test_toml_dotted_and_inline_tables_preserve_sibling_values(self):
        for text in ['model_providers = { "OpenAI" = { base_url = "old", name = "old" }, Other = { name = "keep" } }\n',
                     'model_providers.OpenAI.base_url = "old"\nmodel_providers.Other.name = "keep"\n']:
            result = toml.update(text, {("model",): "new", ("model_providers", "OpenAI", "base_url"): "local",
                                       ("model_providers", "OpenAI", "name"): "magpie"})
            data = toml.loads(result)
            self.assertEqual(data["model_providers"]["Other"]["name"], "keep")
            self.assertEqual(data["model_providers"]["OpenAI"]["name"], "magpie")

    def test_toml_auth_subtables_removed_and_other_tables_unchanged(self):
        text = '[model_providers.OpenAI]\nname="old"\n[model_providers.OpenAI.http_headers]\nAuthorization="private"\n[features]\nx=true\n'
        result = toml.update(text, {("model_providers", "OpenAI", "http_headers"): None,
                                   ("model_providers", "OpenAI", "wire_api"): "responses"})
        self.assertNotIn("private", result)
        self.assertEqual(toml.loads(result)["features"], {"x": True})

    def test_toml_escaped_key_and_final_header_without_newline(self):
        provider = "OpenAI\\"
        key = json.dumps(provider)
        text = 'model_provider = ' + key + '\n[model_providers.' + key + ']'
        result = toml.update(text, {("model_providers", provider, "name"): "magpie"})
        self.assertEqual(toml.loads(result)["model_providers"][provider]["name"], "magpie")
        text = 'model_providers.' + key + '."name\\\\" = "keep"'
        result = toml.update(text, {("model_providers", provider, "base_url"): "local"})
        self.assertEqual(toml.loads(result)["model_providers"][provider]["name\\"], "keep")

    def test_toml_invalid_input_does_not_echo_secret_lines(self):
        with self.assertRaises(ValueError) as error:
            toml.loads('key = "SYNTHETIC_SECRET" broken')
        self.assertNotIn("SYNTHETIC_SECRET", str(error.exception))

    def test_toml_dates_nan_and_multiline_quote_suffix(self):
        text = 'date = 2026-01-01\nnumber = nan\ntext = """quoted \\" inside"""\n'
        result = toml.update(text, {("model",): "new"})
        self.assertIn(text, result)

    def test_sync_replaces_stale_models_and_skips_unchanged_bytes_and_backup(self):
        with tempfile.TemporaryDirectory() as home:
            file = os.path.join(home, "opencode.json")
            original = {"providers": {"magpie": {"models": {"old": {}}}, "other": {"name": "keep"}}, "model": "other/model"}
            Path(file).write_text(json.dumps(original))
            provider = {"settings": {"apiKey": "magpie"}, "models": {"new": {"name": "New"}}}
            result = sync.sync(file, "providers", provider)
            self.assertEqual((result["added"], result["removed"]), (1, 1))
            self.assertEqual(json.loads(Path(file).read_text())["providers"]["other"], {"name": "keep"})
            before = {path.name: (path.read_bytes(), path.stat().st_mtime_ns) for path in Path(home).iterdir()}
            self.assertFalse(sync.sync(file, "providers", provider)["changed"])
            self.assertEqual(before, {path.name: (path.read_bytes(), path.stat().st_mtime_ns) for path in Path(home).iterdir()})
            empty = sync.sync(file, "providers", {"models": {}})
            self.assertEqual(empty["removed"], 1)
            self.assertEqual(json.loads(Path(file).read_text())["providers"]["magpie"]["models"], {})

    def test_sync_migrates_only_magpie_section_and_preserves_other_providers(self):
        with tempfile.TemporaryDirectory() as home:
            file = Path(home) / "opencode.json"
            file.write_text(json.dumps({"provider": {"magpie": {}, "other": {"name": "old"}}}))
            sync.sync(str(file), "providers", {"models": {}})
            config = json.loads(file.read_text())
            self.assertNotIn("magpie", config["provider"])
            self.assertEqual(config["provider"]["other"], {"name": "old"})

    def test_opencode_dual_schema_reconciles_once_and_preserves_each_offline_inventory(self):
        with tempfile.TemporaryDirectory() as home:
            file = Path(home) / 'opencode.json'
            file.write_text(json.dumps({'provider': {'other': {'name': 'keep'}}, 'providers': {'other': {}}}))
            modern = {'models': {'x': {'variants': [{'id': 'high'}]}}}
            legacy = {'models': {'x': {'variants': {'high': {}}}}}
            first = sync.sync(str(file), 'providers', modern, True, legacy)
            self.assertEqual((first['changed'], first['count']), (True, 1))
            before = file.read_bytes()
            current = json.loads(before)
            self.assertEqual(current['providers']['magpie'], modern)
            self.assertEqual(current['provider']['magpie'], legacy)
            self.assertEqual(current['provider']['other'], {'name': 'keep'})
            self.assertFalse(sync.sync(str(file), 'providers', modern, True, legacy)['changed'])
            self.assertFalse(sync.sync(str(file), 'providers', {'models': {}}, False, {'models': {}})['changed'])
            with self.assertRaisesRegex(ValueError, 'inventories differ'):
                sync.sync(str(file), 'providers', modern, True, {'models': {}})
            self.assertEqual(file.read_bytes(), before)

    def test_cloud_provider_sync_uses_a_separate_name_and_preserves_local_magpie(self):
        with tempfile.TemporaryDirectory() as home:
            file = Path(home) / 'opencode.json'
            local = {'name': 'Local Magpie', 'options': {'apiKey': 'local'}, 'models': {'local': {}}}
            file.write_text(json.dumps({'providers': {'magpie': local, 'other': {'name': 'keep'}}}))
            cloud = {'name': 'Magpie Cloud', 'npm': '@ai-sdk/openai-compatible',
                     'options': {'apiKey': 'CLOUD_KEY_FOR_TEST', 'baseURL': 'https://magpie.invalid/v1'},
                     'models': {'cloud': {'name': 'Cloud model'}}}
            sync.sync(str(file), 'providers', cloud, True, provider_name='magpie-cloud')
            config = json.loads(file.read_text())
            self.assertEqual(config['providers']['magpie'], local)
            self.assertEqual(config['providers']['magpie-cloud'], cloud)
            self.assertEqual(config['providers']['other'], {'name': 'keep'})
            self.assertFalse(sync.sync(str(file), 'providers', cloud, True, provider_name='magpie-cloud')['changed'])
            with self.assertRaisesRegex(ValueError, 'already used'):
                sync.sync(str(file), 'providers', dict(cloud, name='Different'), True, provider_name='magpie-cloud')

    def test_cloud_provider_sync_migrates_lowercase_legacy_magpie_and_model_refs(self):
        with tempfile.TemporaryDirectory() as home:
            file = Path(home) / 'opencode.json'
            file.write_text(json.dumps({
                'model': 'magpie/old',
                'provider': {'magpie': {'name': 'magpie', 'models': {'old': {}}}},
                'providers': {
                    'magpie': {'name': 'magpie', 'models': {'old': {}}},
                    'other': {'name': 'keep'},
                },
            }))
            cloud = {'name': 'Magpie Cloud', 'models': {'new': {'name': 'New'}}}
            result = sync.sync(str(file), 'providers', cloud, True, provider_name='magpie-cloud',
                               legacy_provider_name='magpie')
            config = json.loads(file.read_text())
            self.assertTrue(result['changed'])
            self.assertEqual(config['model'], 'magpie-cloud/old')
            self.assertNotIn('magpie', config['providers'])
            self.assertNotIn('magpie', config['provider'])
            self.assertEqual(config['providers']['magpie-cloud'], cloud)
            self.assertEqual(config['providers']['other'], {'name': 'keep'})

    def test_cloud_provider_sync_still_rejects_an_unmanaged_legacy_provider(self):
        with tempfile.TemporaryDirectory() as home:
            file = Path(home) / 'opencode.json'
            file.write_text(json.dumps({'providers': {'magpie': {'name': 'Custom gateway'}}}))
            with self.assertRaisesRegex(ValueError, 'not managed'):
                sync.sync(str(file), 'providers', {'name': 'Magpie Cloud', 'models': {}}, True,
                           provider_name='magpie-cloud', legacy_provider_name='magpie')

    def test_unavailable_gateway_preserves_remote_inventory_and_unchanged_backup(self):
        with tempfile.TemporaryDirectory() as home:
            file = Path(home) / "opencode.json"
            provider = {"models": {"remote-model": {"name": "Current"}}, "options": {"apiKey": "magpie"}}
            file.write_text(json.dumps({"provider": {"magpie": provider}}))
            original = file.read_bytes(), file.stat().st_mtime_ns
            incoming = dict(provider, models={"stale-local-model": {}})
            result = sync.sync(str(file), "provider", incoming, authoritative=False)
            self.assertFalse(result["changed"])
            self.assertEqual((result["count"], result["added"], result["removed"]), (1, 0, 0))
            self.assertEqual((file.read_bytes(), file.stat().st_mtime_ns), original)
            self.assertFalse(Path(str(file) + ".magpie-panel.bak").exists())
            incoming = dict(incoming, name="Updated gateway")
            self.assertTrue(sync.sync(str(file), "provider", incoming, authoritative=False)["changed"])
            self.assertEqual(json.loads(file.read_text())["provider"]["magpie"]["models"], provider["models"])

    def test_sync_disk_precheck_preserves_original_and_existing_backup(self):
        with tempfile.TemporaryDirectory() as home:
            file = Path(home) / "opencode.json"
            backup = Path(str(file) + ".magpie-panel.bak")
            file.write_bytes(b'{"providers":{}}')
            backup.write_bytes(b"previous")
            with patch.object(sync.shutil, "disk_usage", return_value=type("Disk", (), {"free": 0})()):
                with self.assertRaisesRegex(RuntimeError, "disk"):
                    sync.sync(str(file), "providers", {"models": {}})
            self.assertEqual(file.read_bytes(), b'{"providers":{}}')
            self.assertEqual(backup.read_bytes(), b"previous")

    def test_sync_jsonc_is_not_shadowed(self):
        with tempfile.TemporaryDirectory() as home:
            file = Path(home) / "opencode.json"
            Path(str(file) + "c").write_text("// user config")
            with self.assertRaisesRegex(ValueError, "jsonc"):
                sync.sync(str(file), "providers", {"models": {}})
            self.assertFalse(file.exists())


if __name__ == "__main__":
    unittest.main()
