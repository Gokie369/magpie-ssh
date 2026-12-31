"""Opt-in agy session settings and reversible shell integration, without Google credentials.

The real agy binary speaks Gemini to the remote loopback gateway. Google login,
shared desktop gateway and the user's normal settings remain separate.
"""
import copy
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import tempfile

SETTINGS = '.gemini/antigravity-cli/magpie-ssh-settings.json'
USER_SETTINGS = '.gemini/antigravity-cli/settings.json'
PROFILES = ('.bashrc', '.bash_profile', '.bash_login', '.profile', '.zshrc')
BEGIN = b'# >>> magpie-ssh agy >>>'
END = b'# <<< magpie-ssh agy <<<'
MODEL = re.compile(r'[\w./:\[\]-]{1,128}')
LEVELS = ('low', 'medium', 'high', 'xhigh', 'max')

def home_path(value=None):
    """Normalize absent or string homes before pathlib operations."""
    return Path(value or os.path.expanduser('~')).expanduser().resolve()


def digest(raw):
    return hashlib.sha256(raw).hexdigest() if raw is not None else None


def path_at(home, relative):
    if relative not in PROFILES + (SETTINGS, USER_SETTINGS, '.gemini/config/config.json'):
        raise ValueError('Invalid agy configuration path')
    path = home / relative
    for part in (path,) + tuple(path.parents):
        if part == home:
            break
        if part.is_symlink():
            raise ValueError('Refusing symlink agy configuration: ' + relative)
    return path


def read(path):
    if path.is_symlink():
        raise ValueError('Refusing symlink agy configuration')
    try:
        if not path.is_file() and path.exists():
            raise ValueError('agy configuration is not a regular file')
        return path.read_bytes()
    except FileNotFoundError:
        return None


def obj(raw):
    value = json.loads((raw or b'{}').decode('utf-8-sig'))
    if not isinstance(value, dict):
        raise ValueError('agy settings must be a JSON object')
    return value


def encoded(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + '\n').encode('utf-8')


def managed_settings_hash(raw):
    """Hash only the Antigravity CLI fields managed by this integration."""
    config = obj(raw)
    custom_config = config.get('customModelsConfig', {})
    if not isinstance(custom_config, dict):
        raise ValueError('agy customModelsConfig must be an object')
    custom = custom_config.get('customModels', {})
    if not isinstance(custom, dict):
        raise ValueError('agy customModels must be an object')
    managed = {
        'modelProvider': config.get('modelProvider'),
        'magpieModels': {key: value for key, value in custom.items() if isinstance(key, str) and key.startswith('magpie/')},
        'gateway': config.get('gateway'),
    }
    return digest(json.dumps(managed, ensure_ascii=False, sort_keys=True).encode('utf-8'))


def restore_settings(current_raw, original_raw, imported_custom=None):
    """Restore integration fields and retain unrelated CLI settings and models."""
    current = obj(current_raw)
    original = obj(original_raw) if original_raw is not None else {}
    current_custom_config = current.setdefault('customModelsConfig', {})
    original_custom_config = original.get('customModelsConfig', {})
    if not isinstance(current_custom_config, dict) or not isinstance(original_custom_config, dict):
        raise ValueError('agy customModelsConfig must be an object for safe restore')
    current_custom = current_custom_config.setdefault('customModels', {})
    original_custom = original_custom_config.get('customModels', {})
    if not isinstance(current_custom, dict) or not isinstance(original_custom, dict):
        raise ValueError('agy customModels must be an object for safe restore')
    for key in list(current_custom):
        if isinstance(key, str) and key.startswith('magpie/'):
            current_custom.pop(key)
    for key, value in original_custom.items():
        if isinstance(key, str) and key.startswith('magpie/'):
            current_custom[key] = copy.deepcopy(value)
    for key, value in (imported_custom or {}).items():
        if key not in original_custom and current_custom.get(key) == value:
            current_custom.pop(key, None)
    if not current_custom and not original_custom:
        current_custom_config.pop('customModels', None)
        if not current_custom_config and not isinstance(original.get('customModelsConfig'), dict):
            current.pop('customModelsConfig', None)

    if 'modelProvider' in original:
        current['modelProvider'] = copy.deepcopy(original['modelProvider'])
    else:
        current.pop('modelProvider', None)
    selected = current.get('model')
    if isinstance(selected, str) and selected.startswith('magpie/'):
        if 'model' in original:
            current['model'] = copy.deepcopy(original['model'])
        else:
            current.pop('model', None)
    if 'gateway' in original:
        current['gateway'] = copy.deepcopy(original['gateway'])
    else:
        current.pop('gateway', None)
    return original_raw if current == original else encoded(current)


