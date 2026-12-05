#!/usr/bin/env python3
"""Read-only report projection joining current files with latest recorded outcomes."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import sys
import tempfile

sys.dont_write_bytecode = True

from library_guard import (GuardError, collision_key, fingerprint, parts, root_path,
                           source_path, unique_object)
from music_rules import read_report_categories, read_vocabulary


def require(condition, detail):
    if not condition:
        raise ValueError(detail)


def nonempty(value):
    return isinstance(value, str) and bool(value.strip())


def _validate_outcome_record(record, keys, files, statuses, seen):
    require(isinstance(record, dict) and set(record) == keys, 'Invalid outcome fields.')
    ident, sequence = record['file_id'], record['sequence']
    require(nonempty(ident) and ident in files and type(sequence) is int and sequence > 0,
            'Outcome must name a known file and positive integer sequence.')
    require((ident, sequence) not in seen and record['status'] in statuses and nonempty(record['evidence']),
            'Duplicate sequence, invalid outcome or missing evidence.')
    seen.add((ident, sequence))
    return ident, sequence


def _validate_outcome_outputs(record, ident, files):
    outputs = record['outputs']
    require(isinstance(outputs, list) and all(nonempty(i) and i in files for i in outputs),
            'Outputs must name known files.')
    require(len(outputs) == len(set(outputs)), 'Duplicate output ID.')
    if record['status'] in ('published', 'removed'):
        require(outputs, 'Completed outcome needs surviving outputs.')
        require(files[ident]['kind'] != 'audio' or all(files[i]['kind'] == 'audio' for i in outputs),
                'Audio cannot be replaced by a document.')


def latest(records, files, statuses, with_outputs=True):
    result, seen = {}, set()
    keys = {'file_id', 'sequence', 'status', 'evidence'} | ({'outputs'} if with_outputs else set())
    for record in records:
        ident, sequence = _validate_outcome_record(record, keys, files, statuses, seen)
        if with_outputs:
            _validate_outcome_outputs(record, ident, files)
        else:
            require(files[ident]['kind'] == 'cue', 'CUE outcomes must refer to CUE files.')
        if ident not in result or sequence > result[ident]['sequence']:
            result[ident] = record
    return result


def _parse_groups(raw_groups):
    groups = {}
    for group in raw_groups:
        require(isinstance(group, dict) and set(group) == {'id', 'cover'} and nonempty(group['id'])
                and group['id'] not in groups and group['cover'] in ('present', 'missing', 'unknown', 'not_applicable'),
                'Invalid or duplicate group.')
        groups[group['id']] = group
    return groups


def _parse_files(raw_files, groups, vocabulary):
    files, paths = {}, set()
    for item in raw_files:
        require(isinstance(item, dict) and set(item) == {'id', 'group', 'path', 'sha256', 'kind', 'match_status'},
                'Invalid file fields.')
        require(nonempty(item['id']) and item['id'] not in files and nonempty(item['group']) and item['group'] in groups,
                'File needs a unique ID and known group.')
        parts(item['path'])
        key = collision_key(item['path'])
        require(key not in paths and item['kind'] in ('audio', 'cue', 'evidence'), 'Duplicate path or invalid verified kind.')
        require(isinstance(item['sha256'], str) and re.fullmatch('[0-9a-f]{64}', item['sha256']), 'Invalid file SHA-256.')
        require((item['kind'] == 'audio' and isinstance(item['match_status'], str) and item['match_status'] in vocabulary.match)
                or (item['kind'] != 'audio' and item['match_status'] is None), 'Invalid matching dimension.')
        paths.add(key)
        files[item['id']] = item
    return files


def _verify_one_file(root: Path, pair: tuple[str, dict]) -> tuple[str, str, dict | None]:
    ident, item = pair
    try:
        digest = fingerprint(source_path(root, item['path']))
        if digest == item['sha256']:
            return ident, 'present', None
        return ident, 'changed', {'file_id': ident, 'code': 'FILE_CHANGED', 'expected_sha256': item['sha256'], 'actual_sha256': digest}
    except FileNotFoundError:
        return ident, 'missing', None
    except (GuardError, OSError) as error:
        return ident, 'unsafe', {'file_id': ident, 'code': 'FILE_UNVERIFIED', 'detail': str(error)}


def _verify_actual_files(root, files, issues, jobs: int = 4):
    actual = {}
    items = list(files.items())
    workers = max(1, int(jobs))
    if workers > 1 and len(items) >= 4:
        from concurrent.futures import ThreadPoolExecutor

        with ThreadPoolExecutor(max_workers=min(workers, len(items))) as pool:
            outcomes = list(pool.map(lambda pair: _verify_one_file(root, pair), items))
    else:
        outcomes = [_verify_one_file(root, pair) for pair in items]
    for ident, state, issue in outcomes:
        actual[ident] = state
        if issue is not None:
            issues.append(issue)
    return actual


def _validate_completed_outcome(ident, event, complete, actual, issues):
    if event['status'] != complete:
        return False
    if not all(actual[i] == 'present' for i in event['outputs']):
        issues.append({'file_id': ident, 'code': 'OUTCOME_OUTPUT_UNVERIFIED', 'outcome': complete})
        return False
    if complete == 'removed' and actual[ident] != 'missing':
        issues.append({'file_id': ident, 'code': 'CLEANUP_NOT_APPLIED'})
        return False
    return True


def _apply_completed_outcomes(outcomes, complete, actual, issues):
    published, cleaned, superseded, accounted = set(), [], set(), set()
    for ident, event in outcomes.items():
        if not _validate_completed_outcome(ident, event, complete, actual, issues):
            continue
        accounted.add(ident)
        if complete == 'published':
            published.update(event['outputs'])
        else:
            cleaned.append(ident)
        if ident not in event['outputs']:
            superseded.add(ident)
    return published, cleaned, superseded, accounted


def _classify_present_file(ident, item, published, cues, categories, review):
    if item['kind'] == 'audio':
        if item['match_status'] == 'UNCONFIRMED':
            categories['unidentified_audio'].append(ident)
        elif item['match_status'] == 'PARTIAL_MATCH':
            categories['partial_matches'].append(ident)
        if ident not in published:
            review.setdefault(item['group'], []).append(ident)
    elif item['kind'] == 'evidence':
        categories['evidence_files'].append(ident)
    else:
        outcome = cues.get(ident, {}).get('status')
        category = {'missing_source': 'cue_missing_source', 'duplicate': 'cue_duplicates'}.get(outcome, 'cue_other')
        categories[category].append(ident)


def _collect_cover_gaps(groups, categories):
    for ident, group in groups.items():
        if group['cover'] in ('missing', 'unknown'):
            categories[f"{group['cover']}_cover"].append(ident)


def merge_requests(requests: list[dict]) -> dict:
    """Deterministically merge per-album report-audit inputs before whole-library reconciliation."""
    keys = ('files', 'groups', 'publications', 'cleanups', 'cues')
    require(bool(requests), 'Expected at least one report manifest.')
    if len(requests) == 1:
        return requests[0]
    merged = {key: [] for key in keys}
    for req in requests:
        require(isinstance(req, dict) and set(req) == set(keys) and all(isinstance(req[k], list) for k in keys),
                'Expected files, groups, publications, cleanups and cues arrays.')
        for key in keys:
            merged[key].extend(req[key])
    return merged


def audit(root: Path, request: dict, *, jobs: int = 4) -> dict:
    keys = {'files', 'groups', 'publications', 'cleanups', 'cues'}
    require(isinstance(request, dict) and set(request) == keys and all(isinstance(request[k], list) for k in keys),
            'Expected files, groups, publications, cleanups and cues arrays.')
    groups = _parse_groups(request['groups'])
    files = _parse_files(request['files'], groups, read_vocabulary())
    publications = latest(request['publications'], files, ('published', 'pending'))
    cleanups = latest(request['cleanups'], files, ('removed', 'pending', 'preserved'))
    cues = latest(request['cues'], files, ('missing_source', 'duplicate', 'resolved', 'pending'), False)
    issues = []
    actual = _verify_actual_files(root, files, issues, jobs=jobs)
    categories = {key: [] for key in read_report_categories()}
    published, _, pub_superseded, pub_accounted = _apply_completed_outcomes(publications, 'published', actual, issues)
    _, cleaned, clean_superseded, clean_accounted = _apply_completed_outcomes(cleanups, 'removed', actual, issues)
    categories['cleaned_duplicates'].extend(cleaned)
    superseded = pub_superseded | clean_superseded
    accounted = pub_accounted | clean_accounted
    review = {}
    for ident, item in files.items():
        if actual[ident] == 'missing' and ident not in accounted:
            issues.append({'file_id': ident, 'code': 'UNEXPLAINED_MISSING_FILE'})
        if actual[ident] == 'present' and ident not in superseded:
            _classify_present_file(ident, item, published, cues, categories, review)
    categories['published'] = sorted(published)
    _collect_cover_gaps(groups, categories)
    categories = {key: sorted(values) for key, values in categories.items()}
    return {'scope': 'recorded_files_and_latest_outcomes_only', 'ok': not issues, 'issues': issues,
            'categories': categories, 'counts': {key: len(values) for key, values in categories.items()},
            'review_groups': {key: sorted(values) for key, values in sorted(review.items())}}


def format_markdown(result: dict) -> str:
    badge = '✅ PASS' if result['ok'] else '❌ FAIL'
    lines = [
        f'# {badge} · Musagetes Library Report Audit',
        '',
        '| Field | Value |',
        '| --- | --- |',
        f'| Result | {badge} |',
        f'| Scope | `{result["scope"]}` |',
        f'| Issues | {len(result["issues"])} |',
        f'| Review Groups | {len(result["review_groups"])} |',
        '',
        '## Category Summary',
        '',
        '| Category | Count | Items |',
        '| --- | ---: | --- |',
    ]
    for category, count in result['counts'].items():
        items = result['categories'][category]
        preview = ', '.join(f'`{i}`' for i in items[:8])
        if len(items) > 8:
            preview += f' (+{len(items) - 8} more)'
        lines.append(f'| `{category}` | {count} | {preview or "—"} |')
    if result['review_groups']:
        lines.extend(['', '## Review Groups', '', '| Group | Pending Files |', '| --- | --- |'])
        for group, members in result['review_groups'].items():
            lines.append(f'| `{group}` | {", ".join(f"`{m}`" for m in members)} |')
    lines.extend(['', f'## Audit Issues ({len(result["issues"])})', ''])
    if result['issues']:
        for issue in result['issues']:
            code = issue.get('code', 'ISSUE')
            fid = issue.get('file_id', '')
            extra = {k: v for k, v in issue.items() if k not in ('code', 'file_id')}
            suffix = f' — `{json.dumps(extra, ensure_ascii=False)}`' if extra else ''
            lines.append(f'- **{code}** (`{fid}`){suffix}')
    else:
        lines.append('None.')
    lines.append('')
    return '\n'.join(lines)


def schema():
    return {
        'schema_version': 1,
        'script': 'report-audit.py',
        'flags': ['--root <abs-dir>', '--input <file.json|-> [--input ...]', '[--jobs N]', '[--report-md <new-file.md>]', '[--compact]', '[--output <file>]', '--schema'],
        'output_categories': list(read_report_categories()),
        'input': {
            'groups': [{'id': 'group-id', 'cover': 'present|missing|unknown|not_applicable'}],
            'files': [{'id': 'file-id', 'group': 'group-id', 'path': 'rel/path', 'sha256': '<64-hex>', 'kind': 'audio|cue|evidence', 'match_status': 'FULL|PARTIAL_MATCH|UNCONFIRMED|null'}],
            'publications': [{'file_id': 'file-id', 'sequence': 1, 'status': 'published|pending', 'outputs': ['file-id'], 'evidence': 'ref'}],
            'cleanups': [{'file_id': 'file-id', 'sequence': 1, 'status': 'removed|pending|preserved', 'outputs': ['file-id'], 'evidence': 'ref'}],
            'cues': [{'file_id': 'file-id', 'sequence': 1, 'status': 'missing_source|duplicate|resolved|pending', 'evidence': 'ref'}],
        },
        'notes': 'Repeat --input to merge per-album manifests from parallel subagents and audit the complete library in one pass.',
    }


def _atomic_write_json(target: Path, payload: dict, *, compact: bool) -> int:
    target.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(payload, ensure_ascii=False, separators=(',', ':') if compact else None, indent=None if compact else 2) + '\n'
    fd, tmp_name = tempfile.mkstemp(prefix=f'.{target.name}.', suffix='.tmp', dir=str(target.parent))
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            handle.write(text)
            handle.flush()
        os.replace(tmp_name, target)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return len(text.encode('utf-8'))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root')
    parser.add_argument('--input', action='append', help='JSON report manifest path or - for stdin (repeatable to merge per-album manifests).')
    parser.add_argument('--jobs', type=int, default=4, help='Bounded worker threads for SHA-256 verification (default: 4).')
    parser.add_argument('--report-md', help='Optional new path to write a human-readable Markdown summary.')
    parser.add_argument('--compact', action='store_true', help='Emit compact single-line JSON.')
    parser.add_argument('--output', type=Path, default=None, help='Atomically write full JSON to file and print a compact summary to stdout.')
    parser.add_argument('--schema', action='store_true', help='Print machine-readable input/output schema and exit.')
    args = parser.parse_args(argv)
    if args.schema:
        print(json.dumps(schema(), ensure_ascii=False, indent=2))
        return 0
    if not args.root or not args.input:
        parser.error('--root and --input are required unless --schema is used.')
    try:
        manifests = []
        for item in args.input:
            raw = sys.stdin.read() if item == '-' else Path(item).read_text(encoding='utf-8')
            manifests.append(json.loads(raw, object_pairs_hook=unique_object))
        merged = merge_requests(manifests)
        result = audit(root_path(args.root), merged, jobs=args.jobs)
        if args.report_md:
            out = Path(args.report_md)
            out.parent.mkdir(parents=True, exist_ok=True)
            with out.open('x', encoding='utf-8') as handle:
                handle.write(format_markdown(result))
    except (ValueError, OSError) as error:
        print(json.dumps({'ok': False, 'error': str(error)}))
        return 2
    if args.output is not None:
        written = _atomic_write_json(args.output, result, compact=args.compact)
        summary = {'ok': result['ok'], 'output': str(args.output), 'bytes': written,
                   'issue_count': len(result['issues']), 'review_group_count': len(result['review_groups'])}
        print(json.dumps(summary, ensure_ascii=False, separators=(',', ':') if args.compact else None))
    elif args.compact:
        print(json.dumps(result, ensure_ascii=False, separators=(',', ':')))
    else:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result['ok'] else 1


if __name__ == '__main__':
    sys.exit(main())
