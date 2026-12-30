"""Daemon verification regressions; synthetic homes and RPCs, no installed CLI."""
import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

spec = importlib.util.spec_from_file_location('daemon', Path(__file__).with_name('codex-daemon.py'))
daemon = importlib.util.module_from_spec(spec)
spec.loader.exec_module(daemon)


def result(out='', code=0, err=''):
    return type('Result', (), {'stdout': out, 'stderr': err, 'returncode': code})()


class DaemonTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name).resolve()
        self.catalog = self.home / 'magpie-models.json'
        self.catalog.write_text(json.dumps({'models': [{'slug': 'first'}, {'slug': 'second'}]}))
        self.config = {'model': 'user-selected', 'model_provider': 'Original', 'model_catalog_json': str(self.catalog)}
        self.version = {'status': 'running', 'cliVersion': '1.0', 'appServerVersion': '0.9'}
        self.cli = MagicMock(side_effect=[result('Commands:\n  restart   Restart daemon\n'),
            result(json.dumps(self.version)), result(), result(json.dumps(self.version))])
        self.rpc = MagicMock()
        self.rpc.__enter__.return_value = self.rpc
        self.rpc.call.side_effect = [{'config': self.config},
            {'data': [{'model': 'first'}], 'nextCursor': 'page2'}, {'data': [{'model': 'second'}]}]

    def restart(self, ids=((10, 1), (11, 2)), ready_timeout=0, force=False):
        with patch.object(daemon, 'cli', self.cli), patch.object(daemon, 'identity', side_effect=ids), \
                patch.object(daemon, 'CodexRpc', return_value=self.rpc):
            return daemon.restart(self.home, self.config, ready_timeout=ready_timeout, force=force)

    def socket_failure(self, cause='No such file or directory (os error 2)', home=None):
        control = (home or self.home) / 'app-server-control/app-server-control.sock'
        return result(code=1, err='Error: failed to connect to %s\n\nCaused by:\n    %s' % (control, cause))

    def test_restart_verifies_live_config_and_every_catalog_page(self):
        checked = self.restart()
        self.assertTrue(checked['verified'])
        self.assertTrue(checked['processChanged'])
        self.assertTrue(checked['catalogMatches'])
        self.assertEqual(checked['modelCount'], 2)
        self.assertEqual(checked['appServerVersion'], '0.9')
        self.assertFalse(checked['started'])
        self.assertEqual([c[0][0] for c in self.rpc.call.call_args_list], ['config/read', 'model/list', 'model/list'])
        self.assertEqual(self.rpc.call.call_args_list[-1][0][1]['cursor'], 'page2')
        self.assertTrue(all(call[0][0] == self.home for call in self.cli.call_args_list))

    def test_verify_detects_stale_tiers_inputs_defaults_and_multi_agent_settings(self):
        entry = {'slug': 'first', 'service_tiers': [{'id': 'priority'}], 'input_modalities': ['text', 'image'],
                 'default_reasoning_level': 'high', 'multi_agent_version': 'v2'}
        self.catalog.write_text(json.dumps({'models': [entry]}))
        row = {'model': 'first', 'serviceTiers': [{'id': 'priority', 'name': 'Fast'}],
               'inputModalities': ['text', 'image'], 'defaultReasoningEffort': 'high', 'multiAgentVersion': 'v2'}
        with patch.object(daemon, 'CodexRpc', return_value=self.rpc):
            self.rpc.call.side_effect = [{'config': self.config}, {'data': [row]}]
            self.assertTrue(daemon.verify(self.home, self.config)['catalogMatches'])
            for field, stale in [('serviceTiers', []), ('inputModalities', ['text']),
                                 ('defaultReasoningEffort', 'low'), ('multiAgentVersion', 'v1')]:
                self.rpc.call.side_effect = [{'config': self.config}, {'data': [{**row, field: stale}]}]
                with self.assertRaisesRegex(RuntimeError, field):
                    daemon.verify(self.home, self.config)

    def test_missing_control_socket_starts_and_verifies_the_daemon(self):
        self.cli.side_effect = [result('  restart   Restart\n  start   Start\n'),
                               self.socket_failure(), result(), result(json.dumps(self.version))]
        checked = self.restart(ids=(None, (11, 2)))
        self.assertTrue(checked['started'])
        self.assertTrue(checked['verified'])
        self.assertTrue(checked['catalogMatches'])
        self.assertEqual(self.cli.call_args_list[2][0][1:], ('app-server', 'daemon', 'start'))

    def test_refused_control_socket_is_also_recoverable_without_deleting_files(self):
        self.cli.side_effect = [result('  restart   Restart\n  start   Start\n'),
            self.socket_failure('Connection refused (os error 111)'), result(), result(json.dumps(self.version))]
        checked = self.restart()
        self.assertTrue(checked['started'])
        self.assertTrue(checked['verified'])
        self.assertEqual(self.cli.call_args_list[2][0][-1], 'start')

    def test_explicit_stopped_status_uses_start(self):
        self.cli.side_effect = [result('  restart   Restart\n  start   Start\n'),
                               result('{"status":"stopped"}'), result(), result(json.dumps(self.version))]
        checked = self.restart(ids=(None, (11, 2)))
        self.assertTrue(checked['started'])
        self.assertEqual(self.cli.call_args_list[2][0][-1], 'start')

    def test_permission_error_is_not_misreported_as_a_stopped_daemon(self):
        self.cli.side_effect = [result('  restart   Restart\n'),
                               self.socket_failure('Permission denied (os error 13)')]
        with self.assertRaisesRegex(RuntimeError, 'Permission denied'):
            self.restart()
        self.assertEqual(self.cli.call_count, 2)
        self.rpc.call.assert_not_called()

    def test_unrelated_missing_file_error_is_not_treated_as_a_missing_daemon(self):
        self.cli.side_effect = [result('  restart   Restart\n'),
                               result(code=1, err='Error reading config: No such file or directory (os error 2)')]
        with self.assertRaisesRegex(RuntimeError, 'Error reading config'):
            self.restart()
        self.assertEqual(self.cli.call_count, 2)
        self.rpc.call.assert_not_called()

    def test_socket_failure_for_another_home_is_not_ignored(self):
        self.cli.side_effect = [result('  restart   Restart\n'), self.socket_failure(home=self.home / 'other')]
        with self.assertRaisesRegex(RuntimeError, 'version check failed'):
            self.restart()
        self.assertEqual(self.cli.call_count, 2)
        self.rpc.call.assert_not_called()

    def test_start_failure_preserves_the_cause_and_never_claims_success(self):
        self.cli.side_effect = [result('  restart   Restart\n  start   Start\n'),
            self.socket_failure(), result(code=7, err='unable to start daemon: executable unavailable')]
        with self.assertRaisesRegex(RuntimeError, 'Daemon start failed: exit 7:.*executable unavailable'):
            self.restart(ids=(None,))
        self.rpc.call.assert_not_called()

    def test_socket_may_appear_after_the_restart_command_returns(self):
        self.cli.side_effect = [result('  restart   Restart\n'), result(json.dumps(self.version)),
                               result(), self.socket_failure(), result(json.dumps(self.version))]
        with patch.object(daemon.time, 'sleep'):
            checked = self.restart(ready_timeout=5)
        self.assertTrue(checked['verified'])
        self.assertFalse(checked['started'])
        self.assertEqual(self.cli.call_args_list[2][0][-1], 'restart')
        self.assertEqual(self.cli.call_count, 5)

    def test_successful_start_without_a_ready_socket_is_a_failure(self):
        self.cli.side_effect = [result('  restart   Restart\n  start   Start\n'),
                               self.socket_failure(), result(), self.socket_failure()]
        with self.assertRaisesRegex(RuntimeError, 'Daemon start completed but readiness verification failed'):
            self.restart(ids=(None,))
        self.rpc.call.assert_not_called()

    def test_success_exit_with_unchanged_process_is_a_failure(self):
        with self.assertRaisesRegex(RuntimeError, 'process did not change'):
            self.restart(ids=((10, 1), (10, 1)))
        self.rpc.call.assert_not_called()

    def test_stopped_daemon_is_not_reported_as_success(self):
        self.cli.side_effect = [result('  restart   Restart\n'), result(json.dumps(self.version)),
                               result(), result('{"status":"stopped"}')]
        with self.assertRaisesRegex(RuntimeError, 'not running'):
            self.restart()

    def test_restart_failure_keeps_diagnostic_but_redacts_credentials(self):
        self.cli.side_effect = [result('  restart   Restart\n'), result(json.dumps(self.version)),
                               result(code=7, err='permission denied\napi_key=PRIVATE_KEY\nAuthorization: Bearer PRIVATE_TOKEN')]
        with self.assertRaisesRegex(RuntimeError, 'permission denied') as failure:
            self.restart()
        self.assertNotIn('PRIVATE', str(failure.exception))

    def test_equal_count_with_stale_model_ids_fails(self):
        self.rpc.call.side_effect = [{'config': self.config}, {'data': [{'model': 'first'}, {'model': 'old'}]}]
        with self.assertRaisesRegex(RuntimeError, '1 missing, 1 extra'):
            self.restart()

    def test_matching_ids_with_stale_reasoning_efforts_fail_verification(self):
        self.catalog.write_text(json.dumps({'models': [{'slug': 'first', 'supported_reasoning_levels': [
            {'effort': 'max'}, {'effort': 'ultra'}, {'effort': 'persistent'}]}]}))
        self.rpc.call.side_effect = [{'config': self.config}, {'data': [{'model': 'first',
            'supportedReasoningEfforts': [{'reasoningEffort': 'max'}]}]}]
        with self.assertRaisesRegex(RuntimeError, 'reasoning effort mismatch for first'):
            self.restart()

    def test_stale_user_model_is_detected_before_catalog_check(self):
        self.rpc.call.side_effect = [{'config': dict(self.config, model='old-selection')}]
        with self.assertRaisesRegex(RuntimeError, 'selected configuration'):
            self.restart()

    def test_stale_provider_endpoint_is_detected_after_daemon_restart(self):
        expected = {
            **self.config,
            'model_providers': {
                'Original': {'name': 'magpie-cloud', 'base_url': 'https://cloud.invalid/v1',
                             'wire_api': 'responses', 'requires_openai_auth': False},
            },
        }
        actual = {
            **expected,
            'model_providers': {
                'Original': {'name': 'OpenAI', 'base_url': 'https://ps.air-outer.com/v1',
                             'wire_api': 'responses', 'requires_openai_auth': True},
            },
        }
        self.rpc.call.side_effect = [{'config': actual}]
        with patch.object(daemon, 'CodexRpc', return_value=self.rpc):
            with self.assertRaisesRegex(RuntimeError, 'provider configuration mismatch'):
                daemon.verify(self.home, expected)

    def test_restored_config_must_not_keep_the_removed_catalog(self):
        old = dict(self.config)
        self.config.pop('model_catalog_json')
        self.rpc.call.side_effect = [{'config': old}]
        with self.assertRaisesRegex(RuntimeError, 'removed model catalog'):
            self.restart()

    def test_empty_inventory_blocks_restart_before_stopping_a_healthy_daemon(self):
        self.catalog.write_text('{"models":[]}')
        with self.assertRaises(daemon.EmptyCatalog):
            self.restart()
        self.cli.assert_not_called()
        self.rpc.call.assert_not_called()

    def test_invalid_catalog_is_rejected_before_restart(self):
        self.catalog.write_text('{"models":[{}]}')
        with self.assertRaisesRegex(RuntimeError, 'catalog is invalid'):
            self.restart()
        self.cli.assert_not_called()

    def test_repeated_pagination_cursor_is_bounded(self):
        self.rpc.call.side_effect = [{'data': [], 'nextCursor': 'same'}, {'data': [], 'nextCursor': 'same'}]
        with self.assertRaisesRegex(RuntimeError, 'repeated a cursor'):
            daemon.model_ids(self.rpc)

    def test_active_threads_identifies_loaded_threads_that_are_in_progress(self):
        self.rpc.call.reset_mock()
        self.rpc.call.side_effect = [
            {'data': ['thread-active', 'thread-idle']},
            {'data': [
                {'id': 'thread-active', 'status': {'type': 'active', 'activeFlags': []}},
                {'id': 'thread-idle', 'status': {'type': 'idle'}},
            ]},
        ]
        with patch.object(daemon, 'CodexRpc', return_value=self.rpc):
            self.assertEqual(daemon.active_threads(self.home), ['thread-active'])
        self.assertEqual(self.rpc.call.call_args_list[0][0], ('thread/loaded/list', {'limit': 1000}))
        self.assertEqual(self.rpc.call.call_args_list[1][0], ('thread/list', {
            'includedThreadIds': ['thread-active', 'thread-idle'], 'limit': 2,
        }))

    def test_active_threads_supports_loaded_thread_pagination(self):
        self.rpc.call.reset_mock()
        self.rpc.call.side_effect = [
            {'data': ['thread-active'], 'nextCursor': 'next-page'},
            {'data': ['thread-idle']},
            {'data': [
                {'id': 'thread-active', 'status': {'type': 'active', 'activeFlags': []}},
                {'id': 'thread-idle', 'status': {'type': 'idle'}},
            ]},
        ]
        with patch.object(daemon, 'CodexRpc', return_value=self.rpc):
            self.assertEqual(daemon.active_threads(self.home), ['thread-active'])
        self.assertEqual(self.rpc.call.call_args_list[1][0], ('thread/loaded/list', {
            'limit': 1000, 'cursor': 'next-page',
        }))

    def test_active_threads_returns_none_when_the_rpc_is_unavailable(self):
        with patch.object(daemon, 'CodexRpc', side_effect=OSError('socket unavailable')):
            self.assertIsNone(daemon.active_threads(self.home))

    def test_missing_daemon_command_is_distinguished_from_execution_failure(self):
        self.cli.side_effect = [result(code=2, err="unrecognized subcommand 'daemon'")]
        with self.assertRaises(daemon.Unsupported):
            self.restart()
        self.cli.side_effect = [result(code=127, err='codex: command not found')]
        with self.assertRaisesRegex(RuntimeError, 'discovery failed'):
            self.restart()

    def test_custom_home_is_passed_as_data_after_login_shell_setup(self):
        custom = "/custom home/'$(DO_NOT_RUN)'"
        with patch.object(daemon.subprocess, 'run', return_value=result()) as run:
            daemon.cli(custom, 'app-server', 'daemon', 'restart')
        args = run.call_args[0][0]
        self.assertNotIn(custom, args[2])
        self.assertEqual(args[3:], ['--', custom, 'app-server', 'daemon', 'restart'])
        self.assertIn('export CODEX_HOME="$1"', args[2])

    def test_force_restart_does_not_wait_for_active_turns(self):
        target = {'pid': 10, 'bootId': 'test', 'startTicks': 1, 'executable': 'codex'}
        self.version['activeTurns'] = 3
        self.cli.side_effect = [result('  restart   Restart\n'), result(json.dumps(self.version)),
                               result(), result(json.dumps(self.version))]
        with patch.object(daemon, 'managed_process', return_value=target), \
                patch.object(daemon, 'force_stop', return_value=True) as stop:
            checked = self.restart(force=True)
        stop.assert_called_once_with(self.home, target)
        self.assertTrue(checked['forced'])
        self.assertTrue(checked['killUsed'])
        self.assertTrue(checked['processChanged'])
        self.assertFalse(checked['started'])
        self.assertEqual(self.cli.call_args_list[2][0][-1], 'start')
        self.assertEqual([c[0][0] for c in self.rpc.call.call_args_list], ['config/read', 'model/list', 'model/list'])

    def test_force_restart_can_replace_a_daemon_with_a_hung_version_rpc(self):
        target = {'pid': 10, 'bootId': 'test', 'startTicks': 1, 'executable': 'codex'}
        self.cli.side_effect = [result('  restart   Restart\n'), subprocess.TimeoutExpired('codex', 5),
                               result(), result(json.dumps(self.version))]
        with patch.object(daemon, 'managed_process', return_value=target), \
                patch.object(daemon, 'force_stop', return_value=False):
            checked = self.restart(force=True)
        self.assertTrue(checked['verified'])
        self.assertTrue(checked['forced'])
        self.assertFalse(checked['killUsed'])

    def test_ordinary_restart_never_sends_force_signals(self):
        with patch.object(daemon, 'managed_process') as capture, patch.object(daemon, 'force_stop') as stop:
            checked = self.restart()
        capture.assert_not_called()
        stop.assert_not_called()
        self.assertFalse(checked['forced'])
        self.assertEqual(self.cli.call_args_list[2][0][-1], 'restart')

    def test_unsafe_force_target_is_not_signalled_or_restarted(self):
        with patch.object(daemon, 'managed_process', side_effect=RuntimeError('ownership does not match')), \
                patch.object(daemon, 'force_stop') as stop:
            with self.assertRaisesRegex(RuntimeError, 'ownership does not match'):
                self.restart(force=True)
        stop.assert_not_called()
        self.assertEqual(self.cli.call_count, 1)
        self.rpc.call.assert_not_called()

    def test_force_request_starts_a_missing_daemon_without_signals(self):
        self.cli.side_effect = [result('  restart   Restart\n'), self.socket_failure(),
                               result(), result(json.dumps(self.version))]
        with patch.object(daemon, 'managed_process', return_value=None), patch.object(daemon, 'force_stop') as stop:
            checked = self.restart(ids=(None, (11, 2)), force=True)
        stop.assert_not_called()
        self.assertTrue(checked['started'])
        self.assertFalse(checked['forced'])

    def test_force_restart_stops_before_cli_when_running_server_is_not_verifiably_managed(self):
        self.cli.side_effect = [result('  restart   Restart\n'), result(json.dumps(self.version))]
        with patch.object(daemon, 'managed_process', return_value=None):
            with self.assertRaises(daemon.UnmanagedAppServer) as failure:
                self.restart(ids=(None, None), force=True)
        self.assertEqual(failure.exception.code, 'daemon-unmanaged')
        self.assertIn('will not terminate an unmanaged', str(failure.exception))
        self.assertEqual(self.cli.call_count, 2, 'do not invoke daemon restart against an unidentified server')
        self.rpc.call.assert_not_called()

    def test_codex_unmanaged_server_error_becomes_actionable_without_signalling(self):
        message = 'Error: app server is running but is not managed by codex app-server daemon'
        self.cli.side_effect = [result('  restart   Restart\n'), result(code=1, err=message)]
        with patch.object(daemon, 'managed_process', return_value=None):
            with self.assertRaises(daemon.UnmanagedAppServer) as failure:
                self.restart(ids=(None, None), force=False)
        self.assertEqual(failure.exception.code, 'daemon-unmanaged')
        self.assertIn('close the Codex session or editor', str(failure.exception))
        self.assertIn('fully disconnect that remote Codex session', str(failure.exception))
        self.assertEqual(self.cli.call_count, 2)
        self.rpc.call.assert_not_called()