def write(path, raw, mode=0o600):
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    if path.is_symlink():
        raise ValueError('Refusing symlink agy configuration')
    if raw is None:
        _unlink(path)
        return
    fd, name = tempfile.mkstemp(prefix='.magpie-agy-', dir=str(path.parent))
    try:
        with os.fdopen(fd, 'wb') as handle:
            handle.write(raw)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(name, mode)
        os.replace(name, str(path))
    finally:
        if os.path.exists(name):
            os.unlink(name)


def _unlink(path):
    try:
        path.unlink()
    except FileNotFoundError:
        pass


def state_dir(home):
    home = home_path(home)
    directory = home / '.config/magpie-panel/native/agy'
    if directory.resolve() != directory:
        raise ValueError('Refusing symlink agy state directory')
    return directory


def record_at(home):
    return state_dir(home) / 'record.json'


def backup_at(home, relative):
    return state_dir(home) / (hashlib.sha256(relative.encode()).hexdigest()[:16] + '.original.bak')


def baseline(home, relative, saved):
    raw = read(backup_at(home, relative)) if saved.get('exists') else None
    if digest(raw) != saved.get('hash'):
        raise ValueError('agy original backup missing or changed; refusing overwrite')
    return raw


def snapshot(home, relative):
    path = path_at(home, relative)
    raw = read(path)
    return raw, {'exists': raw is not None, 'hash': digest(raw),
                 'mode': stat.S_IMODE(path.stat().st_mode) if raw is not None else 0o600}


def without_block(raw):
    raw = raw or b''
    if raw.count(BEGIN) != raw.count(END) or raw.count(BEGIN) > 1:
        raise ValueError('Malformed magpie-ssh agy shell block; merge manually')
    if BEGIN not in raw:
        return raw
    lines = raw.splitlines(keepends=True)
    starts = [i for i, line in enumerate(lines) if line.rstrip(b'\r\n') == BEGIN]
    ends = [i for i, line in enumerate(lines) if line.rstrip(b'\r\n') == END]
    if len(starts) != 1 or len(ends) != 1 or ends[0] <= starts[0]:
        raise ValueError('Malformed magpie-ssh agy shell block; merge manually')
    return b''.join(lines[:starts[0]] + lines[ends[0] + 1:])


