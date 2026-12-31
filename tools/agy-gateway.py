"""Remote Antigravity shared gateway (~/.gemini/config/config.json) manager.

Switches Antigravity IDE / shared gateway services between the user's original
Google login state and the local magpie gateway tunnel, with a single minimal
original snapshot and zero scattered .bak files.
"""
import copy
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import tempfile

CONFIG_REL = '.gemini/config/config.json'
MODEL = re.compile(r'[\w./:\[\]-]{1,128}')
LEVELS = ('low', 'medium', 'high', 'xhigh', 'max')

def home_path(value=None):
    """Normalize absent or string homes before pathlib operations."""
    return Path(value or os.path.expanduser('~')).expanduser().resolve()


def digest(raw):
    return hashlib.sha256(raw).hexdigest() if raw is not None else None


def path_at(home, relative=CONFIG_REL):
    home = home_path(home)
    if relative != CONFIG_REL:
        raise ValueError('Invalid Antigravity gateway configuration path')
    path = home / relative
    for part in (path,) + tuple(path.parents):
        if part == home:
            break
        if part.is_symlink():
            raise ValueError('Refusing symlink Antigravity gateway configuration: ' + relative)
    return path


def read_bytes(path):
    if path.is_symlink():
        raise ValueError('Refusing symlink Antigravity gateway configuration')
    try:
        if not path.is_file() and path.exists():
            raise ValueError('Antigravity gateway configuration is not a regular file')
        return path.read_bytes()
    except FileNotFoundError:
        return None


def load_obj(raw):
    value = json.loads((raw or b'{}').decode('utf-8-sig'))
    if not isinstance(value, dict):
        raise ValueError('Antigravity gateway configuration must be a JSON object')
    return value


def encoded(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + chr(10)).encode('utf-8')


def atomic_write(path, raw, mode=0o600):
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    if path.is_symlink():
        raise ValueError('Refusing symlink Antigravity gateway configuration')
    if raw is None:
        try:
            path.unlink()
        except FileNotFoundError:
            pass
        return
    fd, name = tempfile.mkstemp(prefix='.magpie-agygw-', dir=str(path.parent))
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


def state_dir(home):
    home = home_path(home)
    directory = home / '.config/magpie-panel/native/agy-gateway'
    if directory.resolve() != directory:
        raise ValueError('Refusing symlink Antigravity gateway state directory')
    return directory


def record_at(home):
    return state_dir(home) / 'record.json'


def backup_at(home):
    return state_dir(home) / 'config.original.bak'


def _unlink(path):
    try:
        path.unlink()
    except FileNotFoundError:
        pass


def build_models(models, metadata):
    items = []
    seen = set()
    for name in models:
        if name in seen:
            continue
        seen.add(name)
        entry = {'id': name, 'name': name, 'provider': 'gemini'}
        info = metadata.get(name, {}) if isinstance(metadata, dict) else {}
        if isinstance(info, dict):
            variants = info.get('variants', {})
            if isinstance(variants, dict):
                efforts = {v.get('reasoningEffort', k) for k, v in variants.items() if isinstance(v, dict)}
                levels = [lvl for lvl in LEVELS if lvl in efforts]
                if levels:
                    entry['thinkingLevels'] = levels
            limit = info.get('limit', {})
            if isinstance(limit, dict):
                if isinstance(limit.get('context'), int) and limit['context'] > 0:
                    entry['contextWindow'] = limit['context']
                if isinstance(limit.get('output'), int) and limit['output'] > 0:
                    entry['maxOutputTokens'] = limit['output']
        items.append(entry)
    return items


def cloud_gateway(value):
    if not isinstance(value, dict):
        raise ValueError('Invalid cloud Magpie gateway')
    base = value.get('baseUrl', '')
    key = value.get('apiKey', '')
    if (not isinstance(base, str) or not re.fullmatch(r'https://[A-Za-z0-9.-]+(?::[0-9]+)?(?:/[A-Za-z0-9._~/-]*)?', base)
            or base.endswith(('/models', '/v1beta')) or any(part in ('.', '..') for part in base.split('/'))
            or not isinstance(key, str) or not re.fullmatch(r'[!-~]{1,4096}', key)):
        raise ValueError('Invalid cloud Magpie gateway')
    return {'url': base.rstrip('/'), 'baseUrl': base.rstrip('/'), 'apiKey': key, 'provider': 'gemini'}