class ForceStopTests(unittest.TestCase):
    def setUp(self):
        self.target = {'pid': 712345, 'bootId': 'boot', 'startTicks': 123, 'executable': 'codex'}

    def test_term_is_enough_when_the_captured_daemon_exits(self):
        with patch.object(daemon, 'managed_process', side_effect=[self.target, None]), \
                patch.object(daemon.os, 'pidfd_open', None, create=True), patch.object(daemon.os, 'kill') as kill:
            self.assertFalse(daemon.force_stop(Path('/selected'), self.target, grace=0))
        kill.assert_called_once_with(self.target['pid'], signal.SIGTERM)

    def test_stuck_daemon_gets_kill_after_the_bounded_term_grace(self):
        with patch.object(daemon, 'managed_process', side_effect=[self.target, self.target, self.target, None]), \
                patch.object(daemon.os, 'pidfd_open', None, create=True), patch.object(daemon.os, 'kill') as kill:
            self.assertTrue(daemon.force_stop(Path('/selected'), self.target, grace=0, kill_wait=0))
        self.assertEqual([c[0] for c in kill.call_args_list],
                         [(self.target['pid'], signal.SIGTERM), (self.target['pid'], getattr(signal, 'SIGKILL', 9))])

    def test_a_replacement_process_never_gets_a_signal(self):
        with patch.object(daemon, 'managed_process', return_value=dict(self.target, startTicks=999)), \
                patch.object(daemon.os, 'pidfd_open', None, create=True), patch.object(daemon.os, 'kill') as kill:
            self.assertFalse(daemon.force_stop(Path('/selected'), self.target, grace=0))
        kill.assert_not_called()

    def test_replacement_after_term_is_not_killed(self):
        replacement = dict(self.target, startTicks=999)
        with patch.object(daemon, 'managed_process', side_effect=[self.target, self.target, replacement]), \
                patch.object(daemon.os, 'pidfd_open', None, create=True), patch.object(daemon.os, 'kill') as kill:
            daemon.force_stop(Path('/selected'), self.target, grace=0)
        kill.assert_called_once_with(self.target['pid'], signal.SIGTERM)

    def test_permission_error_is_not_ignored(self):
        with patch.object(daemon, 'managed_process', return_value=self.target), \
                patch.object(daemon.os, 'pidfd_open', None, create=True), \
                patch.object(daemon.os, 'kill', side_effect=PermissionError('signal denied')):
            with self.assertRaisesRegex(PermissionError, 'signal denied'):
                daemon.force_stop(Path('/selected'), self.target, grace=0)

    def test_surviving_kill_is_not_reported_as_a_success(self):
        with patch.object(daemon, 'managed_process', return_value=self.target), \
                patch.object(daemon.os, 'pidfd_open', None, create=True), patch.object(daemon.os, 'kill'):
            with self.assertRaisesRegex(RuntimeError, 'did not stop after TERM and KILL'):
                daemon.force_stop(Path('/selected'), self.target, grace=0, kill_wait=0)

    @unittest.skipUnless(sys.platform == 'linux', 'Real signal escalation is Linux-only')
    def test_real_stuck_child_is_stopped_without_a_model_request(self):
        child = subprocess.Popen([sys.executable, '-c',
            "import signal,time; signal.signal(signal.SIGTERM,signal.SIG_IGN); print('ready',flush=True); time.sleep(30)"],
            stdout=subprocess.PIPE, text=True)
        try:
            self.assertEqual(child.stdout.readline().strip(), 'ready')
            target = dict(self.target, pid=child.pid)
            with patch.object(daemon, 'managed_process', side_effect=lambda *a, **k: target if child.poll() is None else None):
                self.assertTrue(daemon.force_stop(Path('/selected'), target, grace=0.05, kill_wait=2))
            self.assertEqual(child.wait(timeout=2), -signal.SIGKILL)
        finally:
            if child.poll() is None:
                child.kill()
            child.wait(timeout=5)
            child.stdout.close()


class ProcessIdentityTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name).resolve()
        self.proc = self.home / 'proc'
        self.pid = 712345
        self.process = self.proc / str(self.pid)
        self.process.mkdir(parents=True)
        self.uid = self.process.stat().st_uid
        self.stat = str(self.pid) + ' (codex) S ' + '0 ' * 18 + '123\n'
        (self.process / 'stat').write_text(self.stat)
        (self.process / 'cmdline').write_bytes(b'codex\0app-server\0--listen\0unix://\0--managed-daemon\0')
        boot = self.proc / 'sys/kernel/random/boot_id'
        boot.parent.mkdir(parents=True)
        boot.write_text('boot\n')
        self.record = {'pid': self.pid, 'processIdentity': {'bootId': 'boot', 'startTicks': 123}}
        self.pidfile = self.home / 'app-server-daemon/daemon.pid'
        self.pidfile.parent.mkdir()
        self.pidfile.write_text(json.dumps(self.record))
        self.exe = self.home / 'packages/app-server-daemon/releases/test/bin/codex'

    def capture(self, executable=None, uid=None, recorded=None):
        with patch.object(daemon.os, 'readlink', return_value=str(executable or self.exe)), \
                patch.object(daemon.os, 'getuid', return_value=self.uid if uid is None else uid, create=True):
            return daemon.managed_process(self.home, proc_root=self.proc, recorded=recorded)

    def test_owner_boot_start_ticks_package_and_managed_flag_must_match(self):
        self.assertEqual(self.capture(), {'pid': self.pid, 'bootId': 'boot', 'startTicks': 123, 'executable': str(self.exe)})

    def test_different_user_is_rejected(self):
        with self.assertRaisesRegex(RuntimeError, 'ownership or start identity'):
            self.capture(uid=self.uid + 1)

    def test_reused_pid_is_rejected(self):
        (self.process / 'stat').write_text(self.stat.replace('123\n', '124\n'))
        with self.assertRaisesRegex(RuntimeError, 'ownership or start identity'):
            self.capture()

    def test_pid_record_from_another_boot_is_rejected(self):
        self.record['processIdentity']['bootId'] = 'previous-boot'
        self.pidfile.write_text(json.dumps(self.record))
        with self.assertRaisesRegex(RuntimeError, 'ownership or start identity'):
            self.capture()

    def test_another_codex_home_cannot_be_targeted(self):
        with self.assertRaisesRegex(RuntimeError, 'outside the selected CODEX_HOME'):
            self.capture(executable=self.home.parent / 'another/packages/app-server-daemon/bin/codex')

    def test_independent_vscode_app_server_is_rejected(self):
        (self.process / 'cmdline').write_bytes(b'codex\0app-server\0--listen\0unix://\0')
        with self.assertRaisesRegex(RuntimeError, 'not the managed Codex app-server'):
            self.capture()

    def test_old_pid_only_record_is_not_enough_to_send_a_signal(self):
        self.pidfile.write_text(str(self.pid))
        with self.assertRaisesRegex(RuntimeError, 'ownership or start identity'):
            self.capture()

    def test_captured_process_is_still_checked_if_it_removes_its_pid_file(self):
        self.pidfile.unlink()
        self.assertEqual(self.capture(recorded=self.record)['pid'], self.pid)
        self.assertIsNone(self.capture())


if __name__ == '__main__':
    unittest.main()