def shell_block(port):
    # Do not export variables into the user's shell or eval a value read from disk.
    return (BEGIN.decode() + '''
unalias agy 2>/dev/null || true
agy() {
  local _mps_a _mps_m _mps_custom _mps_settings
  _mps_settings="$HOME/.gemini/antigravity-cli/magpie-ssh-settings.json"
  if [ ! -f "$_mps_settings" ]; then command agy "$@"; return; fi
  _mps_custom=0
  for _mps_a in "$@"; do
    case "$_mps_a" in
      remote-control|--remote-control|--remote-control=*|-remote-control|usage|login|logout|update|install|help|--help|-h|--version|plugin|plugins|mcp|conversations|--settings|--settings=*) command agy "$@"; return ;;
      --model|--model=*|-model|-model=*) _mps_custom=1 ;;
    esac
  done
  _mps_m=$(python3 -c 'import json,sys; v=json.load(open(sys.argv[1],encoding="utf-8")); m=v.get("model",""); sys.exit("Invalid agy gateway model") if not isinstance(m,str) or not m.startswith("magpie/") else print(m)' "$_mps_settings") || return
  if [ "$_mps_custom" = 0 ]; then set -- --model "$_mps_m" "$@"; fi
  _mps_url=$(python3 -c 'import json,sys; v=json.load(open(sys.argv[1],encoding="utf-8")); print(v.get("gateway",{}).get("baseUrl",""))' "$_mps_settings") || return
  _mps_key=$(python3 -c 'import json,sys; v=json.load(open(sys.argv[1],encoding="utf-8")); print(v.get("gateway",{}).get("apiKey",""))' "$_mps_settings") || return
  if [ -n "$_mps_url" ] && [ -n "$_mps_key" ]; then
    GOOGLE_GEMINI_BASE_URL="$_mps_url" GEMINI_API_KEY="$_mps_key" command agy --settings "$_mps_settings" "$@"
    return
  fi
  GEMINI_API_KEY=magpie GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:''' + str(port) + ''' command agy --settings "$_mps_settings" "$@"
}
''' + END.decode() + '\n').encode('utf-8')


def profile_paths(home):
    result = ['.bashrc']
    result.append(next((name for name in PROFILES[1:4] if path_at(home, name).exists()), '.profile'))
    if (home / '.zshrc').exists() or os.path.basename(os.environ.get('SHELL', '')) == 'zsh':
        result.append('.zshrc')
    return result


def configured(raw, model, models, metadata, own, gateway=None, keep_gateway=False):
    config = obj(raw)
    custom_config = config.setdefault('customModelsConfig', {})
    if not isinstance(custom_config, dict):
        raise ValueError('agy customModelsConfig must be an object')
    previous = custom_config.get('customModels', {})
    own_config = own.get('customModelsConfig', {})
    if not isinstance(own_config, dict):
        raise ValueError('agy customModelsConfig must be an object')
    user_custom = own_config.get('customModels', {})
    if not isinstance(previous, dict) or not isinstance(user_custom, dict):
        raise ValueError('agy customModels must be an object')
    custom = {k: copy.deepcopy(v) for k, v in dict(user_custom, **previous).items() if not k.startswith('magpie/')}
    for name in models:
        key = 'magpie/' + name
        custom[key] = {'apiProvider': 'API_PROVIDER_GOOGLE_GEMINI', 'modelName': name}
        info = metadata.get(name, {})
        variants = info.get('variants', {}) if isinstance(info, dict) else {}
        efforts = {v.get('reasoningEffort', k) for k, v in variants.items() if isinstance(v, dict)} if isinstance(variants, dict) else set()
        levels = [level for level in LEVELS if level in efforts]
        if len(levels) > 1:
            for level in levels:
                custom[key + ':' + level] = dict(custom[key], thinkingLevel=level)
    custom_config['customModels'] = custom
    config['modelProvider'] = 'gemini'
    config['model'] = model
    if gateway is not None:
        config['gateway'] = gateway
    elif not keep_gateway:
        config.pop('gateway', None)
    return encoded(config)


def cloud_gateway(value):
    if not isinstance(value, dict):
        raise ValueError('Invalid cloud Magpie gateway')
    base = value.get('baseUrl', '')
    key = value.get('apiKey', '')
    if (not isinstance(base, str) or not re.fullmatch(r'https://[A-Za-z0-9.-]+(?::[0-9]+)?(?:/[A-Za-z0-9._~/-]*)?', base)
            or base.endswith(('/models', '/v1beta')) or any(part in ('.', '..') for part in base.split('/'))
            or not isinstance(key, str) or not re.fullmatch(r'[!-~]{1,4096}', key)):
        raise ValueError('Invalid cloud Magpie gateway')
    return {'baseUrl': base.rstrip('/'), 'apiKey': key}


