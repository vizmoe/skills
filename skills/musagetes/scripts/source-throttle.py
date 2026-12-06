#!/usr/bin/env python3
"""Read-only scheduling decisions for musagetes' externally executed requests."""
from __future__ import annotations

import argparse
import copy
from datetime import timezone
from email.utils import parsedate_to_datetime
import fcntl
import json
import math
import os
from pathlib import Path
import random
import re
import sys
import tempfile
import time
from urllib.parse import urlsplit

sys.dont_write_bytecode = True


def number(value, name, *, positive=False):
    if (isinstance(value, bool) or not isinstance(value, (int, float))
            or not math.isfinite(value) or value < 0 or (positive and value == 0)):
        raise ValueError(f'{name} must be a finite {"positive" if positive else "nonnegative"} number.')
    return value


def integer(value, name, *, positive=False):
    number(value, name, positive=positive)
    if not isinstance(value, int):
        raise ValueError(f'{name} must be an integer.')
    return value


def _expand_response_keys(item):
    if re.fullmatch(r'\d{3}-\d{3}', item):
        start, end = map(int, item.split('-'))
        if not 100 <= start <= end <= 599:
            raise ValueError('Invalid HTTP status range in request policy.')
        return [str(code) for code in range(start, end + 1)]
    if not re.fullmatch(r'[1-5]\d{2}|timeout|connection|tls|unknown', item):
        raise ValueError('Invalid response in request policy.')
    return [item]


def _validate_policy_settings(hosts, outcomes, settings):
    counts = {'max_attempts', 'recovery_successes', 'circuit_failures'}
    expected = counts | {'backoff_factor', 'max_interval', 'jitter_ratio',
                         'recovery_factor', 'circuit_seconds', 'max_inline_wait'}
    if set(settings) != expected or '*' not in hosts or not outcomes:
        raise ValueError('Request policy must declare sources, response classes and all settings.')
    for key, value in settings.items():
        number(value, key, positive=key != 'jitter_ratio')
        if key in counts:
            if not float(value).is_integer():
                raise ValueError(f'{key} must be an integer.')
            settings[key] = int(value)
        else:
            settings[key] = float(value)
    if settings['backoff_factor'] <= 1 or settings['recovery_factor'] <= 1 or settings['jitter_ratio'] > 1:
        raise ValueError('Invalid backoff/recovery factor or jitter ratio.')


_POLICY_CACHE = {}


def _parse_policy_hosts(raw):
    raw_hosts = raw.get('hosts')
    if not isinstance(raw_hosts, list) or not raw_hosts:
        raise ValueError('request_policy.hosts must be a nonempty list.')
    hosts = {}
    for entry in raw_hosts:
        if not isinstance(entry, dict) or not isinstance(entry.get('aliases'), list) or not entry['aliases']:
            raise ValueError('Malformed host entry in request policy.')
        floor = number(entry.get('min_interval'), 'source interval', positive=True)
        aliases = [str(a).strip() for a in entry['aliases']]
        for host in aliases:
            if not host or host in hosts:
                raise ValueError('Duplicate or empty source in request policy.')
            hosts[host] = (aliases[0], float(floor))
    return hosts


def _register_policy_outcome(outcomes, category, specs):
    if category not in {'success', 'throttle', 'transient', 'block', 'stop'}:
        raise ValueError('Unknown response category in request policy.')
    if not isinstance(specs, list) or not specs:
        raise ValueError('Outcome specifications must be nonempty lists.')
    for item in specs:
        if not isinstance(item, str):
            raise ValueError('Outcome spec must be a string.')
        for key in _expand_response_keys(item.strip()):
            if key in outcomes:
                raise ValueError('Duplicate response in request policy.')
            outcomes[key] = category


def _parse_policy_outcomes(raw):
    raw_outcomes = raw.get('outcomes')
    if not isinstance(raw_outcomes, dict) or not raw_outcomes:
        raise ValueError('request_policy.outcomes must be a nonempty object.')
    outcomes = {}
    for category, specs in raw_outcomes.items():
        _register_policy_outcome(outcomes, category, specs)
    return outcomes


