"""One versioned market registry shared with the Node collector."""
import hashlib
import json
from pathlib import Path

_bytes = (Path(__file__).resolve().parents[2] / 'config/stat_markets.json').read_bytes()
_registry = json.loads(_bytes)
STAT_MARKET_VERSION = _registry.get('version')
STAT_MARKET_HASH = hashlib.sha256(_bytes).hexdigest()
if STAT_MARKET_VERSION != 'stat-markets-v1' or not isinstance(_registry.get('markets'), dict):
    raise ValueError('Unsupported stat-market registry')

_names, _configs, STAT_MAP = {}, {}, {}


def _normalize(value):
    return ' '.join(value.split()).lower() if isinstance(value, str) else ''


for _canonical, _market in _registry['markets'].items():
    if not isinstance(_market.get('aliases'), list) or _market.get('type') not in ('simple', 'fantasy', 'derived'):
        raise ValueError('Invalid stat-market definition')
    if _market['type'] == 'derived':
        if _market.get('formula') not in ('2PM', '2PA'):
            raise ValueError('Invalid derived-stat formula')
    elif not isinstance(_market.get('keys'), list) or not _market['keys'] or not all(isinstance(key, str) for key in _market['keys']):
        raise ValueError('Invalid stat-market columns')
    _configs[_canonical] = {key: value for key, value in _market.items() if key != 'aliases'}
    for _label in [_canonical, *_market['aliases']]:
        _key = _normalize(_label)
        if not _key or (_key in _names and _names[_key] != _canonical):
            raise ValueError('Conflicting stat-market names')
        _names[_key] = _canonical
        STAT_MAP[_label] = _configs[_canonical]


def canonical_stat_type(value):
    return _names.get(_normalize(value))


def get_stat_config(value):
    return _configs.get(canonical_stat_type(value))