def check_cli(home, cloud=False):
    result = subprocess.run(['bash', '-lic', '''
if [ -n "${AGY_LLM_GATEWAY_URL:-}" ]; then echo AGY_GATEWAY_OVERRIDE; exit 3; fi
command -v agy >/dev/null 2>&1 || exit 4
agy --help
'''], capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=20)
    if 'AGY_GATEWAY_OVERRIDE' in result.stdout:
        raise ValueError('AGY_LLM_GATEWAY_URL overrides agy; remove the conflicting gateway before connecting')
    if result.returncode == 4:
        raise ValueError('Antigravity CLI (agy) is not installed or is not available in the login shell PATH')
    if result.returncode or '--settings' not in result.stdout + result.stderr:
        raise ValueError('Installed Antigravity CLI (agy) must support --settings; update agy before connecting')
    shared = obj(read(path_at(home, '.gemini/config/config.json')))
    if not cloud and isinstance(shared.get('gateway'), dict) and shared['gateway'].get('enabled'):
        raise ValueError('Antigravity shared gateway is enabled; disconnect it before using the separate agy configuration')


def user_model_cleanup(home, record, session):
    """agy /model may write its pick into user settings despite --settings.

    Retain the chosen gateway key in our session file and put only the user's
    model field back. Unrelated edits/login data are never overwritten.
    """
    raw = read(path_at(home, USER_SETTINGS))
    current = obj(raw)
    selected = current.get('model')
    custom = obj(session).get('customModelsConfig', {}).get('customModels', {})
    if not isinstance(selected, str) or not selected.startswith('magpie/') or selected not in custom:
        return None, None
    original = baseline(home, USER_SETTINGS, record['userSettings'])
    own = obj(original)
    if 'model' in own:
        current['model'] = own['model']
    else:
        current.pop('model', None)
    return selected, (USER_SETTINGS, original if current == own else encoded(current))


def commit(home, changes, record, transaction=None):
    before = {name: snapshot(home, name) for name in changes}
    written = []
    try:
        for name, raw in changes.items():
            path = path_at(home, name)
            old, saved = before[name]
            if read(path) != old:
                raise ValueError('agy configuration changed concurrently; retry')
            if raw == old:
                continue
            mode = 0o600 if name == SETTINGS and record.get('cloud') else saved['mode']
            if transaction is None:
                _unlink(Path(str(path) + '.magpie-panel.bak'))
                write(path, raw, mode)
            else:
                transaction.write(write, path, raw, mode)
            written.append(name)
        if transaction is None:
            write(record_at(home), encoded(record))
        else:
            transaction.write(write, record_at(home), encoded(record))
    except Exception:
        if transaction is not None:
            raise
        for name in reversed(written):
            if read(path_at(home, name)) == changes[name]:
                write(path_at(home, name), before[name][0], before[name][1]['mode'])
        raise


def integration_intact(name, raw, record):
    if name == SETTINGS and raw is not None:
        # Model selection and unrelated settings may change while the CLI runs.
        # Keep protecting the provider and the exact Magpie routes we installed.
        saved = record['files'][SETTINGS]
        managed_hash = saved.get('managedHash')
        if managed_hash:
            if managed_settings_hash(raw) != managed_hash:
                return False
            config = obj(raw)
            key = config.get('model')
            custom = config.get('customModelsConfig', {}).get('customModels', {})
            return (isinstance(key, str) and key.startswith('magpie/') and isinstance(custom, dict)
                    and key in custom)
        # Older activation records use the previous exact-file validation.
        config = obj(raw)
        key = config.get('model')
        custom = config.get('customModelsConfig', {})
        models = custom.get('customModels') if isinstance(custom, dict) else None
        if not isinstance(key, str) or not key.startswith('magpie/') or not isinstance(models, dict) or key not in models:
            return False
        config['model'] = record.get('selectedKey')
        return digest(encoded(config)) == record['files'][SETTINGS].get('appliedHash')
    return (name in PROFILES and raw is not None and raw.count(BEGIN) == 1 and raw.count(END) == 1
            and shell_block(record['port']) in raw)