def read_policy(path=None):
    """Read service floors, response classes and tuning from policies.json (cached by stat)."""
    target = (path or Path(__file__).resolve().with_name('policies.json')).resolve()
    st = target.stat()
    cache_key = (target, st.st_mtime_ns, st.st_size)
    if cache_key in _POLICY_CACHE:
        return _POLICY_CACHE[cache_key]
    raw_root = json.loads(target.read_text(encoding='utf-8'))
    raw = raw_root.get('request_policy') if isinstance(raw_root, dict) else None
    if not isinstance(raw, dict):
        raise ValueError('Missing request_policy object in policies.json.')
    hosts = _parse_policy_hosts(raw)
    outcomes = _parse_policy_outcomes(raw)
    raw_settings = raw.get('settings')
    if not isinstance(raw_settings, dict):
        raise ValueError('request_policy.settings must be an object.')
    settings = dict(raw_settings)
    _validate_policy_settings(hosts, outcomes, settings)
    result = {'hosts': hosts, 'outcomes': outcomes, 'settings': settings}
    _POLICY_CACHE[cache_key] = result
    return result


SCHEMA = {
    'schema_version': 1,
    'script': 'source-throttle.py',
    'flags': ['--input <file.json|->', '[--state-file <path>]', '--schema'],
    'input': {
        'operation': 'check|reserve|observe',
        'url': 'https://...',
        'attempt': 'positive integer',
        'now': 'optional epoch seconds',
        'minimum_interval': 'optional nonnegative seconds',
        'state': 'null or prior {schema_version: 1, sources: {...}} (auto-loaded/saved when --state-file is set)',
        'status': 'HTTP status int (observe only, XOR error)',
        'error': 'timeout|connection|tls|unknown (observe only, XOR status)',
        'headers': 'optional {header: string}',
        'cache_available': 'optional bool (required true for 304)',
    },
    'notes': 'For multi-album parallel subagents sharing one host pacing ledger, pass --state-file <path> and use operation="reserve" before each HTTP request (atomic flock + slot reservation) followed by operation="observe".',
}


def read_state(raw):
    if raw is None:
        return {'schema_version': 1, 'sources': {}}
    if (not isinstance(raw, dict) or set(raw) != {'schema_version', 'sources'}
            or type(raw['schema_version']) is not int or raw['schema_version'] != 1
            or not isinstance(raw['sources'], dict)):
        raise ValueError('Invalid scheduling state; restore the last valid state instead of resetting it.')
    fields = {'minimum_interval', 'interval', 'successes', 'failures', 'not_before', 'updated_at', 'blocked'}
    for host, source in raw['sources'].items():
        if not isinstance(host, str) or not host or not isinstance(source, dict) or set(source) != fields:
            raise ValueError('Invalid source state.')
        for key in ('minimum_interval', 'interval', 'not_before', 'updated_at'):
            number(source[key], key, positive=key in {'minimum_interval', 'interval'})
        for key in ('successes', 'failures'):
            integer(source[key], key)
        if (type(source['blocked']) is not bool or source['interval'] < source['minimum_interval']
                or source['not_before'] < source['updated_at']):
            raise ValueError('Inconsistent source state.')
    return copy.deepcopy(raw)


def http_date(value):
    try:
        parsed = parsedate_to_datetime(value)
        return parsed.replace(tzinfo=parsed.tzinfo or timezone.utc).timestamp()
    except (TypeError, ValueError, OverflowError):
        return None


class _ScheduleContext:
    def __init__(self, source_key: str, source: dict, now: float, state: dict):
        self.source_key = source_key
        self.source = source
        self.now = now
        self.state = state


def retry_after(headers, now):
    value = headers.get('retry-after', '').strip()
    if re.fullmatch(r'\d+', value, re.ASCII):
        return number(float(value), 'Retry-After')
    date = http_date(value)
    if date is None:
        return None
    server_date = http_date(headers.get('date'))
    return max(0, date - (now if server_date is None else server_date))


def _parse_headers(raw_headers):
    if not isinstance(raw_headers, dict) or any(not isinstance(k, str) or not isinstance(v, str) for k, v in raw_headers.items()):
        raise ValueError('headers must map response header names to strings.')
    lowered = {key.lower(): value for key, value in raw_headers.items()}
    if len(lowered) != len(raw_headers):
        raise ValueError('Duplicate response header names.')
    return lowered


def _validate_operation_payload(operation, data):
    if operation in {'check', 'reserve'}:
        if 'status' in data or 'error' in data:
            raise ValueError(f'{operation} cannot include a response.')
        return
    if ('status' in data) == ('error' in data):
        raise ValueError('observe requires exactly one of status or error.')
    if 'status' in data:
        status = integer(data['status'], 'status')
        if not 100 <= status <= 599:
            raise ValueError('status must be an HTTP status code.')
    elif not isinstance(data['error'], str) or data['error'] not in {'timeout', 'connection', 'tls', 'unknown'}:
        raise ValueError('Unknown transport error.')