def gateway_block(port, model, models, metadata, gateway=None):
    connection = gateway or {'url': 'http://127.0.0.1:%d' % port, 'baseUrl': 'http://127.0.0.1:%d' % port,
                             'apiKey': 'magpie', 'provider': 'gemini'}
    return {
        'enabled': True,
        'managedBy': 'magpie-ssh-panel',
        **connection,
        'defaultModel': model,
        'models': build_models(models, metadata),
    }


def apply_config(raw, port, model, models, metadata, gateway=None):
    config = load_obj(raw)
    config['gateway'] = gateway_block(port, model, models, metadata, gateway)
    return encoded(config)


def gateway_hash(raw):
    gateway = load_obj(raw).get('gateway')
    return digest(json.dumps(gateway, sort_keys=True).encode()) if isinstance(gateway, dict) else None


def gateway_matches(raw, record):
    return bool(record.get('gatewayHash')) and gateway_hash(raw) == record['gatewayHash']


def status(home):
    home = home_path(home)
    record = load_obj(read_bytes(record_at(home)))
    active = bool(record.get('active'))
    cfg_path = path_at(home)
    try:
        current_raw = read_bytes(cfg_path)
    except Exception:
        current_raw = None
        read_error = True
    else:
        read_error = False
    changed = active and digest(current_raw) != record.get('appliedHash')
    count = record.get('count', 0) if active else 0
    try:
        conflict = bool(changed and (read_error or not gateway_matches(current_raw, record)))
    except Exception:
        conflict = bool(changed)
    cloud = bool(record.get('cloud')) if active else False
    return {
        'active': active,
        'mode': 'direct' if cloud else 'gateway' if active else 'original',
        'cloud': cloud,
        'provider': 'magpie-cloud' if cloud else None,
        'changed': bool(changed),
        'conflict': conflict,
        'canRestore': active and not conflict and (record.get('cloud') or not changed),
        'model': record.get('model') if active else None,
        'port': record.get('port') if active and not cloud else None,
        'count': count,
        'file': str(cfg_path),
    }