def status(home):
    home = home_path(home)
    record = obj(read(record_at(home)))
    active = bool(record.get('active'))
    changed = conflict = False
    if active:
        for name, saved in record.get('files', {}).items():
            try:
                raw = read(path_at(home, name))
                if digest(raw) != saved.get('appliedHash'):
                    changed = True
                    intact = integration_intact(name, raw, record)
                    if not intact:
                        conflict = True
            except Exception:
                changed = True
                conflict = True
    model = record.get('model') if active else None
    if active:
        try:
            config = obj(read(path_at(home, SETTINGS)))
            key = config.get('model')
            custom_config = config.get('customModelsConfig', {})
            custom = custom_config.get('customModels', {}) if isinstance(custom_config, dict) else {}
            entry = custom.get(key, {}) if isinstance(custom, dict) and isinstance(key, str) else {}
            if isinstance(entry, dict) and isinstance(entry.get('modelName'), str):
                model = entry['modelName']
        except Exception:
            pass
    cloud = bool(record.get('cloud')) if active else False
    return {'active': active, 'mode': 'direct' if cloud else 'gateway' if active else 'original',
            'cloud': cloud, 'provider': 'magpie-cloud' if cloud else None,
            'changed': changed, 'conflict': conflict, 'canRestore': active and not conflict and (record.get('cloud') or not changed),
            'model': model, 'port': record.get('port') if active and not cloud else None,
            'file': str(home / SETTINGS), 'profiles': [str(home / name) for name in record.get('files', {}) if name in PROFILES]}


