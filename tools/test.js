'use strict';
// One portable entry point. Tests use synthetic homes and stub external clients.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, env: { ...process.env, CODEX_HOME: '', MAGPIE_NATIVE_HOME: '', PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' }, stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
  return result;
}
function python() {
  const candidates = process.env.PYTHON ? [[process.env.PYTHON, []]] : process.platform === 'win32'
    ? [['python', []], ['py', ['-3']], ['python3', []]] : [['python3', []], ['python', []]];
  for (const [command, args] of candidates) {
    const result = spawnSync(command, [...args, '-B', '-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 7) else 1)'], { windowsHide: true, timeout: 10000, stdio: 'ignore' });
    if (result.status === 0) return [command, args];
  }
  throw new Error('Python 3.7+ is required. Set PYTHON to the interpreter path if needed.');
}
if (!process.argv.includes('--python-only')) {
  for (const file of ['server.js', 'i18n.js', 'tools/test.js', 'tools/agy-magpie-acp.mjs', 'tools/agy-magpie-acp.test.mjs', 'tools/sync-t3-antigravity.mjs', 'tools/sync-t3-antigravity.test.mjs']) run(process.execPath, ['--check', file]);
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  for (const match of html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)) new vm.Script(match[1]);
  console.log('JavaScript and UI syntax passed');
}
const [command, args] = python();
run(command, [...args, '-B', '-c', "import ast, pathlib; files=list(pathlib.Path('tools').rglob('*.py'))+list(pathlib.Path('.').glob('*.py')); [ast.parse(p.read_text(encoding='utf-8-sig'),filename=str(p)) for p in files]; print('Python syntax passed')"]);
if (!process.argv.includes('--check-only')) {
  if (!process.argv.includes('--python-only')) {
    run(process.execPath, ['--test', '--test-reporter=spec', 'server.test.js']);
    run(process.execPath, ['--test', '--test-reporter=spec', 'tools/agy-magpie-acp.test.mjs']);
    run(process.execPath, ['--test', '--test-reporter=spec', 'tools/sync-t3-antigravity.test.mjs']);
  }
  for (const file of ['native-cli.test.py', 'tools/agy-config.test.py', 'tools/agy-gateway.test.py', 'tools/codex-daemon.test.py', 'tools/config.test.py', 'tools/codex-history-repair/repair.test.py', 'tools/codex-history-repair/local.test.py', 'tools/codex-history-repair/backups.test.py']) {
    console.log('\n' + file);
    run(command, [...args, '-S', '-B', file]);
  }
}
