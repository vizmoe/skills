#!/usr/bin/env python3
"""Audit search coverage without executing requests or changing cached evidence."""
import argparse
import json
from pathlib import Path
import re
import sys

sys.dont_write_bytecode = True

_POLICIES_CACHE = {}


def _load_policies(path=None):
    target = (path or Path(__file__).resolve().with_name('policies.json')).resolve()
    st = target.stat()
    key = (target, st.st_mtime_ns, st.st_size)
    if key not in _POLICIES_CACHE:
        raw = json.loads(target.read_text(encoding='utf-8'))
        if not isinstance(raw, dict):
            raise ValueError('Policies file must be a JSON object.')
        _POLICIES_CACHE[key] = raw
    return _POLICIES_CACHE[key]


def _expand_response_keys(item):
    if re.fullmatch(r'\d{3}-\d{3}', item):
        start, end = map(int, item.split('-'))
        if not 100 <= start <= end <= 599:
            raise ValueError('Invalid HTTP status range in request policy.')
        return [str(code) for code in range(start, end + 1)]
    if not re.fullmatch(r'[1-5]\d{2}|timeout|connection|tls|unknown', item):
        raise ValueError('Invalid response in request policy.')
    return [item]


def _register_outcome_category(outcomes, category, specs):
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


def request_outcomes(path=None):
    raw_outcomes = (_load_policies(path).get('request_policy') or {}).get('outcomes')
    if not isinstance(raw_outcomes, dict) or not raw_outcomes:
        raise ValueError('Missing request_policy.outcomes in policies.json.')
    outcomes = {}
    for category, specs in raw_outcomes.items():
        _register_outcome_category(outcomes, category, specs)
    return outcomes


def recording_fields(path=None):
    fields = _load_policies(path).get('musicbrainz_recording_fields')
    if not isinstance(fields, list) or 'dur' not in fields:
        raise ValueError('Recording field table is missing or malformed.')
    if len(fields) != len(set(fields)) or any(not isinstance(field, str) or not re.fullmatch('[a-z]+', field) for field in fields):
        raise ValueError('Invalid or duplicate recording fields.')
    return set(fields)


def dual_source_families(path=None):
    families = _load_policies(path).get('dual_source_families')
    if not isinstance(families, dict) or not families:
        raise ValueError('dual_source_families is missing in policies.json.')
    return families


SCHEMA = {
    'schema_version': 1,
    'script': 'search-ledger.py',
    'flags': ['--input <file.json|->', '[--require-dual-source]', '--schema'],
    'input': {
        'routes': [{
            'id': 'unique route id',
            'source': 'musicbrainz-recording|musicbrainz-release|apple-music|itunes-search|...',
            'required': True,
            'attempts': [{
                'query': 'actual query string',
                'syntax_valid': True,
                'response_valid': True,
                'http_status': '200 or null (XOR transport_error)',
                'transport_error': 'timeout|connection|tls|unknown or null',
                'result_count': 'nonnegative int or null',
                'pages_complete': True,
                'duration_unit': 'ms (required when dur: used in musicbrainz-recording)',
            }],
        }],
    },
}


def query_fields(query):
    # Mask quoted and escaped characters before reading explicit field prefixes.
    visible, quoted, escaped = [], False, False
    for char in query:
        if escaped:
            visible.append(' ')
            escaped = False
        elif char == '\\':
            visible.append(' ')
            escaped = True
        elif char == '"':
            visible.append(' ')
            quoted = not quoted
        else:
            visible.append(' ' if quoted else char)
    return sorted(set(re.findall(r'\b([A-Za-z]\w*)\s*:', ''.join(visible), re.ASCII))), not (quoted or escaped)


def _validate_attempt_response(attempt, outcomes):
    status = attempt.get('http_status')
    if status is not None and (type(status) is not int or not 100 <= status <= 599):
        raise ValueError('http_status must be an HTTP integer or null.')
    # Transport errors are the request policy's non-HTTP response keys, never a second list.
    transport = attempt.get('transport_error')
    if (status is None) == (transport is None):
        raise ValueError('Each attempt needs exactly one of http_status or transport_error.')
    if transport is not None and (not isinstance(transport, str) or transport.isdigit() or transport not in outcomes):
        raise ValueError('transport_error must be a transport error declared in policies.json.')
    return status, transport


def _validate_attempt(attempt, outcomes):
    if not isinstance(attempt, dict) or not isinstance(attempt.get('query'), str) or not attempt['query'].strip():
        raise ValueError('Each attempt needs its actual nonempty query.')
    for key in ('syntax_valid', 'response_valid'):
        if type(attempt.get(key)) is not bool:
            raise ValueError(f'{key} must be a boolean.')
    status, transport = _validate_attempt_response(attempt, outcomes)
    count = attempt.get('result_count')
    if count is not None and (type(count) is not int or count < 0):
        raise ValueError('result_count must be a nonnegative integer.')
    return status, transport, count