def dispatch(request, home, transaction=None):
    home = home_path(home)
    action = request.get('action')
    record_file = record_at(home)
    record = obj(read(record_file))
    active = bool(record.get('active'))
    if action == 'restore' and request.get('cloudOnly') and not (active and record.get('cloud')):
        return {'skipped': True}
    if action == 'apply' and request.get('requireCloudRestore') and active and record.get('cloud'):
        raise ValueError('Restore the cloud Magpie configuration before enabling the SSH tunnel')
    if active and (not isinstance(record.get('files'), dict) or SETTINGS not in record['files'] or
                   not isinstance(record.get('userSettings'), dict)):
        raise ValueError('Invalid agy activation state; restore the state backup before editing')
    if action == 'agy-catalog' and not active:
        return {'skipped': True, 'native': status(home)}
    if action == 'agy-catalog' and record.get('cloud'):
        return {'skipped': True, 'native': status(home)}
    if action not in ('apply', 'agy-cloud', 'restore', 'agy-catalog'):
        raise ValueError('Invalid agy action')
    if action == 'restore' and not active:
        raise ValueError('No active agy configuration to restore')
    if active:
        for name, saved in record.get('files', {}).items():
            baseline(home, name, saved)
            current_raw = read(path_at(home, name))
            if digest(current_raw) == saved.get('appliedHash') or request.get('force'):
                continue
            if (action not in ('agy-catalog', 'agy-cloud') and not request.get('cloudOnly')) or not integration_intact(name, current_raw, record):
                raise ValueError('Configuration changed after activation; refusing agy overwrite')
    changes = {}
    if action == 'restore':
        session = read(path_at(home, SETTINGS))
        _, cleanup = user_model_cleanup(home, record, session)
        for name, saved in record['files'].items():
            current = read(path_at(home, name))
            original = baseline(home, name, saved)
            if name in PROFILES and current is not None and digest(current) != saved.get('appliedHash'):
                changes[name] = without_block(current)
            elif name == SETTINGS and current is not None:
                try:
                    user_original = baseline(home, USER_SETTINGS, record['userSettings']) if record.get('userSettings') else None
                    user_custom_config = obj(user_original).get('customModelsConfig', {}) if user_original is not None else {}
                    imported_custom = user_custom_config.get('customModels', {}) if isinstance(user_custom_config, dict) else {}
                    changes[name] = restore_settings(current, original, imported_custom)
                except Exception:
                    if not request.get('force'):
                        raise
                    changes[name] = original
            else:
                changes[name] = original
        if cleanup:
            changes[cleanup[0]] = cleanup[1]
        record['active'] = False
        commit(home, changes, record, transaction)
        return {'restored': True, 'native': status(home)}
    port = record.get('port') if action == 'agy-catalog' else request.get('port', 3425)
    if type(port) is not int or not 1024 <= port <= 65535:
        raise ValueError('Invalid agy port')
    models = list(dict.fromkeys(request.get('extra') or []))
    if any(not isinstance(m, str) or not MODEL.fullmatch(m) for m in models):
        raise ValueError('Invalid agy model ID')
    model = record.get('model') if action == 'agy-catalog' else request.get('model', '')
    if not isinstance(model, str) or not MODEL.fullmatch(model):
        raise ValueError('Invalid agy model')
    current = read(path_at(home, SETTINGS))
    own = obj(read(path_at(home, USER_SETTINGS)))
    gateway = cloud_gateway(request.get('gateway')) if action == 'agy-cloud' else None
    if action in ('apply', 'agy-cloud'):
        if action == 'agy-cloud':
            check_cli(home, cloud=True)
        else:
            check_cli(home)
        profiles = list(dict.fromkeys([name for name in record.get('files', {}) if name in PROFILES] + profile_paths(home)))
        for name in profiles:
            original = without_block(read(path_at(home, name)))
            if re.search(rb'(?m)^\s*(?:function\s+agy\b|agy\s*\(\)|alias\s+agy[=\s])|# >>> magpie agy >>>', original):
                raise ValueError('An existing agy alias/function is present; remove it before connecting')
            if original.startswith(b'#!') and b'\n' in original:
                first, rest = original.split(b'\n', 1)
                changes[name] = first + b'\n' + shell_block(port) + rest
            else:
                changes[name] = shell_block(port) + original
        if not active:
            record = {'files': {}}
            user_raw, user_saved = snapshot(home, USER_SETTINGS)
            if user_raw is not None:
                if transaction is None:
                    write(backup_at(home, USER_SETTINGS), user_raw)
                else:
                    transaction.write(write, backup_at(home, USER_SETTINGS), user_raw)
            record['userSettings'] = user_saved
    selected, cleanup = user_model_cleanup(home, record, current) if active else (None, None)
    key = (selected or obj(current).get('model')) if action == 'agy-catalog' else 'magpie/' + model
    allowed = {'magpie/' + name for name in models}
    if action == 'agy-catalog' and key not in allowed and key and key.rsplit(':', 1)[0] not in allowed:
        key = 'magpie/' + (models[0] if models else model)
    if action in ('apply', 'agy-cloud') and model not in models:
        models.insert(0, model)
    keep_gateway = action == 'agy-catalog'
    changes[SETTINGS] = configured(current, key, models, request.get('metadata') or {}, own, gateway, keep_gateway)
    if cleanup:
        changes[cleanup[0]] = cleanup[1]
    for name in changes:
        if name == USER_SETTINGS:
            continue
        if name not in record['files']:
            raw, saved = snapshot(home, name)
            if raw is not None:
                if transaction is None:
                    write(backup_at(home, name), raw, saved['mode'])
                else:
                    transaction.write(write, backup_at(home, name), raw, saved['mode'])
            record['files'][name] = saved
        record['files'][name]['appliedHash'] = digest(changes[name])
        if name == SETTINGS:
            record['files'][name]['managedHash'] = managed_settings_hash(changes[name])
    result_config = obj(changes[SETTINGS])
    entry = result_config['customModelsConfig']['customModels'].get(key, {})
    record.update(active=True, port=port, model=entry.get('modelName', model), selectedKey=key,
                  cloud=action == 'agy-cloud')
    commit(home, changes, record, transaction)
    result = {'applied': action in ('apply', 'agy-cloud'), 'changed': current != changes[SETTINGS],
              'model': record['model'], 'port': port, 'count': len(models), 'native': status(home)}
    return result
