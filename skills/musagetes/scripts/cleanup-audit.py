#!/usr/bin/env python3
"""Read-only recovery audit for verified replaced originals and duplicate working/review copies, never a deleter."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tempfile

sys.dont_write_bytecode = True

from library_guard import (collision_key, fingerprint, is_protected,
                           parts, root_path, source_path, unique_object)


def require(condition, detail):
    if not condition:
        raise ValueError(detail)


def file_ref(value):
    require(isinstance(value, dict) and set(value) == {'path', 'sha256'}, 'Expected path/sha256 reference.')
    parts(value['path'])
    require(isinstance(value['sha256'], str) and re.fullmatch('[0-9a-f]{64}', value['sha256']), 'Invalid SHA-256.')
    return value


def current_hash(root, relative, hash_cache=None):
    if hash_cache is not None and relative in hash_cache:
        return hash_cache[relative]
    try:
        digest = fingerprint(source_path(root, relative))
    except FileNotFoundError:
        digest = None
    if hash_cache is not None:
        hash_cache[relative] = digest
    return digest


def verify(root, ref, hash_cache=None):
    file_ref(ref)
    require(current_hash(root, ref['path'], hash_cache) == ref['sha256'], f"Missing or changed file: {ref['path']}")


def binding(entry):
    """Bind a receipt to the immutable plan, excluding journal stage and receipt."""
    plan = {k: v for k, v in entry.items() if k not in {'stage', 'audit'}}
    return hashlib.sha256(json.dumps(plan, sort_keys=True, ensure_ascii=True,
                                     separators=(',', ':')).encode()).hexdigest()


def equivalent(root, entry, hash_cache=None, evidence_cache=None):
    proof = entry['equivalence']
    require(isinstance(proof, dict), 'Missing equivalence evidence.')
    method = proof.get('method')
    if method == 'bytes':
        require(set(proof) == {'method'} and len(entry['outputs']) == 1
                and entry['source']['sha256'] == entry['outputs'][0]['sha256'], 'Byte identity failed.')
        return
    require(method in ('pcm', 'packets') and set(proof) == {'method', 'evidence'}, 'Unsupported equivalence method.')
    verify(root, proof['evidence'], hash_cache)
    ev_path = proof['evidence']['path']
    if evidence_cache is not None and ev_path in evidence_cache:
        report = evidence_cache[ev_path]
    else:
        report = json.loads(source_path(root, ev_path).read_text(encoding='utf-8'),
                            object_pairs_hook=unique_object)
        if evidence_cache is not None:
            evidence_cache[ev_path] = report
    require(isinstance(report, dict) and report.get('method') == method
            and report.get('source') == entry['source'] and report.get('outputs') == entry['outputs'],
            'Equivalence evidence does not bind the current ordered source/output mapping.')
    digest = report.get('source_digest')
    require(isinstance(digest, str) and re.fullmatch('[0-9a-f]{64}', digest)
            and digest == report.get('output_digest'), 'Decoded stream/packet digest mismatch.')
    require(isinstance(report.get('command'), str) and report['command'].strip(), 'Missing decoder evidence command.')


def receipt(root, entry, hash_cache=None):
    record = entry['audit']
    require(isinstance(record, dict) and set(record) == {'binding', 'snapshot', 'report'}
            and record['binding'] == binding(entry), 'Missing or stale reconciliation receipt.')
    for key in ('snapshot', 'report'):
        verify(root, record[key], hash_cache)


QUARANTINE_ACTIONS = {
    'remove-intent': 'REMOVE_QUARANTINE',
    'audited': 'RECORD_REMOVE_INTENT',
}


def _register_entry(entry, ids, originals, candidates):
    require(isinstance(entry, dict) and set(entry) == {
        'id', 'role', 'source', 'quarantine', 'outputs', 'reason', 'stage', 'equivalence', 'audit'},
        'Invalid entry keys.')
    require(isinstance(entry['id'], str) and entry['id'].strip() and entry['id'] not in ids,
            'Entry IDs must be unique nonempty strings.')
    ids.add(entry['id'])
    file_ref(entry['source'])
    parts(entry['quarantine'])
    require(isinstance(entry['outputs'], list) and entry['outputs'], 'Missing surviving outputs.')
    output_keys = [collision_key(file_ref(ref)['path']) for ref in entry['outputs']]
    require(len(output_keys) == len(set(output_keys)), 'Duplicate output mapping.')
    for path in (entry['source']['path'], entry['quarantine']):
        key = collision_key(path)
        require(key not in candidates and key not in originals, 'Candidate aliases another candidate or original.')
        candidates.add(key)


def _validate_manifest_graph(root, manifest, hash_cache):
    originals, candidates, ids = set(), set(), set()
    for ref in manifest['originals']:
        verify(root, ref, hash_cache)
        originals.add(collision_key(ref['path']))
    for entry in manifest['entries']:
        _register_entry(entry, ids, originals, candidates)
    for entry in manifest['entries']:
        for ref in entry['outputs']:
            require(collision_key(ref['path']) not in candidates, 'Output is also a cleanup candidate.')
    return candidates


def _verify_audit_receipt(root, entry, candidates, hash_cache):
    receipt(root, entry, hash_cache)
    # Evidence, receipts and originals must survive the entire transaction.
    refs = [entry['audit']['snapshot'], entry['audit']['report']]
    if 'evidence' in entry['equivalence']:
        refs.append(entry['equivalence']['evidence'])
    require(all(collision_key(ref['path']) not in candidates for ref in refs), 'Cleanup would erase its own evidence.')


def _resolve_entry_action(source, quarantine, stage):
    if source:
        require(stage == 'prepared', 'Source reappeared or journal is inconsistent.')
        return 'QUARANTINE'
    if quarantine:
        require(stage != 'removed', 'Journal claims removal while quarantine exists.')
        return QUARANTINE_ACTIONS.get(stage, 'RECONCILE')
    require(stage in ('remove-intent', 'removed'), 'Copies disappeared without audited removal intent.')
    return 'COMPLETE'


def _audit_entry(root, entry, candidates, issues, state_dirs, original_policy, hash_cache, evidence_cache):
    result = {'id': entry.get('id') if isinstance(entry, dict) else None, 'action': 'REVIEW_REQUIRED'}
    try:
        require(not issues, 'Resolve manifest-wide errors first.')
        allowed_roles = ('original', 'working', 'review') if original_policy == 'delete-after-verification' else ('working', 'review')
        require(entry['role'] in allowed_roles,
                'Only proven working/review duplicates (or verified originals under delete-after-verification) are supported.')
        require(isinstance(entry['reason'], str) and entry['reason'].strip(), 'Missing cleanup reason.')
        stage = entry['stage']
        require(stage in ('prepared', 'quarantined', 'audited', 'remove-intent', 'removed'), 'Invalid journal stage.')
        require(not is_protected(entry['source']['path'], state_dirs)
                and is_protected(entry['quarantine'], state_dirs), 'Use a source outside state and protected quarantine.')
        for ref in entry['outputs']:
            require(not is_protected(ref['path'], state_dirs), 'Surviving outputs must be published outside state.')
            verify(root, ref, hash_cache)
        equivalent(root, entry, hash_cache, evidence_cache)
        source = current_hash(root, entry['source']['path'], hash_cache)
        quarantine = current_hash(root, entry['quarantine'], hash_cache)
        expected = entry['source']['sha256']
        require(source in (None, expected) and quarantine in (None, expected), 'Candidate changed; preserve it.')
        require(not (source and quarantine), 'Both source and quarantine exist; reconcile ownership.')
        if stage in ('audited', 'remove-intent', 'removed'):
            _verify_audit_receipt(root, entry, candidates, hash_cache)
        result['action'] = _resolve_entry_action(source, quarantine, stage)
    except (ValueError, OSError) as error:
        result['issue'] = str(error)
    return result


def merge_manifests(manifests: list[dict]) -> dict:
    """Deterministically merge per-album cleanup manifests before whole-run cross-album graph verification."""
    require(bool(manifests), 'Expected at least one cleanup manifest.')
    if len(manifests) == 1:
        return manifests[0]
    policies = set()
    originals_by_key: dict[str, dict] = {}
    entries: list[dict] = []
    for manifest in manifests:
        require(isinstance(manifest, dict)
                and set(manifest) <= {'schema_version', 'originals', 'entries', 'original_policy'}
                and {'schema_version', 'originals', 'entries'} <= set(manifest)
                and type(manifest['schema_version']) is int and manifest['schema_version'] == 1,
                'Expected schema_version 1, originals, entries and optional original_policy.')
        policy = manifest.get('original_policy', 'preserve')
        require(policy in ('preserve', 'delete-after-verification'), 'Invalid original_policy in merged manifest.')
        policies.add(policy)
        require(isinstance(manifest['originals'], list) and isinstance(manifest['entries'], list),
                'originals and entries must be lists.')
        for ref in manifest['originals']:
            file_ref(ref)
            key = collision_key(ref['path'])
            existing = originals_by_key.get(key)
            if existing is not None:
                require(existing['sha256'] == ref['sha256'], f"Conflicting SHA-256 for merged original: {ref['path']}")
            else:
                originals_by_key[key] = ref
        entries.extend(manifest['entries'])
    require(len(policies) == 1, 'All merged cleanup manifests must share the same original_policy.')
    return {
        'schema_version': 1,
        'original_policy': next(iter(policies)),
        'originals': [originals_by_key[k] for k in sorted(originals_by_key)],
        'entries': entries,
    }


def audit(root: Path, manifest: dict, state_dirs=None) -> dict:
    require(isinstance(manifest, dict)
            and set(manifest) <= {'schema_version', 'originals', 'entries', 'original_policy'}
            and {'schema_version', 'originals', 'entries'} <= set(manifest)
            and type(manifest['schema_version']) is int and manifest['schema_version'] == 1,
            'Expected schema_version 1, originals, entries and optional original_policy.')
    original_policy = manifest.get('original_policy', 'preserve')
    require(original_policy in ('preserve', 'delete-after-verification'),
            'original_policy must be preserve or delete-after-verification.')
    require(isinstance(manifest['originals'], list)
            and (original_policy == 'delete-after-verification' or bool(manifest['originals']))
            and isinstance(manifest['entries'], list) and manifest['entries'], 'Lists must be valid and entries nonempty.')
    entries = manifest['entries']
    issues = []
    hash_cache: dict[str, str | None] = {}
    evidence_cache: dict[str, dict] = {}
    try:
        candidates = _validate_manifest_graph(root, manifest, hash_cache)
    except (ValueError, OSError) as error:
        issues.append(str(error))
        candidates = set()
    results = [_audit_entry(root, entry, candidates, issues, state_dirs, original_policy, hash_cache, evidence_cache)
               for entry in entries]
    return {'scope': 'cleanup_files_and_evidence_bindings_only', 'original_policy': original_policy,
            'ok': not issues and all('issue' not in r for r in results),
            'entries': results, 'issues': issues,
            'removed_ids': sorted(r['id'] for r in results if r['action'] == 'COMPLETE')}


_HEX64 = '<64-hex>'

SCHEMA = {
    'schema_version': 1,
    'script': 'cleanup-audit.py',
    'flags': ['--root <abs-dir>', '--input <file.json|-> [--input ...]', '[--state-dir <rel>]', '[--compact]', '[--output <file>]', '--schema'],
    'input': {
        'schema_version': 1,
        'original_policy': 'delete-after-verification|preserve',
        'originals': [{'path': 'rel/file', 'sha256': _HEX64}],
        'entries': [{
            'id': 'unique id',
            'role': 'original|working|review',
            'source': {'path': 'rel/source', 'sha256': _HEX64},
            'quarantine': '.musagetes/quarantine/...',
            'outputs': [{'path': 'rel/output', 'sha256': _HEX64}],
            'reason': 'nonempty reason',
            'stage': 'prepared|quarantined|audited|remove-intent|removed',
            'equivalence': {'method': 'bytes|pcm|packets', 'evidence': {'path': 'rel/evidence.json', 'sha256': _HEX64}},
            'audit': {'binding': '<sha256-of-plan>', 'snapshot': {'path': '...', 'sha256': '...'}, 'report': {'path': '...', 'sha256': '...'}},
        }],
    },
    'notes': 'Repeat --input to merge per-album cleanup manifests from parallel subagents and enforce cross-album collision checks in one pass.',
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
    parser.add_argument('--input', action='append', help='JSON manifest path or - for stdin (repeatable to merge per-album manifests).')
    parser.add_argument('--state-dir', action='append')
    parser.add_argument('--compact', action='store_true', help='Emit compact single-line JSON.')
    parser.add_argument('--output', type=Path, default=None, help='Atomically write full JSON to file and print a compact summary to stdout.')
    parser.add_argument('--schema', action='store_true', help='Print machine-readable input schema and exit.')
    args = parser.parse_args(argv)
    if args.schema:
        print(json.dumps(SCHEMA, ensure_ascii=False, indent=2))
        return 0
    if not args.root or not args.input:
        parser.error('--root and --input are required unless --schema is used.')
    try:
        manifests = []
        for item in args.input:
            raw = sys.stdin.read() if item == '-' else Path(item).read_text(encoding='utf-8')
            manifests.append(json.loads(raw, object_pairs_hook=unique_object))
        merged = merge_manifests(manifests)
        result = audit(root_path(args.root), merged, args.state_dir)
    except (ValueError, OSError) as error:
        print(json.dumps({'ok': False, 'error': str(error)}))
        return 2
    if args.output is not None:
        written = _atomic_write_json(args.output, result, compact=args.compact)
        summary = {'ok': result['ok'], 'output': str(args.output), 'bytes': written,
                   'entry_count': len(result['entries']), 'issue_count': len(result['issues'])}
        print(json.dumps(summary, ensure_ascii=False, separators=(',', ':') if args.compact else None))
    elif args.compact:
        print(json.dumps(result, ensure_ascii=False, separators=(',', ':')))
    else:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result['ok'] else 1


if __name__ == '__main__':
    sys.exit(main())