def _parse_evaluate_input(data):
    allowed = {'operation', 'url', 'now', 'attempt', 'state', 'minimum_interval',
               'status', 'error', 'headers', 'cache_available'}
    if not isinstance(data, dict) or set(data) - allowed:
        raise ValueError('Expected a scheduling event with documented input keys.')
    operation = data.get('operation')
    if not isinstance(operation, str) or operation not in {'check', 'reserve', 'observe'}:
        raise ValueError('operation must be check, reserve or observe.')
    url = data.get('url')
    if not isinstance(url, str):
        raise ValueError('url must be an HTTP(S) URL.')
    parsed = urlsplit(url)
    if parsed.scheme not in {'http', 'https'} or not parsed.hostname or parsed.username is not None or parsed.password is not None:
        raise ValueError('url must be an HTTP(S) URL without embedded credentials.')
    host = parsed.hostname.lower().rstrip('.')
    now = number(data.get('now', time.time()), 'now')
    attempt = integer(data.get('attempt'), 'attempt', positive=True)
    minimum = number(data.get('minimum_interval', 0), 'minimum_interval')
    lowered = _parse_headers(data.get('headers', {}))
    if type(data.get('cache_available', False)) is not bool:
        raise ValueError('cache_available must be a boolean.')
    _validate_operation_payload(operation, data)
    return operation, host, now, attempt, minimum, lowered


def _build_decision(ctx, action, reason, **details):
    number(ctx.source['not_before'], 'not_before')
    return {'scope': 'request_scheduling_only', 'action': action, 'reason': reason,
            'source': ctx.source_key, 'wait_seconds': max(0, ctx.source['not_before'] - ctx.now),
            'not_before': ctx.source['not_before'], 'state': ctx.state, **details}


def _decide_check(ctx, attempt, config):
    if attempt > config['max_attempts']:
        return _build_decision(ctx, 'stop', 'attempts_exhausted')
    wait = ctx.source['not_before'] - ctx.now
    if wait > config['max_inline_wait']:
        return _build_decision(ctx, 'defer', 'source_cooldown')
    action, reason = ('wait', 'source_pacing') if wait > 0 else ('ready', 'source_available')
    return _build_decision(ctx, action, reason)


def _decide_reserve(ctx, attempt, config):
    if attempt > config['max_attempts']:
        return _build_decision(ctx, 'stop', 'attempts_exhausted')
    slot = max(ctx.now, ctx.source['not_before'])
    wait = slot - ctx.now
    if wait > config['max_inline_wait']:
        return _build_decision(ctx, 'defer', 'source_cooldown')
    ctx.source['updated_at'] = max(ctx.source['updated_at'], ctx.now)
    ctx.source['not_before'] = slot + ctx.source['interval']
    action = 'wait' if wait > 0 else 'ready'
    return {
        'scope': 'request_scheduling_only',
        'action': action,
        'reason': 'slot_reserved',
        'source': ctx.source_key,
        'wait_seconds': wait,
        'not_before': slot,
        'next_not_before': ctx.source['not_before'],
        'state': ctx.state,
    }


def _update_source_on_observe(source, category, config, jitter):
    if category == 'success':
        source['failures'] = 0
        source['successes'] += 1
        if source['successes'] >= config['recovery_successes']:
            source['interval'] = max(source['minimum_interval'], source['interval'] / config['recovery_factor'])
            source['successes'] = 0
        return source['interval']
    source['successes'] = 0
    if category in {'throttle', 'transient'}:
        source['failures'] += 1
        source['interval'] = max(source['minimum_interval'], min(config['max_interval'],
                                 source['interval'] * config['backoff_factor']))
        noise = number(jitter(), 'jitter')
        if noise > 1:
            raise ValueError('jitter must be between 0 and 1.')
        delay = source['interval'] * (1 + config['jitter_ratio'] * noise)
        if source['failures'] >= config['circuit_failures']:
            return max(delay, config['circuit_seconds'])
        return delay
    if category == 'block':
        source['blocked'] = True
    return source['interval']


def _decide_observe(ctx, attempt, category, retry_seconds, config):
    details = {'category': category, 'retry_after_seconds': retry_seconds}
    if category == 'success':
        return _build_decision(ctx, 'complete', 'transport_success', **details)
    if category == 'block':
        return _build_decision(ctx, 'blocked', 'source_access_blocked', **details)
    if category in {'throttle', 'transient'}:
        if attempt >= config['max_attempts']:
            return _build_decision(ctx, 'stop', 'attempts_exhausted', **details)
        if ctx.source['not_before'] - ctx.now > config['max_inline_wait']:
            return _build_decision(ctx, 'defer', 'source_cooldown', **details)
        return _build_decision(ctx, 'retry', category, **details)
    return _build_decision(ctx, 'stop', 'response_requires_review', **details)