def dispatch(request, home, transaction=None):
    home = home_path(home)
    action = request.get('action')
    if action not in ('apply', 'agy-gateway-cloud', 'restore', 'agy-gateway-catalog'):
        raise ValueError('Invalid Antigravity gateway action')
    rec_path = record_at(home)
    record = load_obj(read_bytes(rec_path))
    active = bool(record.get('active'))
    if action == 'restore' and request.get('cloudOnly') and not (active and record.get('cloud')):
        return {'skipped': True}
    if action == 'apply' and request.get('requireCloudRestore') and active and record.get('cloud'):
        raise ValueError('Restore the cloud Magpie configuration before enabling the SSH tunnel')
    def persist(path, raw, mode=0o600):
        if transaction is None:
            atomic_write(path, raw, mode)
        else:
            transaction.write(atomic_write, path, raw, mode)
    cfg_path = path_at(home)
    current_raw = read_bytes(cfg_path)

    if action == 'agy-gateway-catalog' and not active:
        return {'skipped': True, 'native': status(home)}
    if action == 'agy-gateway-catalog' and record.get('cloud'):
        return {'skipped': True, 'native': status(home)}
    if action == 'restore' and not active:
        raise ValueError('No active Antigravity gateway configuration to restore')

    force = bool(request.get('force'))
    edited = active and digest(current_raw) != record.get('appliedHash')
    compatible = gateway_matches(current_raw, record) if active else False
    if edited and not compatible and not force:
        raise ValueError('Antigravity gateway configuration changed after activation; refusing overwrite')

    if action == 'restore':
        if record.get('originalExists'):
            original_raw = read_bytes(backup_at(home))
            if original_raw is None or digest(original_raw) != record.get('originalHash'):
                raise ValueError('Antigravity gateway original snapshot missing or changed; refusing restore')
            if current_raw is not None and digest(current_raw) != record.get('appliedHash'):
                # Preserve unrelated user edits made after activation; restore only the gateway field.
                orig_obj = load_obj(original_raw)
                cur_obj = load_obj(current_raw)
                if 'gateway' in orig_obj:
                    cur_obj['gateway'] = copy.deepcopy(orig_obj['gateway'])
                else:
                    cur_obj.pop('gateway', None)
                restored_raw = original_raw if cur_obj == orig_obj else encoded(cur_obj)
            else:
                restored_raw = original_raw
            persist(cfg_path, restored_raw, record.get('originalMode', 0o600))
        else:
            if current_raw is not None:
                cur_obj = load_obj(current_raw)
                cur_obj.pop('gateway', None)
                if cur_obj:
                    persist(cfg_path, encoded(cur_obj), record.get('originalMode', 0o600))
                else:
                    persist(cfg_path, None)
        persist(backup_at(home), None)
        record['active'] = False
        persist(rec_path, encoded(record))
        return {'restored': True, 'native': status(home)}

    port = record.get('port') if action == 'agy-gateway-catalog' else request.get('port', 3425)
    if action == 'agy-gateway-catalog' and record.get('cloud'):
        port = 3425
    if type(port) is not int or not 1024 <= port <= 65535:
        raise ValueError('Invalid Antigravity gateway port')
    models = list(dict.fromkeys(request.get('extra') or []))
    if any(not isinstance(m, str) or not MODEL.fullmatch(m) for m in models):
        raise ValueError('Invalid Antigravity gateway model ID')
    model = record.get('model') if action == 'agy-gateway-catalog' else request.get('model', '')
    if action == 'agy-gateway-catalog' and models and model not in models:
        model = models[0]
    if not isinstance(model, str) or not MODEL.fullmatch(model):
        raise ValueError('Invalid Antigravity gateway model')
    if action == 'apply' and model not in models:
        models.insert(0, model)

    if not active:
        # Validate the source before replacing the fixed snapshot.
        load_obj(current_raw)
        mode = stat.S_IMODE(cfg_path.stat().st_mode) if current_raw is not None else 0o600
        if current_raw is not None:
            persist(backup_at(home), current_raw)
        record = {
            'originalExists': current_raw is not None,
            'originalHash': digest(current_raw),
            'originalMode': mode,
        }
    else:
        mode = record.get('originalMode', 0o600)

    gateway = None
    if action == 'agy-gateway-cloud':
        gateway = cloud_gateway(request.get('gateway'))
    elif action == 'agy-gateway-catalog' and record.get('cloud'):
        current_gateway = load_obj(current_raw).get('gateway')
        if not isinstance(current_gateway, dict):
            raise ValueError('Cloud Magpie Antigravity gateway configuration is missing')
        gateway = {key: current_gateway[key] for key in ('url', 'baseUrl', 'apiKey', 'provider') if key in current_gateway}
    updated = apply_config(current_raw, port, model, models, request.get('metadata') or {}, gateway)
    if load_obj(updated) == load_obj(current_raw):
        updated = current_raw
    changed = current_raw != updated
    if changed:
        if read_bytes(cfg_path) != current_raw:
            raise ValueError('Configuration changed after activation; refusing concurrent gateway update')
        persist(cfg_path, updated, 0o600 if action == 'agy-gateway-cloud' else mode)
    record.update(
        active=True,
        port=port,
        model=model,
        count=len(models),
        cloud=action == 'agy-gateway-cloud',
        appliedHash=record['appliedHash'] if edited and compatible else digest(updated),
        gatewayHash=gateway_hash(updated),
    )
    persist(rec_path, encoded(record))
    return {
        'applied': action in ('apply', 'agy-gateway-cloud'),
        'changed': changed,
        'model': model,
        'port': port,
        'count': len(models),
        'native': status(home),
    }
