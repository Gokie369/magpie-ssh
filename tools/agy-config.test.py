"""Synthetic agy homes and fake CLI only; never use the user's login or models."""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('agy_config', Path(__file__).with_name('agy-config.py'))
agy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agy)


class AgyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='agy synthetic ')
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name).resolve()
        self.original = b'# user bash config\r\n[ -z "$PS1" ] && return\r\nexport TEST_VALUE=keep\r\n'
        (self.home / '.bashrc').write_bytes(self.original)
        (self.home / '.profile').write_bytes(b'# login config\n')
        self.settings = self.home / agy.SETTINGS
        self.user = self.home / agy.USER_SETTINGS
        self.user.parent.mkdir(parents=True)
        self.own = {'model': 'google-model', 'theme': 'user-theme',
                    'customModelsConfig': {'customModels': {'personal': {'apiProvider': 'API_PROVIDER_OPENAI', 'modelName': 'own'}}}}
        self.user.write_bytes(agy.encoded(self.own))
        self.user_bytes = self.user.read_bytes()
        self.request = {'action': 'apply', 'tool': 'agy', 'port': 3425, 'model': 'gateway/gemini',
                        'extra': ['gateway/gemini', 'gateway/other'],
                        'metadata': {'gateway/gemini': {'variants': {'high': {'reasoningEffort': 'high'},
                                                                    'max': {'reasoningEffort': 'max'}}}}}
        mock = patch.object(agy, 'check_cli')
        self.check = mock.start()
        self.addCleanup(mock.stop)

    def apply(self, **changes):
        return agy.dispatch(dict(self.request, **changes), self.home)

    def test_apply_uses_separate_gemini_settings_and_leaves_google_settings_untouched(self):
        result = self.apply()
        self.assertTrue(result['native']['active'])
        self.assertEqual(result['native']['mode'], 'gateway')
        self.assertFalse(result['native']['cloud'])
        self.assertFalse(result['native']['changed'])
        self.assertEqual(self.user.read_bytes(), self.user_bytes)
        config = json.loads(self.settings.read_bytes())
        self.assertEqual(config['modelProvider'], 'gemini')
        self.assertEqual(config['model'], 'magpie/gateway/gemini')
        models = config['customModelsConfig']['customModels']
        self.assertEqual(models['magpie/gateway/gemini']['modelName'], 'gateway/gemini')
        self.assertEqual(models['magpie/gateway/gemini:max']['thinkingLevel'], 'max')
        self.assertEqual(models['personal'], self.own['customModelsConfig']['customModels']['personal'])
        profile = (self.home / '.bashrc').read_bytes()
        self.assertTrue(profile.startswith(agy.BEGIN))
        self.assertEqual(agy.without_block(profile), self.original)
        self.assertIn(b'GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:3425 command agy', profile)

    def test_cloud_gateway_credentials_are_saved_in_private_overlay_and_survive_catalog_refresh(self):
        gateway = {'baseUrl': 'https://magpie.invalid', 'apiKey': 'CLOUD_KEY_FOR_TEST', 'auth': 'apiKey'}
        applied = self.apply(action='agy-cloud', gateway=gateway, extra=['gemini-cloud', 'other-cloud'])
        for status in (applied['native'], agy.status(self.home)):
            self.assertEqual(status['mode'], 'direct')
            self.assertTrue(status['cloud'])
            self.assertEqual(status['provider'], 'magpie-cloud')
            self.assertIsNone(status['port'])
        config = json.loads(self.settings.read_bytes())
        self.assertEqual(config['gateway'], {'baseUrl': gateway['baseUrl'], 'apiKey': gateway['apiKey']})
        self.assertIn(b'_mps_url=', (self.home / '.bashrc').read_bytes())
        self.assertIn(b'GOOGLE_GEMINI_BASE_URL="$_mps_url" GEMINI_API_KEY="$_mps_key"', (self.home / '.bashrc').read_bytes())
        refreshed = agy.dispatch({'action': 'agy-catalog', 'extra': ['gemini-new']}, self.home)
        self.assertTrue(refreshed['skipped'])
        self.assertEqual(agy.dispatch({'action': 'agy-cloud', 'tool': 'agy', 'port': 3425, 'model': 'gemini-new',
            'extra': ['gemini-new'], 'gateway': gateway}, self.home)['count'], 1)
        self.assertEqual(json.loads(self.settings.read_bytes())['gateway'], config['gateway'])

    def test_inactive_status_identifies_the_original_login_mode(self):
        status = agy.status(self.home)
        self.assertFalse(status['active'])
        self.assertEqual(status['mode'], 'original')
        self.assertFalse(status['cloud'])

    def test_status_normalizes_missing_home_before_path_operations(self):
        with patch.object(agy.os.path, 'expanduser', return_value=str(self.home)):
            status = agy.status(None)
        self.assertFalse(status['active'])
        self.assertEqual(status['mode'], 'original')

    def test_restore_is_byte_exact_for_unchanged_startup_files(self):
        self.apply()
        result = agy.dispatch({'action': 'restore'}, self.home)
        self.assertTrue(result['restored'])
        self.assertFalse(result['native']['active'])
        self.assertFalse(self.settings.exists())
        self.assertEqual((self.home / '.bashrc').read_bytes(), self.original)
        self.assertEqual(self.user.read_bytes(), self.user_bytes)

    def test_user_edits_outside_the_owned_block_survive_restore(self):
        self.apply()
        profile = self.home / '.bashrc'
        profile.write_bytes(profile.read_bytes() + b'# later edit\n')
        self.assertTrue(agy.status(self.home)['changed'])
        with self.assertRaisesRegex(ValueError, 'changed after activation'):
            agy.dispatch({'action': 'restore'}, self.home)
        agy.dispatch({'action': 'restore', 'force': True}, self.home)
        self.assertEqual(profile.read_bytes(), self.original + b'# later edit\n')

    def test_reapply_preserves_the_first_original_backup_and_replaces_one_block(self):
        self.apply()
        saved = agy.backup_at(self.home, '.bashrc').read_bytes()
        self.apply(port=3426, force=True)
        self.assertEqual(agy.backup_at(self.home, '.bashrc').read_bytes(), saved)
        self.assertEqual((self.home / '.bashrc').read_bytes().count(agy.BEGIN), 1)
        self.assertIn(b':3426 command agy', (self.home / '.bashrc').read_bytes())
        agy.dispatch({'action': 'restore'}, self.home)
        self.assertEqual((self.home / '.bashrc').read_bytes(), self.original)

    def test_sync_replaces_the_live_inventory_and_preserves_other_custom_models(self):
        self.apply()
        before = (self.home / '.bashrc').read_bytes()
        result = agy.dispatch({'action': 'agy-catalog', 'extra': ['gateway/new']}, self.home)
        self.assertTrue(result['changed'])
        config = json.loads(self.settings.read_bytes())
        self.assertEqual(config['model'], 'magpie/gateway/new')
        self.assertEqual(set(config['customModelsConfig']['customModels']), {'personal', 'magpie/gateway/new'})
        self.assertEqual((self.home / '.bashrc').read_bytes(), before)
        self.assertEqual(self.user.read_bytes(), self.user_bytes)

    def test_unicode_model_keeps_its_route_and_selection_across_sync(self):
        model = 'cz/deepseek-v4.1-flash-官方'
        self.apply(model=model, extra=[model])
        agy.dispatch({'action': 'agy-catalog', 'extra': ['other', model]}, self.home)
        config = json.loads(self.settings.read_bytes())
        self.assertEqual(config['model'], 'magpie/' + model)
        self.assertEqual(config['customModelsConfig']['customModels']['magpie/' + model]['modelName'], model)

    def test_equal_catalog_does_not_rewrite_config_or_rolling_backup(self):
        self.apply()
        before = (self.settings.read_bytes(), self.settings.stat().st_mtime_ns)
        result = agy.dispatch(dict(self.request, action='agy-catalog'), self.home)
        self.assertFalse(result['changed'])
        self.assertEqual((self.settings.read_bytes(), self.settings.stat().st_mtime_ns), before)
        self.assertFalse(Path(str(self.settings) + '.magpie-panel.bak').exists())

    def test_empty_inventory_removes_old_panel_models_without_restoring_google_mode(self):
        self.apply()
        result = agy.dispatch({'action': 'agy-catalog', 'extra': []}, self.home)
        self.assertEqual(result['count'], 0)
        config = json.loads(self.settings.read_bytes())
        self.assertEqual(set(config['customModelsConfig']['customModels']), {'personal'})
        self.assertEqual(config['modelProvider'], 'gemini')

    def test_unrelated_profile_edits_do_not_block_catalog_only_sync_or_bless_restore_baseline(self):
        self.apply()
        profile = self.home / '.bashrc'
        profile.write_bytes(profile.read_bytes() + b'# unrelated user change\n')
        before = profile.read_bytes()
        agy.dispatch({'action': 'agy-catalog', 'extra': ['gateway/new']}, self.home)
        self.assertEqual(profile.read_bytes(), before)
        self.assertTrue(agy.status(self.home)['changed'])
        self.assertFalse(agy.status(self.home)['conflict'])
        with self.assertRaisesRegex(ValueError, 'changed after activation'):
            agy.dispatch({'action': 'restore'}, self.home)

    def test_picker_can_select_another_managed_overlay_model(self):
        self.apply()
        config = json.loads(self.settings.read_bytes())
        config['model'] = 'magpie/gateway/other'
        self.settings.write_bytes(json.dumps(config).encode())
        self.assertFalse(agy.status(self.home)['conflict'])
        result = agy.dispatch(dict(self.request, action='agy-catalog'), self.home)
        self.assertEqual(result['model'], 'gateway/other')
        config['customModelsConfig']['customModels']['magpie/gateway/other']['modelName'] = 'changed'
        self.settings.write_bytes(json.dumps(config).encode())
        self.assertTrue(agy.status(self.home)['conflict'])

    def test_unrelated_cli_settings_and_model_selection_survive_catalog_sync_and_restore(self):
        self.apply()
        config = json.loads(self.settings.read_bytes())
        config['theme'] = 'solarized'
        config['model'] = 'magpie/gateway/other'
        config['customModelsConfig']['customModels']['personal-new'] = {'modelName': 'personal-model'}
        self.settings.write_bytes(agy.encoded(config))

        status = agy.status(self.home)
        self.assertTrue(status['changed'])
        self.assertFalse(status['conflict'])
        self.assertEqual(status['model'], 'gateway/other')
        result = agy.dispatch({'action': 'agy-catalog', 'extra': ['gateway/new', 'gateway/other']}, self.home)
        self.assertEqual(result['model'], 'gateway/other')
        self.assertEqual(json.loads(self.settings.read_bytes())['theme'], 'solarized')

        agy.dispatch({'action': 'restore'}, self.home)
        restored = json.loads(self.settings.read_bytes())
        self.assertEqual(restored['theme'], 'solarized')
        self.assertIn('personal-new', restored['customModelsConfig']['customModels'])
        self.assertFalse(any(key.startswith('magpie/') for key in restored['customModelsConfig']['customModels']))
        self.assertNotIn('modelProvider', restored)

    def test_corrupt_active_settings_report_conflict_in_status_without_crashing(self):
        self.apply()
        self.settings.write_bytes(b'{broken')
        status = agy.status(self.home)
        self.assertTrue(status['active'])
        self.assertTrue(status['changed'])
        self.assertTrue(status['conflict'])

    def test_managed_profile_or_overlay_edits_block_automatic_sync(self):
        self.apply()
        profile = self.home / '.bashrc'
        old = profile.read_bytes()
        profile.write_bytes(old.replace(b':3425 command agy', b':9000 command agy'))
        self.assertTrue(agy.status(self.home)['conflict'])
        with self.assertRaisesRegex(ValueError, 'changed after activation'):
            agy.dispatch({'action': 'agy-catalog', 'extra': ['new']}, self.home)
        profile.write_bytes(old)
        self.settings.write_text('{"modelProvider":"other"}')
        with self.assertRaisesRegex(ValueError, 'changed after activation'):
            agy.dispatch({'action': 'agy-catalog', 'extra': ['new']}, self.home)

    def test_model_picker_write_is_kept_in_overlay_and_only_user_model_field_is_reset(self):
        self.apply()
        own = dict(self.own, model='magpie/gateway/gemini:max', theme='changed-theme')
        self.user.write_bytes(agy.encoded(own))
        result = agy.dispatch(dict(self.request, action='agy-catalog'), self.home)
        self.assertEqual(result['model'], 'gateway/gemini')
        self.assertEqual(json.loads(self.settings.read_bytes())['model'], 'magpie/gateway/gemini:max')
        self.assertEqual(json.loads(self.user.read_bytes()), dict(self.own, theme='changed-theme'))

    def test_restore_cleans_a_panel_model_that_agy_saved_into_user_settings(self):
        self.apply()
        self.user.write_bytes(agy.encoded(dict(self.own, model='magpie/gateway/other')))
        agy.dispatch({'action': 'restore'}, self.home)
        self.assertEqual(self.user.read_bytes(), self.user_bytes)

    def test_restore_does_not_reset_a_new_personal_model_selection(self):
        self.apply()
        own = agy.encoded(dict(self.own, model='another-personal-model'))
        self.user.write_bytes(own)
        agy.dispatch({'action': 'restore'}, self.home)
        self.assertEqual(self.user.read_bytes(), own)

    def test_no_original_settings_file_is_created_just_for_google_login(self):
        self.user.unlink()
        self.apply()
        self.assertFalse(self.user.exists())
        self.user.write_text('{"model":"magpie/gateway/gemini"}')
        agy.dispatch({'action': 'restore'}, self.home)
        self.assertFalse(self.user.exists())

    def test_inactive_catalog_sync_does_not_write_or_require_a_cli(self):
        result = agy.dispatch({'action': 'agy-catalog', 'extra': ['new']}, self.home)
        self.assertTrue(result['skipped'])
        self.check.assert_not_called()
        self.assertFalse(self.settings.exists())
        self.assertFalse(agy.record_at(self.home).exists())

    def test_existing_own_agy_function_is_not_overwritten(self):
        for text in (b'agy() { echo own; }\n', b'function agy { echo own; }\n', b'alias agy="own"\n',
                     b'# >>> magpie agy >>>\n'):
            (self.home / '.bashrc').write_bytes(text)
            with self.assertRaisesRegex(ValueError, 'existing agy'):
                self.apply(force=True)
            self.assertEqual((self.home / '.bashrc').read_bytes(), text)
            self.assertFalse(self.settings.exists())

    def test_corrupt_settings_or_profile_marker_fail_before_writing(self):
        for text in (b'[]', b'{invalid'):
            self.user.write_bytes(text)
            with self.assertRaises(ValueError):
                self.apply()
            self.assertEqual((self.home / '.bashrc').read_bytes(), self.original)
        self.user.write_bytes(self.user_bytes)
        (self.home / '.profile').write_bytes(agy.BEGIN + b'\n')
        with self.assertRaisesRegex(ValueError, 'Malformed'):
            self.apply()
        self.assertEqual((self.home / '.bashrc').read_bytes(), self.original)

    def test_corrupt_original_is_never_used_even_with_force(self):
        self.apply()
        agy.backup_at(self.home, '.bashrc').write_bytes(b'corrupt')
        with self.assertRaisesRegex(ValueError, 'backup missing or changed'):
            agy.dispatch({'action': 'restore', 'force': True}, self.home)

    def test_invalid_model_port_or_unknown_path_is_rejected(self):
        for changes in ({'port': 22}, {'port': True}, {'model': 'x;bad'}, {'extra': ['x\n']}, {'extra': [5]}):
            with self.assertRaises(ValueError):
                self.apply(**changes)
        with self.assertRaises(ValueError):
            agy.path_at(self.home, '../outside')
        self.assertFalse(self.settings.exists())

    @unittest.skipUnless(os.name == 'posix', 'Symlink test requires Unix')
    def test_symlink_shell_and_parent_paths_are_rejected(self):
        shell = self.home / '.bashrc'
        shell.unlink()
        shell.symlink_to(self.home / '.profile')
        with self.assertRaisesRegex(ValueError, 'symlink'):
            self.apply()
        self.assertEqual((self.home / '.profile').read_bytes(), b'# login config\n')

    def test_write_failure_rolls_back_the_preceding_shell_change(self):
        real_write = agy.write
        def fail(path, raw, mode=0o600):
            if path == self.home / '.profile' and raw and agy.BEGIN in raw:
                raise OSError('synthetic write failure')
            return real_write(path, raw, mode)
        with patch.object(agy, 'write', side_effect=fail):
            with self.assertRaisesRegex(OSError, 'synthetic write failure'):
                self.apply()
        self.assertEqual((self.home / '.bashrc').read_bytes(), self.original)
        self.assertFalse(agy.record_at(self.home).exists())

    def test_shebang_is_kept_first_and_active_login_file_is_used(self):
        (self.home / '.bashrc').write_bytes(b'#!/bin/bash\n# keep\n')
        (self.home / '.bash_profile').write_bytes(b'# login preferred\n')
        (self.home / '.zshrc').write_bytes(b'# zsh\n')
        self.apply()
        self.assertTrue((self.home / '.bashrc').read_bytes().startswith(b'#!/bin/bash\n' + agy.BEGIN))
        self.assertIn(agy.BEGIN, (self.home / '.bash_profile').read_bytes())
        self.assertNotIn(agy.BEGIN, (self.home / '.profile').read_bytes())
        self.assertIn(agy.BEGIN, (self.home / '.zshrc').read_bytes())

    @unittest.skipUnless(os.name == 'posix' and shutil.which('bash'), 'Shell behavior is tested on Linux')
    def test_real_shell_uses_native_cli_without_leaking_env_and_preserves_account_commands(self):
        self.apply()
        bindir = self.home / 'bin'
        bindir.mkdir()
        binary = bindir / 'agy'
        binary.write_text('#!/usr/bin/env python3\nimport os,json,sys\nprint(json.dumps({"args":sys.argv[1:],"key":os.environ.get("GEMINI_API_KEY"),"url":os.environ.get("GOOGLE_GEMINI_BASE_URL")}))\n')
        binary.chmod(0o700)
        env = dict(os.environ, HOME=str(self.home), PATH=str(bindir) + os.pathsep + os.environ['PATH'],
                   GEMINI_API_KEY='personal-key', GOOGLE_GEMINI_BASE_URL='https://personal.invalid')
        for command in ('agy', 'agy --model magpie/gateway/other', 'agy --model=magpie/gateway/other',
                        'agy remote-control', 'agy --remote-control', 'agy usage', 'agy --settings personal.json'):
            proc = subprocess.run(['bash', '--noprofile', '--norc', '-c',
                'source "$HOME/.bashrc"; ' + command + '; printf "AFTER:%s\\n" "$GEMINI_API_KEY"'],
                env=env, capture_output=True, text=True, timeout=10)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            lines = proc.stdout.splitlines()
            parsed = json.loads(lines[0])
            self.assertEqual(lines[1], 'AFTER:personal-key')
            if any(text in command for text in ('remote-control', 'usage', '--settings')):
                self.assertEqual(parsed['key'], 'personal-key')
                self.assertNotIn(str(self.settings), parsed['args'])
            else:
                self.assertEqual(parsed['key'], 'magpie')
                self.assertEqual(parsed['url'], 'http://127.0.0.1:3425')
                self.assertEqual(parsed['args'][0:2], ['--settings', str(self.settings)])
                if '--model=' in command:
                    self.assertEqual(parsed['args'][2:], ['--model=magpie/gateway/other'])
                else:
                    self.assertEqual(parsed['args'][2:], ['--model', 'magpie/gateway/other' if '--model' in command else 'magpie/gateway/gemini'])