def _is_invalid_query(attempt, source, fields, balanced, allowed):
    if not attempt['syntax_valid'] or not balanced:
        return True
    if source != 'musicbrainz-recording':
        return False
    return bool(set(fields) - allowed) or ('dur' in fields and attempt.get('duration_unit') != 'ms')


def _completed_outcome(attempt, count):
    if count is None or type(attempt.get('pages_complete')) is not bool:
        raise ValueError('A valid response requires result_count and pages_complete.')
    if not attempt['pages_complete']:
        return 'INCOMPLETE'
    return 'HIT' if count else 'ZERO'


def classify(attempt, source, allowed, outcomes):
    status, transport, count = _validate_attempt(attempt, outcomes)
    fields, balanced = query_fields(attempt['query'])
    response_key = str(status if status is not None else transport)
    if _is_invalid_query(attempt, source, fields, balanced, allowed):
        outcome = 'INVALID_QUERY'
    elif outcomes.get(response_key) in {'throttle', 'transient'}:
        outcome = 'TEMPORARY_FAILURE'
    elif status is None or not 200 <= status < 300 or not attempt['response_valid']:
        outcome = 'FAILED'
    else:
        outcome = _completed_outcome(attempt, count)
    return {'status': outcome, 'fields': fields}


def _validate_route(route, seen):
    if not isinstance(route, dict):
        raise ValueError('Each route must be an object.')
    identity, source = route.get('id'), route.get('source')
    if not isinstance(identity, str) or not identity.strip() or identity in seen:
        raise ValueError('Route IDs must be nonempty and unique.')
    if not isinstance(source, str) or not source.strip() or type(route.get('required')) is not bool or not isinstance(route.get('attempts'), list):
        raise ValueError('Route requires source, required and attempts.')
    seen.add(identity)
    return identity, source


def _audit_route(route, seen, allowed, outcomes, errors):
    identity, source = _validate_route(route, seen)
    attempts = [classify(item, source, allowed, outcomes) for item in route['attempts']]
    latest = attempts[-1] if attempts else {'status': 'NOT_RUN', 'fields': []}
    attempt_errors = sum(item['status'] in errors for item in attempts)
    return {
        'entry': {'id': identity, 'source': source, 'required': route['required'], **latest},
        'complete': latest['status'] in {'HIT', 'ZERO'},
        'latest_error': int(latest['status'] in errors),
        'attempt_errors': attempt_errors,
    }


def _missing_dual_sources(required_entries, families):
    covered = set()
    for item in required_entries:
        if item['status'] not in {'HIT', 'ZERO'}:
            continue
        src = item['source'].lower()
        for family, prefixes in families.items():
            if any(src.startswith(prefix) for prefix in prefixes):
                covered.add(family)
    return sorted(set(families) - covered)


def audit(data, *, require_dual_source=False):
    if not isinstance(data, dict) or not isinstance(data.get('routes'), list) or not data['routes']:
        raise ValueError('Expected a nonempty routes list.')
    allowed = recording_fields()
    outcomes = request_outcomes()
    completed, pending, results, seen = [], [], [], set()
    errors = {'INVALID_QUERY', 'TEMPORARY_FAILURE', 'FAILED'}
    error_count = attempt_error_count = 0
    for route in data['routes']:
        outcome = _audit_route(route, seen, allowed, outcomes, errors)
        entry = outcome['entry']
        results.append(entry)
        attempt_error_count += outcome['attempt_errors']
        error_count += outcome['latest_error']
        (completed if outcome['complete'] else pending).append(entry['id'])
    required = [item for item in results if item['required']]
    missing_sources = _missing_dual_sources(required, dual_source_families()) if require_dual_source else []
    coverage_complete = bool(required) and all(item['status'] in {'HIT', 'ZERO'} for item in required) and not missing_sources
    output = {'scope': 'search_coverage_only', 'routes': results, 'completed_routes': completed,
              'pending': pending, 'coverage_complete': coverage_complete,
              'no_results': coverage_complete and all(item['status'] == 'ZERO' for item in results),
              'error_count': error_count, 'attempt_error_count': attempt_error_count}
    if require_dual_source:
        output['missing_sources'] = missing_sources
    return output


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--input', help='JSON path or - for stdin')
    group.add_argument('--schema', action='store_true', help='Print machine-readable input schema and exit.')
    parser.add_argument('--require-dual-source', action='store_true', help='Require completed routes covering both MusicBrainz and Apple/iTunes.')
    args = parser.parse_args(argv)
    if args.schema:
        print(json.dumps(SCHEMA, ensure_ascii=False, indent=2))
        return 0
    try:
        raw = sys.stdin.read() if args.input == '-' else Path(args.input).read_text(encoding='utf-8')
        result = audit(json.loads(raw), require_dual_source=args.require_dual_source)
        print(json.dumps(result, ensure_ascii=False))
        return 0 if result['coverage_complete'] else 1
    except (ValueError, OSError) as error:
        print(json.dumps({'error': 'INVALID_SEARCH_LEDGER', 'message': str(error)}))
        return 2


if __name__ == '__main__':
    sys.exit(main())