def evaluate(data, *, policy=None, jitter=random.random, allow_out_of_order=False):
    operation, host, now, attempt, minimum, lowered = _parse_evaluate_input(data)
    policy = policy or read_policy()
    config = policy['settings']
    source_key, floor = policy['hosts'].get(host, (host, policy['hosts']['*'][1]))
    state = read_state(data.get('state'))
    source = state['sources'].setdefault(source_key, {
        'minimum_interval': floor, 'interval': floor, 'successes': 0, 'failures': 0,
        'not_before': 0, 'updated_at': 0, 'blocked': False})
    if now < source['updated_at'] and not allow_out_of_order:
        raise ValueError('now predates the latest source observation; reconcile the clock/state first.')
    effective_now = max(now, source['updated_at'])
    source['minimum_interval'] = max(source['minimum_interval'], floor, minimum)
    source['interval'] = max(source['interval'], source['minimum_interval'])
    if source['not_before']:
        source['not_before'] = max(source['not_before'], source['updated_at'] + source['interval'])
    ctx = _ScheduleContext(source_key, source, now, state)
    if source['blocked']:
        return _build_decision(ctx, 'blocked', 'source_access_blocked')
    if operation == 'check':
        return _decide_check(ctx, attempt, config)
    if operation == 'reserve':
        return _decide_reserve(ctx, attempt, config)
    category = policy['outcomes'].get(str(data.get('status', data.get('error'))), 'stop')
    if data.get('status') == 304 and not data.get('cache_available', False):
        category = 'stop'
    retry_seconds = retry_after(lowered, now)
    source['updated_at'] = effective_now
    delay = _update_source_on_observe(source, category, config, jitter)
    source['not_before'] = max(source['not_before'], now + delay, now + (retry_seconds or 0), effective_now)
    return _decide_observe(ctx, attempt, category, retry_seconds, config)


def evaluate_locked(state_file: Path, data: dict, *, policy=None, jitter=random.random):
    """Atomically read, update, and persist shared pacing state under an exclusive advisory file lock."""
    target = Path(state_file).expanduser().resolve()
    target.parent.mkdir(parents=True, exist_ok=True)
    lock_path = target.with_name(target.name + '.lock')
    with lock_path.open('a+', encoding='utf-8') as lock_handle:
        fcntl.flock(lock_handle.fileno(), fcntl.LOCK_EX)
        try:
            current_state = None
            if target.exists():
                text = target.read_text(encoding='utf-8').strip()
                if text:
                    current_state = json.loads(text)
            payload = dict(data)
            if payload.get('state') is None:
                payload['state'] = current_state
            output = evaluate(payload, policy=policy, jitter=jitter, allow_out_of_order=True)
            fd, tmp_name = tempfile.mkstemp(prefix=f'.{target.name}.', suffix='.tmp', dir=str(target.parent))
            try:
                with os.fdopen(fd, 'w', encoding='utf-8') as handle:
                    json.dump(output['state'], handle, ensure_ascii=False, allow_nan=False)
                    handle.flush()
                os.replace(tmp_name, target)
            except Exception:
                try:
                    os.unlink(tmp_name)
                except OSError:
                    pass
                raise
            return output
        finally:
            fcntl.flock(lock_handle.fileno(), fcntl.LOCK_UN)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--input', help='JSON event path, or - for stdin')
    group.add_argument('--schema', action='store_true', help='Print machine-readable input schema and exit.')
    parser.add_argument('--state-file', type=Path, default=None,
                        help='Optional shared state JSON file updated atomically under flock (enables concurrent parallel subagents).')
    args = parser.parse_args(argv)
    if args.schema:
        print(json.dumps(SCHEMA, ensure_ascii=False, indent=2))
        return 0
    try:
        raw = sys.stdin.read() if args.input == '-' else Path(args.input).read_text(encoding='utf-8')
        payload = json.loads(raw)
        output = evaluate_locked(args.state_file, payload) if args.state_file else evaluate(payload)
        print(json.dumps(output, ensure_ascii=False, allow_nan=False))
        return 0
    except (OSError, ValueError, OverflowError) as error:
        print(json.dumps({'error': 'INVALID_REQUEST_SCHEDULE', 'message': str(error)}))
        return 2


if __name__ == '__main__':
    sys.exit(main())