class CliDiscoveryTests(unittest.TestCase):
    def test_missing_cli_and_environment_override_are_actionable_and_do_not_expose_keys(self):
        for stdout, code, message in (('', 4, 'not installed'), ('AGY_GATEWAY_OVERRIDE\n', 3, 'overrides agy')):
            result = type('Result', (), {'stdout': stdout, 'stderr': '', 'returncode': code})()
            with tempfile.TemporaryDirectory() as home, patch.object(agy.subprocess, 'run', return_value=result):
                with self.assertRaisesRegex(ValueError, message):
                    agy.check_cli(Path(home))

    def test_installed_cli_without_settings_support_reports_update_requirement(self):
        result = type('Result', (), {'stdout': 'usage: agy [options]', 'stderr': '', 'returncode': 0})()
        with tempfile.TemporaryDirectory() as home, patch.object(agy.subprocess, 'run', return_value=result):
            with self.assertRaisesRegex(ValueError, 'update agy'):
                agy.check_cli(Path(home))

    def test_desktop_shared_gateway_is_not_overwritten(self):
        result = type('Result', (), {'stdout': '--settings', 'stderr': '', 'returncode': 0})()
        with tempfile.TemporaryDirectory() as folder, patch.object(agy.subprocess, 'run', return_value=result):
            home = Path(folder)
            shared = home / '.gemini/config/config.json'
            shared.parent.mkdir(parents=True)
            raw = b'{"gateway":{"enabled":true,"apiKey":"personal-key"}}'
            shared.write_bytes(raw)
            with self.assertRaisesRegex(ValueError, 'shared gateway is enabled'):
                agy.check_cli(home)
            self.assertEqual(shared.read_bytes(), raw)


if __name__ == '__main__':
    unittest.main()
