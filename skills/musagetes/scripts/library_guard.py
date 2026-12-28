#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "mutagen>=1.47.0",
#   "pillow>=11.0.0",
#   "PyYAML>=6.0.0",
# ]
# ///
"""Read-only music library preflights. Python 3.10+ with Pillow, mutagen, and PyYAML."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path, PureWindowsPath
import re
import shutil
import stat
import sys
import tempfile
import unicodedata

sys.dont_write_bytecode = True


def _rules():
    import music_rules
    return music_rules


def _rule_error_types() -> tuple[type[Exception], ...]:
    mr = sys.modules.get("music_rules")
    return (GuardError, mr.RuleError) if mr is not None else (GuardError,)


class GuardError(ValueError):
    def __init__(self, code: str, path: str, detail: str):
        super().__init__(detail)
        self.issue = {"code": code, "path": path, "detail": detail}


def root_path(value: str) -> Path:
    path = Path(value).expanduser()
    if not path.is_absolute():
        raise GuardError("INVALID_ROOT", str(path), "Use an explicit absolute directory.")
    if path.is_symlink():
        raise GuardError("INVALID_ROOT", str(path), f"Pass the resolved real path as --root: {path.resolve()}")
    path = path.resolve(strict=True)
    if not path.is_dir():
        raise GuardError("INVALID_ROOT", str(path), "Root must be a directory.")
    return path


def parts(value: str) -> tuple[str, ...]:
    if not isinstance(value, str) or not value or "\x00" in value:
        raise GuardError("INVALID_PATH", str(value), "Expected a nonempty relative path.")
    result = tuple(value.split("/"))
    if (PureWindowsPath(value).drive or "\\" in value
            or any(p in {"", ".", ".."} for p in result)):
        raise GuardError("PATH_ESCAPE", value, "Use POSIX relative paths without dot segments or drive names.")
    return result


def collision_key(value: str) -> str:
    return unicodedata.normalize("NFC", value).casefold()


DEFAULT_STATE_DIR = ".musagetes"
FLAC_EXT = ".flac"
_PROTECTED_ROOTS_CACHE: dict[tuple[str, ...], tuple[tuple[str, ...], ...]] = {}
_FS_LIMIT_CACHE: dict[tuple[Path, str], int] = {}


def protected_roots(state_dirs: list[str] | None = None) -> tuple[tuple[str, ...], ...]:
    cache_key = tuple(state_dirs or ())
    cached = _PROTECTED_ROOTS_CACHE.get(cache_key)
    if cached is not None:
        return cached
    result = tuple(dict.fromkeys(tuple(collision_key(p) for p in parts(s)) for s in [DEFAULT_STATE_DIR, *cache_key]))
    _PROTECTED_ROOTS_CACHE[cache_key] = result
    return result


def is_protected(value: str, state_dirs: list[str] | None = None) -> bool:
    key = tuple(collision_key(p) for p in parts(value))
    return any(key[:len(state)] == state for state in protected_roots(state_dirs))


def reject_state_path(value: str, state_dirs: list[str] | None = None) -> None:
    if is_protected(value, state_dirs):
        raise GuardError("PROTECTED_STATE", value, "Music sources and targets must stay outside protected state directories.")


def source_path(root: Path, value: str) -> Path:
    components = parts(value)
    current = root
    for i, component in enumerate(components):
        current = current / component
        info = current.lstat()
        if stat.S_ISLNK(info.st_mode):
            raise GuardError("SYMLINK", value, "Source or ancestor is a symlink; leave it unchanged.")
        if i < len(components) - 1 and not stat.S_ISDIR(info.st_mode):
            raise GuardError("NOT_DIRECTORY", value, "A source ancestor is not a directory.")
    if not stat.S_ISREG(info.st_mode):
        raise GuardError("NOT_REGULAR", value, "Source must be a regular file.")
    if info.st_nlink > 1:
        raise GuardError("HARDLINK", value, "Source has multiple hard links; review its ownership first.")
    return current


def _stat_signature(info: os.stat_result) -> tuple[int, int, int, int, int]:
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def fingerprint(path: Path, *, stat_result: os.stat_result | None = None) -> str:
    before = stat_result if stat_result is not None else path.lstat()
    if not stat.S_ISREG(before.st_mode):
        raise GuardError("NOT_REGULAR", str(path), "Hashing only supports regular files.")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    with os.fdopen(os.open(path, flags), "rb") as stream:
        opened = os.fstat(stream.fileno())
        if (before.st_dev, before.st_ino) != (opened.st_dev, opened.st_ino):
            raise GuardError("SOURCE_CHANGED", str(path), "File changed before hashing.")
        digest_hex = hashlib.file_digest(stream, "sha256").hexdigest()
        after = os.fstat(stream.fileno())
    if _stat_signature(before) != _stat_signature(after) or _stat_signature(after) != _stat_signature(path.lstat()):
        raise GuardError("SOURCE_CHANGED", str(path), "File changed during hashing; rescan it.")
    return digest_hex


def _read_verified_text(path: Path) -> str:
    """Read a regular UTF-8 file once with O_NOFOLLOW and verify stat stability before/after."""
    before = path.lstat()
    if not stat.S_ISREG(before.st_mode):
        raise GuardError("NOT_REGULAR", str(path), "Expected a regular file.")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    with os.fdopen(os.open(path, flags), "rb") as stream:
        opened = os.fstat(stream.fileno())
        if (before.st_dev, before.st_ino) != (opened.st_dev, opened.st_ino):
            raise GuardError("HISTORY_CHANGED", str(path), "File changed before reading.")
        raw = stream.read()
        after = os.fstat(stream.fileno())
    if _stat_signature(before) != _stat_signature(after) or _stat_signature(after) != _stat_signature(path.lstat()):
        raise GuardError("HISTORY_CHANGED", str(path), "History changed while it was being read.")
    return raw.decode("utf-8")


EXT_TO_HINT: dict[str, str] = {
    **dict.fromkeys((FLAC_EXT, ".mp3", ".m4a", ".aac", ".wav", ".aif", ".aiff", ".ape", ".ogg", ".opus", ".wma", ".dsf", ".dff", ".wv", ".ac3", ".shn", ".tta", ".tak", ".mpc"), "audio_candidate"),
    **dict.fromkeys((".zip", ".rar", ".7z", ".tar", ".gz", ".bz2", ".xz"), "archive"),
    ".cue": "cue",
    **dict.fromkeys((".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tif", ".tiff"), "image"),
    **dict.fromkeys((".mp4", ".mkv", ".iso", ".bin", ".mds", ".mdf", ".vob", ".bdmv", ".m2ts"), "video_or_disc_image"),
}


def hint(path: Path) -> str:
    return EXT_TO_HINT.get(path.suffix.lower(), "other")


SKILL_MD_NAME = "SKILL.md"
SEMVER_PATTERN = re.compile(r"\d+\.\d+\.\d+", re.ASCII)


def _format_issue(error: Exception, code: str, path: str) -> dict:
    return error.issue if isinstance(error, GuardError) else {"code": code, "path": path, "detail": str(error)}


def _inventory_entry(path: Path, rel: str, info: os.stat_result, state_dirs: list[str] | None,
                     include_state: bool) -> tuple[dict, Path | None, tuple[dict, Path, os.stat_result] | None]:
    record: dict = {"path": rel, "size": info.st_size, "mtime_ns": info.st_mtime_ns}
    protected = is_protected(rel, state_dirs)
    if protected:
        record.update(protected_state=True, disposition="SKIPPED")
        if not include_state:
            record.update(kind="state_boundary", contents_scanned=False)
            return record, None, None
    if stat.S_ISLNK(info.st_mode):
        record.update(kind="symlink", target=os.readlink(path), disposition="SKIPPED")
    elif stat.S_ISDIR(info.st_mode):
        record["kind"] = "directory"
        return record, path, None
    elif stat.S_ISREG(info.st_mode):
        record.update(kind="file", hint="state_artifact" if protected else hint(path), links=info.st_nlink)
        if info.st_nlink > 1:
            record["disposition"] = "REVIEW_REQUIRED"
        return record, None, (record, path, info)
    else:
        record.update(kind="special", disposition="REVIEW_REQUIRED")
    return record, None, None


def _scan_directory(root: Path, directory: Path, state_dirs: list[str] | None,
                    include_state: bool) -> tuple[list[dict], list[Path], list[tuple[dict, Path, os.stat_result]], list[dict]]:
    # Recheck queued directories so replaced symlinks are not intentionally followed.
    if not stat.S_ISDIR(directory.lstat().st_mode):
        raise GuardError("DIRECTORY_CHANGED", str(directory), "Directory changed during inventory.")
    with os.scandir(directory) as scan:
        entries = sorted(scan, key=lambda e: e.name)
    records, subdirs, hash_jobs, issues = [], [], [], []
    for entry in entries:
        path = directory / entry.name
        rel = path.relative_to(root).as_posix()
        try:
            info = entry.stat(follow_symlinks=False)
            record, subdir, hash_job = _inventory_entry(path, rel, info, state_dirs, include_state)
            if hash_job is not None:
                hash_jobs.append(hash_job)
            else:
                records.append(record)
            if subdir is not None:
                subdirs.append(subdir)
        except (OSError, GuardError) as error:
            issues.append(_format_issue(error, "READ_ERROR", rel))
    return records, subdirs, hash_jobs, issues


def _resolve_scan_start(root: Path, subdir: str | None) -> Path:
    if subdir is None:
        return root
    current = root
    for component in parts(subdir):
        current = current / component
        info = current.lstat()
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
            raise GuardError("INVALID_SUBDIR", subdir, "Subdir must be a real directory inside root (never a symlink).")
    return current


def _hash_one_record(job: tuple[dict, Path, os.stat_result]) -> tuple[dict | None, dict | None]:
    record, path, info = job
    try:
        record["sha256"] = fingerprint(path, stat_result=info)
        return record, None
    except (OSError, GuardError) as error:
        return None, _format_issue(error, "READ_ERROR", record["path"])


def _hash_pending_records(
    pending_hashes: list[tuple[dict, Path, os.stat_result]],
    *,
    skip_video_hash: bool,
    jobs: int,
    records: list[dict],
    issues: list[dict],
) -> None:
    to_hash = []
    for job in pending_hashes:
        if skip_video_hash and job[0].get("hint") == "video_or_disc_image":
            records.append(job[0])
        else:
            to_hash.append(job)
    workers = max(1, int(jobs))
    if workers > 1 and len(to_hash) >= 2:
        from concurrent.futures import ThreadPoolExecutor

        with ThreadPoolExecutor(max_workers=min(workers, len(to_hash))) as pool:
            outcomes = list(pool.map(_hash_one_record, to_hash))
    else:
        outcomes = [_hash_one_record(job) for job in to_hash]
    for hashed_record, err_issue in outcomes:
        if err_issue is not None:
            issues.append(err_issue)
        elif hashed_record is not None:
            records.append(hashed_record)


def inventory(root: Path, with_hash: bool = False, state_dirs: list[str] | None = None,
              include_state: bool = False, *, subdir: str | None = None,
              skip_video_hash: bool = False, jobs: int = 4) -> dict:
    protected_roots(state_dirs)
    start_dir = _resolve_scan_start(root, subdir)
    records, pending_hashes, issues = [], [], []
    pending = [start_dir]
    while pending:
        directory = pending.pop()
        try:
            dir_records, subdirs, dir_hashes, dir_issues = _scan_directory(root, directory, state_dirs, include_state)
            records.extend(dir_records)
            pending_hashes.extend(dir_hashes)
            pending.extend(subdirs)
            issues.extend(dir_issues)
        except (OSError, GuardError) as error:
            issues.append(_format_issue(error, "READ_ERROR", str(directory)))
    if with_hash and pending_hashes:
        _hash_pending_records(pending_hashes, skip_video_hash=skip_video_hash, jobs=jobs, records=records, issues=issues)
    else:
        records.extend(job[0] for job in pending_hashes)
    payload = {
        "schema_version": 1, "root": str(root), "ok": not issues,
        "classification": "Extension hints only; music type and codec remain unverified.",
        "tools": {name: shutil.which(name) for name in ("ffprobe", "ffmpeg", "flac", "metaflac", "kid3-cli", "shntool", "mac", "beet", "7z", "unzip", "bsdtar", "unrar", "iconv")},
        "protected_state_dirs": [DEFAULT_STATE_DIR, *(state_dirs or [])],
        "files": sorted(records, key=lambda r: r["path"]), "issues": issues,
    }
    if subdir is not None:
        payload["subdir"] = subdir
    return payload


def fs_limit(root: Path, name: str, fallback: int) -> int:
    key = (root, name)
    cached = _FS_LIMIT_CACHE.get(key)
    if cached is not None:
        return cached
    try:
        result = os.pathconf(root, name)
        resolved = result if result > 0 else fallback
    except (AttributeError, OSError, ValueError):
        resolved = fallback
    _FS_LIMIT_CACHE[key] = resolved
    return resolved


def validate_target_name(root: Path, value: str) -> tuple[str, ...]:
    components = parts(value)
    name_max = fs_limit(root, "PC_NAME_MAX", 255)
    path_max = fs_limit(root, "PC_PATH_MAX", 4096)
    for component in components:
        rules_mod = _rules()
        try:
            normalized = rules_mod.sanitize_component(component)
        except rules_mod.RuleError:
            normalized = None
        if normalized != component:
            raise GuardError("INVALID_TARGET_NAME", value, "Apply canonical display and filename rules first.")
        if len(os.fsencode(component)) > name_max:
            raise GuardError("NAME_TOO_LONG", value, "A target component is too long; do not truncate it.")
    if len(os.fsencode(str(root.joinpath(*components)))) >= path_max:
        raise GuardError("PATH_TOO_LONG", value, "Target path exceeds the filesystem limit.")
    return components


def _directory_collision_index(directory: Path, cache: dict[Path, dict[str, list[str]]] | None) -> dict[str, list[str]]:
    if cache is not None and directory in cache:
        return cache[directory]
    index: dict[str, list[str]] = {}
    with os.scandir(directory) as scan:
        for entry in scan:
            index.setdefault(collision_key(entry.name), []).append(entry.name)
    if cache is not None:
        cache[directory] = index
    return index


def check_existing_target(root: Path, target: str, keep: bool, *,
                          components: tuple[str, ...] | None = None,
                          dir_cache: dict[Path, dict[str, list[str]]] | None = None) -> None:
    if components is None:
        components = validate_target_name(root, target)
    current = root
    for i, component in enumerate(components):
        index = _directory_collision_index(current, dir_cache)
        matches = index.get(collision_key(component), [])
        if not matches:
            return
        if matches != [component]:
            raise GuardError("EXISTING_ALIAS_COLLISION", target, "Existing path differs only by case or Unicode normalization.")
        current = current / component
        info = current.lstat()
        if stat.S_ISLNK(info.st_mode):
            raise GuardError("SYMLINK", target, "Target or ancestor is a symlink.")
        if i == len(components) - 1:
            if not keep:
                raise GuardError("TARGET_EXISTS", target, "Existing targets cannot be overwritten, including source files.")
        elif not stat.S_ISDIR(info.st_mode):
            raise GuardError("NOT_DIRECTORY", target, "A target ancestor is an existing file.")


def validate_plan_shape(plan: dict) -> None:
    if (not isinstance(plan, dict) or set(plan) != {"schema_version", "entries"}
            or type(plan.get("schema_version")) is not int or plan["schema_version"] != 1
            or not isinstance(plan.get("entries"), list) or not plan["entries"]):
        raise GuardError("INVALID_PLAN", "", "Expected schema_version 1 and a nonempty entries list, with no other keys.")
    for index, entry in enumerate(plan["entries"]):
        required = {"source", "target", "source_sha256", "operation"}
        if not isinstance(entry, dict) or set(entry) != required or any(not isinstance(v, str) for v in entry.values()):
            raise GuardError("INVALID_PLAN", str(index), "Entry must contain source, target, source_sha256 and operation strings only.")
        if entry["operation"] not in {"create", "keep"} or not re.fullmatch(r"[0-9a-fA-F]{64}", entry["source_sha256"]):
            raise GuardError("INVALID_PLAN", str(index), "Invalid operation or SHA-256.")


def _record_target_spellings(components: tuple[str, ...], key: tuple[str, ...], target: str,
                             targets: dict, spellings: dict) -> None:
    if key in targets:
        raise GuardError("PLAN_COLLISION", target, "Multiple entries address the same normalized target.")
    for i in range(1, len(key) + 1):
        prefix, spelling = key[:i], components[:i]
        if prefix in spellings and spellings[prefix] != spelling:
            raise GuardError("PLAN_ALIAS_COLLISION", target, "Planned path components differ only by case or Unicode normalization.")
        spellings[prefix] = spelling
    targets[key] = target


def _check_path_entry(root: Path, entry: dict, state_dirs: list[str] | None, targets: dict, spellings: dict,
                      dir_cache: dict[Path, dict[str, list[str]]], hash_cache: dict[str, str]) -> None:
    reject_state_path(entry["source"], state_dirs)
    reject_state_path(entry["target"], state_dirs)
    src_rel = entry["source"]
    actual_sha = hash_cache.get(src_rel)
    if actual_sha is None:
        source = source_path(root, src_rel)
        actual_sha = fingerprint(source)
        hash_cache[src_rel] = actual_sha
    if actual_sha != entry["source_sha256"].lower():
        raise GuardError("SOURCE_CHANGED", src_rel, "Source SHA-256 differs from the reviewed snapshot.")
    keep = entry["operation"] == "keep"
    if keep and src_rel != entry["target"]:
        raise GuardError("INVALID_KEEP", entry["target"], "keep requires identical source and target paths.")
    components = validate_target_name(root, entry["target"])
    key = tuple(collision_key(c) for c in components)
    _record_target_spellings(components, key, entry["target"], targets, spellings)
    check_existing_target(root, entry["target"], keep, components=components, dir_cache=dir_cache)


def check_paths(root: Path, plan: dict, state_dirs: list[str] | None = None) -> dict:
    protected_roots(state_dirs)
    validate_plan_shape(plan)
    issues, targets, spellings = [], {}, {}
    dir_cache: dict[Path, dict[str, list[str]]] = {}
    hash_cache: dict[str, str] = {}
    for index, entry in enumerate(plan["entries"]):
        try:
            _check_path_entry(root, entry, state_dirs, targets, spellings, dir_cache, hash_cache)
        except (OSError, GuardError) as error:
            issue = _format_issue(error, "FILESYSTEM_ERROR", entry["source"])
            issues.append({"entry": index, **issue})
    for key, target in targets.items():
        if any(key[:i] in targets for i in range(1, len(key))):
            issues.append({"code": "PLAN_FILE_DIRECTORY_COLLISION", "path": target, "detail": "A planned file is also used as a parent directory."})
    return {"schema_version": 1, "root": str(root), "ok": not issues, "checked": len(plan["entries"]), "scope": "paths_only", "issues": issues}


def unique_object(pairs: list) -> dict:
    result = {}
    for key, value in pairs:
        if key in result:
            raise GuardError("INVALID_PLAN", key, "Duplicate JSON keys are not accepted.")
        result[key] = value
    return result


def skill_version(skill_md: Path | None = None) -> str:
    import yaml

    target = skill_md or (Path(__file__).resolve().parent.parent / SKILL_MD_NAME)
    text = target.read_text(encoding="utf-8")
    front = re.match(r"\A---\r?\n(.*?)\r?\n---(?:\r?\n|\Z)", text, re.S)
    if not front:
        raise GuardError("INVALID_SKILL_VERSION", SKILL_MD_NAME, "Missing YAML frontmatter in SKILL.md.")
    try:
        parsed = yaml.safe_load(front[1])
    except yaml.YAMLError as error:
        raise GuardError("INVALID_SKILL_VERSION", SKILL_MD_NAME, f"Invalid YAML frontmatter: {error}") from error
    metadata = parsed.get("metadata") if isinstance(parsed, dict) else None
    version = metadata.get("version") if isinstance(metadata, dict) else None
    if not isinstance(version, str) or not SEMVER_PATTERN.fullmatch(version):
        raise GuardError("INVALID_SKILL_VERSION", SKILL_MD_NAME, "Expected metadata.version as a quoted semantic version.")
    return version


def directory_entries(root: Path, relative: str) -> list[Path]:
    current = root
    for component in parts(relative):
        current = current / component
        if not stat.S_ISDIR(current.lstat().st_mode):
            raise GuardError("INVALID_HISTORY_DIRECTORY", relative, "History directories must be real directories, never symlinks.")
    return sorted(current.iterdir(), key=lambda p: p.name)


def actual_state_roots(root: Path, state_dirs: list[str] | None) -> tuple[list[str], list[dict]]:
    result, issues = [], []
    for components in protected_roots(state_dirs):
        current = root
        for component in components:
            matches = [p for p in current.iterdir() if collision_key(p.name) == component]
            if not matches:
                break
            if len(matches) != 1 or not stat.S_ISDIR(matches[0].lstat().st_mode):
                issues.append({"code": "INVALID_STATE_DIRECTORY", "path": str(current / component), "detail": "State path is ambiguous, linked or not a directory; it was not traversed."})
                break
            current = matches[0]
        else:
            result.append(current.relative_to(root).as_posix())
    return list(dict.fromkeys(result)), issues


def _validate_event_header(event: dict, root: Path, run_id: str, album_id: str, filename: str, vocabulary) -> None:
    required = {"schema_version", "root", "run_id", "album_id", "sequence", "skill_version", "phase", "status", "match_status", "expected_files", "removed_paths"}
    if not isinstance(event, dict) or set(event) not in (required, required | {"details"}):
        raise GuardError("INVALID_HISTORY", filename, "Event fields do not match the documented schema.")
    sequence = event["sequence"]
    identity_ok = (type(event["schema_version"]) is int and event["schema_version"] == 1
                   and event["root"] == str(root) and event["run_id"] == run_id and event["album_id"] == album_id
                   and type(sequence) is int and sequence >= 1 and filename == f"{sequence:06d}.json")
    fields_ok = (isinstance(event["skill_version"], str) and bool(event["skill_version"])
                 and event["phase"] in vocabulary.phases
                 and event["status"] in (None, *vocabulary.execution)
                 and isinstance(event["match_status"], str) and event["match_status"] in vocabulary.match
                 and isinstance(event["expected_files"], list) and bool(event["expected_files"])
                 and isinstance(event["removed_paths"], list)
                 and ("details" not in event or isinstance(event["details"], dict)))
    if not identity_ok or not fields_ok:
        raise GuardError("INVALID_HISTORY", filename, "Invalid event identity, phase, status or file manifest.")


def _validate_expected_files(expected_files: list, filename: str, state_dirs: list[str] | None, seen: set) -> tuple[int, int]:
    outputs, staging = 0, 0
    for entry in expected_files:
        if (not isinstance(entry, dict) or set(entry) != {"path", "sha256", "role"}
                or entry["role"] not in ("source", "output", "preserved", "staging")
                or not isinstance(entry["sha256"], str) or not re.fullmatch(r"[0-9a-f]{64}", entry["sha256"])):
            raise GuardError("INVALID_HISTORY", filename, "Invalid expected_files entry.")
        key = tuple(collision_key(p) for p in parts(entry["path"]))
        if key in seen:
            raise GuardError("INVALID_HISTORY", entry["path"], "Duplicate or aliased expected path.")
        seen.add(key)
        if entry["role"] in ("source", "output"):
            reject_state_path(entry["path"], state_dirs)
        if entry["role"] == "output":
            outputs += 1
        elif entry["role"] == "staging":
            staging += 1
    return outputs, staging


def validate_event(event: dict, root: Path, run_id: str, album_id: str, filename: str,
                   state_dirs: list[str] | None, vocabulary=None) -> None:
    vocabulary = vocabulary or _rules().read_vocabulary()
    _validate_event_header(event, root, run_id, album_id, filename, vocabulary)
    seen: set = set()
    outputs, staging = _validate_expected_files(event["expected_files"], filename, state_dirs, seen)
    for removed in event["removed_paths"]:
        key = tuple(collision_key(p) for p in parts(removed))
        if key in seen:
            raise GuardError("INVALID_HISTORY", removed, "Removed path duplicates an expected or removed path.")
        seen.add(key)
    if event["status"] == "COMPLETED" and (event["phase"] != vocabulary.phases[-1] or not outputs or staging):
        raise GuardError("INVALID_HISTORY", filename,
                         f"COMPLETED requires {vocabulary.phases[-1]}, verified output manifest entries, and no remaining staging files.")


def _check_expected_file(root: Path, item: dict) -> dict | None:
    actual = None
    try:
        actual = fingerprint(source_path(root, item["path"]))
        if actual != item["sha256"]:
            raise GuardError("HISTORY_FILE_CHANGED", item["path"], "Recorded SHA-256 differs from the current file.")
        return None
    except (OSError, GuardError) as error:
        issue = _format_issue(error, "HISTORY_FILE_MISSING", item["path"])
        return {**issue, "expected_sha256": item["sha256"], "actual_sha256": actual, "role": item["role"]}


def _check_removed_path(root: Path, relative: str) -> dict | None:
    current = root
    try:
        for component in parts(relative):
            current = current / component
            info = current.lstat()
            if stat.S_ISLNK(info.st_mode):
                raise GuardError("SYMLINK", relative, "Removed path now crosses a symlink.")
        return {"code": "REMOVED_PATH_REAPPEARED", "path": relative}
    except FileNotFoundError:
        return None
    except (OSError, GuardError) as error:
        return _format_issue(error, "HISTORY_PATH_ERROR", relative)


def check_event_files(root: Path, event: dict) -> list[dict]:
    issues = []
    for item in event["expected_files"]:
        issue = _check_expected_file(root, item)
        if issue is not None:
            issues.append(issue)
    for relative in event["removed_paths"]:
        issue = _check_removed_path(root, relative)
        if issue is not None:
            issues.append(issue)
    return issues


def _load_album_events(root: Path, run_name: str, album: Path, state_dirs: list[str] | None,
                       vocabulary, view: dict) -> None:
    album_rel = album.relative_to(root).as_posix()
    try:
        for identity in (run_name, album.name):
            if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}", identity):
                raise GuardError("INVALID_HISTORY", album_rel, "Run and album IDs must be opaque ASCII identifiers of 1–64 characters.")
        events = directory_entries(root, f"{album_rel}/events")
        if not events:
            raise GuardError("INVALID_HISTORY", album_rel, "Album has no event snapshots.")
        for event_path in events:
            rel = event_path.relative_to(root).as_posix()
            file = source_path(root, rel)
            event = json.loads(_read_verified_text(file), object_pairs_hook=unique_object)
            validate_event(event, root, run_name, album.name, file.name, state_dirs, vocabulary)
            view["records"].append({"record_path": rel, "event": event})
    except (OSError, ValueError) as error:
        view["issues"].append(_format_issue(error, "INVALID_HISTORY", album_rel))


def _collect_run_history(root: Path, run: Path, state_dirs: list[str] | None,
                         vocabulary, albums: dict, issues: list[dict]) -> None:
    run_rel = run.relative_to(root).as_posix()
    try:
        run_entries = directory_entries(root, run_rel)
        if not any(p.name == "albums" for p in run_entries):
            raise GuardError("UNRECOGNIZED_HISTORY", run_rel, "Run has no canonical albums directory; explicitly review legacy or interrupted setup.")
        for album in directory_entries(root, f"{run_rel}/albums"):
            view = albums.setdefault(album.name, {"album_id": album.name, "records": [], "issues": []})
            _load_album_events(root, run.name, album, state_dirs, vocabulary, view)
    except (OSError, ValueError) as error:
        issues.append(_format_issue(error, "INVALID_HISTORY", run_rel))


def _collect_state_history(root: Path, state: str, state_dirs: list[str] | None,
                           vocabulary, albums: dict, issues: list[dict]) -> None:
    state_entries = directory_entries(root, state)
    if not state_entries:
        return
    if not any(p.name == "runs" for p in state_entries):
        issues.append({"code": "UNRECOGNIZED_HISTORY", "path": state, "detail": "State data has no runs directory; review or migrate existing records."})
        return
    for run in directory_entries(root, f"{state}/runs"):
        _collect_run_history(root, run, state_dirs, vocabulary, albums, issues)


def _finalize_album_view(root: Path, album_id: str, view: dict, version: str, global_issues: list[dict]) -> dict:
    records = sorted(view.pop("records"), key=lambda r: r["event"]["sequence"])
    sequences = [r["event"]["sequence"] for r in records]
    if len(sequences) != len(set(sequences)):
        view["issues"].append({"code": "DUPLICATE_SEQUENCE", "path": album_id})
    latest = records[-1] if records else None
    if latest and not view["issues"]:
        view["issues"].extend({**issue, "record_path": latest["record_path"],
                               "sequence": latest["event"]["sequence"], "run_id": latest["event"]["run_id"]}
                              for issue in check_event_files(root, latest["event"]))
        if latest["event"]["skill_version"] != version:
            view["issues"].append({"code": "SKILL_VERSION_CHANGED", "path": latest["record_path"], "detail": "Revalidate domain rules with the current skill before reuse."})
    valid = bool(latest) and not view["issues"] and not global_issues
    view.update(latest=latest, integrity_ok=valid,
                reuse_candidate=valid and latest["event"]["status"] == "COMPLETED")
    return view


def history(root: Path, state_dirs: list[str] | None = None) -> dict:
    """Rebuild a cross-run view from immutable per-album snapshots; never write state."""
    version = skill_version()
    vocabulary = _rules().read_vocabulary()
    issues, albums = [], {}
    try:
        states, state_issues = actual_state_roots(root, state_dirs)
        issues.extend(state_issues)
        for state in states:
            _collect_state_history(root, state, state_dirs, vocabulary, albums, issues)
    except (OSError, ValueError) as error:
        issues.append(_format_issue(error, "INVALID_HISTORY", str(root)))
    results = [_finalize_album_view(root, album_id, view, version, issues)
               for album_id, view in sorted(albums.items())]
    return {"schema_version": 1, "root": str(root), "skill_version": version,
            "ok": not issues and all(a["integrity_ok"] for a in results),
            "scope": "recorded_files_only", "albums": results, "issues": issues}


def _collect_album_staging_refs(root: Path, album_id: str, view: dict,
                                active: set[tuple[str, ...]], issues: list[dict]) -> None:
    records = sorted(view["records"], key=lambda r: r["event"]["sequence"])
    sequences = [r["event"]["sequence"] for r in records]
    if len(sequences) != len(set(sequences)):
        view["issues"].append({"code": "DUPLICATE_SEQUENCE", "path": album_id})
    issues.extend(view["issues"])
    if view["issues"] or not records:
        return
    latest = records[-1]
    event = latest["event"]
    if event["status"] == "COMPLETED":
        return
    for item in event["expected_files"]:
        if item["role"] != "staging":
            continue
        active.add(tuple(collision_key(p) for p in parts(item["path"])))
        issue = _check_expected_file(root, item)
        if issue is not None:
            issues.append({**issue, "record_path": latest["record_path"],
                           "sequence": event["sequence"], "run_id": event["run_id"]})


def _load_latest_staging_state(root: Path, state_dirs: list[str] | None) -> tuple[set[tuple[str, ...]], list[dict]]:
    vocabulary = _rules().read_vocabulary()
    states, state_issues = actual_state_roots(root, state_dirs)
    albums: dict = {}
    history_issues: list[dict] = []
    for state in states:
        try:
            entries = directory_entries(root, state)
            if any(p.name == "runs" for p in entries):
                _collect_state_history(root, state, state_dirs, vocabulary, albums, history_issues)
        except (OSError, ValueError) as error:
            history_issues.append(_format_issue(error, "INVALID_HISTORY", state))
    active: set[tuple[str, ...]] = set()
    issues: list[dict] = [*state_issues, *history_issues]
    for album_id, view in sorted(albums.items()):
        _collect_album_staging_refs(root, album_id, view, active, issues)
    return active, issues


def _is_temp_residue(name: str, in_state_or_staging: bool, policy) -> bool:
    normalized = collision_key(name)
    if any(normalized.endswith(suffix) for suffix in policy.root_temp_suffixes):
        return True
    if any(marker in normalized for marker in policy.root_temp_infixes):
        return True
    return in_state_or_staging and any(normalized.endswith(suffix) for suffix in policy.staging_temp_suffixes)


def _has_runs_dir(directory: Path) -> bool:
    with os.scandir(directory) as scan:
        for entry in scan:
            if collision_key(entry.name) == "runs" and stat.S_ISDIR((directory / entry.name).lstat().st_mode):
                return True
    return False


def _inspect_bypass_entry(root: Path, path: Path, pending: list[Path], issues: list[dict]) -> tuple[int, int]:
    rel = path.relative_to(root).as_posix()
    try:
        info = path.lstat()
    except OSError as error:
        issues.append(_format_issue(error, "READ_ERROR", rel))
        return 0, 0
    if stat.S_ISLNK(info.st_mode):
        issues.append({"code": "SYMLINK", "path": rel, "detail": "Bypass staging entry is a symlink; not followed."})
        return 0, 0
    if stat.S_ISDIR(info.st_mode):
        pending.append(path)
        return 0, 0
    if stat.S_ISREG(info.st_mode):
        return 1, info.st_size
    issues.append({"code": "NOT_REGULAR", "path": rel, "detail": "Special file inside bypass staging directory."})
    return 0, 0


def _summarize_bypass_dir(root: Path, bypass: Path, issues: list[dict]) -> dict:
    file_count, total_bytes = 0, 0
    pending = [bypass]
    while pending:
        current = pending.pop()
        if not stat.S_ISDIR(current.lstat().st_mode):
            continue
        with os.scandir(current) as scan:
            entries = sorted(scan, key=lambda e: e.name)
        for entry in entries:
            count, size = _inspect_bypass_entry(root, current / entry.name, pending, issues)
            file_count += count
            total_bytes += size
    return {"path": bypass.relative_to(root).as_posix(), "file_count": file_count, "bytes": total_bytes}


def _record_regular_staging_file(rel: str, size: int, in_state: bool, in_staging: bool, policy,
                                 active: set[tuple[str, ...]], state: dict) -> None:
    if _is_temp_residue(Path(rel).name, in_state or in_staging, policy):
        state["temp_files"].append({"path": rel, "size": size})
        state["issues"].append({"code": "TEMP_FILE_RESIDUE", "path": rel, "size": size,
                                "detail": "Temporary or decode scratch file remains in workspace."})
        return
    if not in_staging:
        return
    key = tuple(collision_key(p) for p in parts(rel))
    if key in active:
        state["active_recovery_files"].append({"path": rel, "size": size})
    else:
        state["orphaned_staging_files"].append({"path": rel, "size": size})
        state["issues"].append({"code": "ORPHANED_STAGING_FILE", "path": rel, "size": size,
                                "detail": "Staging or quarantine file is not referenced by any active non-COMPLETED snapshot."})


def _handle_staging_subdir(root: Path, directory: Path, path: Path, rel: str, in_state: bool, in_staging: bool,
                           state_dirs: list[str] | None, policy, state: dict) -> tuple[Path, bool, bool] | None:
    name_key = collision_key(path.name)
    protected = is_protected(rel, state_dirs)
    if directory == root and not protected and name_key in policy.bypass_dirs:
        summary = _summarize_bypass_dir(root, path, state["issues"])
        state["unregistered_staging_dirs"].append(summary)
        state["issues"].append({"code": "UNREGISTERED_STAGING_DIR", **summary,
                                "detail": "Unregistered bypass staging directory found at root; register via --state-dir or evict it."})
        return None
    if protected and not in_state:
        whole_staging = collision_key(rel) != DEFAULT_STATE_DIR and not _has_runs_dir(path)
        return (path, True, whole_staging)
    next_staging = in_staging or (in_state and name_key in policy.state_staging_dirs)
    return (path, in_state or protected, next_staging)


def _inspect_staging_entry(root: Path, directory: Path, path: Path, in_state: bool, in_staging: bool,
                           state_dirs: list[str] | None, policy, active: set[tuple[str, ...]],
                           state: dict) -> tuple[Path, bool, bool] | None:
    rel = path.relative_to(root).as_posix()
    try:
        info = path.lstat()
    except OSError as error:
        state["issues"].append(_format_issue(error, "READ_ERROR", rel))
        return None
    if stat.S_ISLNK(info.st_mode):
        is_bypass = directory == root and collision_key(path.name) in policy.bypass_dirs
        if in_staging or is_bypass:
            state["issues"].append({"code": "SYMLINK", "path": rel, "detail": "Staging entry is a symlink; not followed."})
        return None
    if stat.S_ISDIR(info.st_mode):
        return _handle_staging_subdir(root, directory, path, rel, in_state, in_staging, state_dirs, policy, state)
    if stat.S_ISREG(info.st_mode):
        _record_regular_staging_file(rel, info.st_size, in_state, in_staging, policy, active, state)
        return None
    if in_staging:
        state["issues"].append({"code": "NOT_REGULAR", "path": rel, "detail": "Special file inside staging directory."})
    return None


def _scan_staging_directory(root: Path, directory: Path, in_state: bool, in_staging: bool,
                            state_dirs: list[str] | None, policy, active: set[tuple[str, ...]],
                            state: dict) -> list[tuple[Path, bool, bool]]:
    if not stat.S_ISDIR(directory.lstat().st_mode):
        raise GuardError("DIRECTORY_CHANGED", str(directory), "Directory changed during staging audit.")
    with os.scandir(directory) as scan:
        entries = sorted(scan, key=lambda e: e.name)
    if in_staging and not entries:
        rel_dir = directory.relative_to(root).as_posix()
        state["empty_staging_dirs"].append(rel_dir)
        state["issues"].append({"code": "EMPTY_STAGING_DIR", "path": rel_dir,
                                "detail": "Empty staging or quarantine directory remains after cleanup."})
        return []
    subdirs: list[tuple[Path, bool, bool]] = []
    for entry in entries:
        queued = _inspect_staging_entry(root, directory, directory / entry.name, in_state, in_staging,
                                        state_dirs, policy, active, state)
        if queued is not None:
            subdirs.append(queued)
    return subdirs


def staging_audit(root: Path, state_dirs: list[str] | None = None) -> dict:
    """Audit staging/quarantine drainage, temp/PCM residue, and unregistered bypass staging dirs."""
    protected_roots(state_dirs)
    policy = _rules().read_staging_policy()
    active, initial_issues = _load_latest_staging_state(root, state_dirs)
    state: dict = {
        "active_recovery_files": [],
        "orphaned_staging_files": [],
        "temp_files": [],
        "empty_staging_dirs": [],
        "unregistered_staging_dirs": [],
        "issues": initial_issues,
    }
    pending: list[tuple[Path, bool, bool]] = [(root, False, False)]
    while pending:
        directory, in_state, in_staging = pending.pop()
        try:
            pending.extend(_scan_staging_directory(root, directory, in_state, in_staging, state_dirs, policy, active, state))
        except (OSError, GuardError) as error:
            state["issues"].append(_format_issue(error, "READ_ERROR", str(directory)))

    for key in ("active_recovery_files", "orphaned_staging_files", "temp_files", "unregistered_staging_dirs"):
        state[key].sort(key=lambda item: item["path"])
    state["empty_staging_dirs"].sort()
    active_bytes = sum(item["size"] for item in state["active_recovery_files"])
    orphaned_bytes = sum(item["size"] for item in state["orphaned_staging_files"])
    temp_bytes = sum(item["size"] for item in state["temp_files"])
    unregistered_bytes = sum(item["bytes"] for item in state["unregistered_staging_dirs"])
    return {
        "schema_version": 1,
        "root": str(root),
        "ok": not state["issues"],
        "scope": "staging_and_temp_residue_only",
        "protected_state_dirs": [DEFAULT_STATE_DIR, *(state_dirs or [])],
        **{k: state[k] for k in ("active_recovery_files", "orphaned_staging_files", "temp_files",
                                 "empty_staging_dirs", "unregistered_staging_dirs")},
        "summary": {
            "active_recovery_count": len(state["active_recovery_files"]),
            "active_recovery_bytes": active_bytes,
            "orphaned_staging_count": len(state["orphaned_staging_files"]),
            "orphaned_staging_bytes": orphaned_bytes,
            "temp_file_count": len(state["temp_files"]),
            "temp_file_bytes": temp_bytes,
            "empty_staging_dir_count": len(state["empty_staging_dirs"]),
            "unregistered_staging_dir_count": len(state["unregistered_staging_dirs"]),
            "unregistered_staging_bytes": unregistered_bytes,
            "total_residual_bytes": orphaned_bytes + temp_bytes + unregistered_bytes,
        },
        "issues": state["issues"],
    }


DISC_SUBDIR_RE = re.compile(r"^(?:cd|disc|disk)\s*\d+$", re.IGNORECASE)


def _album_source_dir(root: Path, source_rel: str) -> Path | None:
    try:
        candidate = (root.joinpath(*parts(source_rel))).parent
    except GuardError:
        return None
    if candidate == root or not candidate.is_dir():
        return None
    if DISC_SUBDIR_RE.fullmatch(candidate.name) and candidate.parent != root:
        return candidate.parent
    return candidate


def _classify_disc_layout_entry(
    child: Path,
    name: str,
    depth: int,
    root: Path,
    state_dirs: list[str] | None,
    video_dirs: set[Path],
    queue: list[tuple[Path, int]],
) -> bool:
    if is_protected(child.relative_to(root).as_posix(), state_dirs):
        return False
    try:
        mode = child.lstat().st_mode
    except OSError:
        return False
    if stat.S_ISLNK(mode):
        return False
    if stat.S_ISDIR(mode):
        if name.lower() in ("video_ts", "bdmv"):
            video_dirs.add(child)
        elif depth < 2:
            queue.append((child, depth + 1))
        return False
    return stat.S_ISREG(mode) and child.suffix.lower() in AUDIO_EXTS


def _scan_album_disc_layout(album_dir: Path, root: Path, state_dirs: list[str] | None) -> tuple[int, int]:
    """Count distinct audio-disc directories and excluded VIDEO_TS/BDMV bonus directories under an album dir."""
    audio_dirs: set[Path] = set()
    video_dirs: set[Path] = set()
    queue: list[tuple[Path, int]] = [(album_dir, 0)]
    while queue:
        current, depth = queue.pop()
        if depth > 2:
            continue
        try:
            if not stat.S_ISDIR(current.lstat().st_mode):
                continue
            with os.scandir(current) as scan:
                entries = sorted(scan, key=lambda e: e.name)
        except OSError:
            continue
        if any(
            _classify_disc_layout_entry(current / entry.name, entry.name, depth, root, state_dirs, video_dirs, queue)
            for entry in entries
        ):
            audio_dirs.add(current)
    return len(audio_dirs), len(video_dirs)


def _check_video_bonus_disctotal(root: Path, tracks: list[dict], state_dirs: list[str] | None) -> None:
    layout_cache: dict[Path, tuple[int, int]] = {}
    for track in tracks:
        if track.get("kind") != "album":
            continue
        album_dir = _album_source_dir(root, track["source"])
        if album_dir is None:
            continue
        if album_dir not in layout_cache:
            layout_cache[album_dir] = _scan_album_disc_layout(album_dir, root, state_dirs)
        audio_disc_count, video_bonus_count = layout_cache[album_dir]
        if video_bonus_count <= 0 or audio_disc_count <= 0:
            continue
        disc_total = _rules().positive_number(track["tags"], "DISCTOTAL")
        if audio_disc_count < disc_total <= audio_disc_count + video_bonus_count:
            raise GuardError(
                "VIDEO_BONUS_COUNTED_IN_DISCTOTAL",
                track["source"],
                f"DISCTOTAL={disc_total} appears to include {video_bonus_count} excluded VIDEO_TS/BDMV bonus disc(s) "
                f"alongside {audio_disc_count} audio disc(s); exclude video discs and renumber audio discs continuously.",
            )


def render_paths(root: Path, request: dict, state_dirs: list[str] | None = None) -> dict:
    if not isinstance(request, dict) or set(request) != {"tracks"} or not isinstance(request["tracks"], list) or not request["tracks"]:
        raise GuardError("INVALID_RENDER_INPUT", "", "Expected a nonempty tracks list.")
    entries = []
    rules_mod = _rules()
    whitelist = rules_mod.read_whitelist()
    for track in request["tracks"]:
        required = {"source", "source_sha256", "kind", "tags", "extension", "operation"}
        if not isinstance(track, dict) or set(track) not in (required, required | {"omissions"}):
            raise GuardError("INVALID_RENDER_INPUT", "", "Track keys must be source, source_sha256, kind, tags, extension, operation and optional omissions.")
        target = rules_mod.render_path(track["tags"], track["extension"], track["kind"], whitelist, omissions=track.get("omissions"))
        reject_state_path(track["source"], state_dirs)
        reject_state_path(target, state_dirs)
        validate_target_name(root, target)
        entries.append({"source": track["source"], "source_sha256": track["source_sha256"], "target": target, "operation": track["operation"]})
    _check_video_bonus_disctotal(root, request["tracks"], state_dirs)
    result = {"schema_version": 1, "entries": entries}
    validate_plan_shape(result)
    return result


COVER_SOURCES = frozenset({"online", "embedded", "local_scan_front", "local_scan_crop", "missing"})


def _parse_crop_arg(raw: str | None) -> tuple[int, int, int, int] | None:
    if raw is None:
        return None
    fields = [part.strip() for part in raw.split(",")]
    if len(fields) != 4 or any(not re.fullmatch(r"-?\d+", field) for field in fields):
        raise _rules().RuleError("INVALID_CROP_BOX", f"Expected --crop LEFT,TOP,RIGHT,BOTTOM as four integers: {raw}")
    return (int(fields[0]), int(fields[1]), int(fields[2]), int(fields[3]))


def _validate_sidecar_plan_shape(plan: dict) -> None:
    required = {"schema_version", "album_id", "online_metadata_verified", "online_cover_verified", "cover_source", "entries"}
    if not isinstance(plan, dict) or set(plan) != required:
        raise GuardError("INVALID_SIDECAR_PLAN", "", "Sidecar plan keys do not match schema_version 1.")
    if (type(plan["schema_version"]) is not int or plan["schema_version"] != 1
            or not isinstance(plan["album_id"], str) or not plan["album_id"].strip()
            or type(plan["online_metadata_verified"]) is not bool
            or type(plan["online_cover_verified"]) is not bool
            or plan["cover_source"] not in COVER_SOURCES
            or not isinstance(plan["entries"], list) or not plan["entries"]):
        raise GuardError("INVALID_SIDECAR_PLAN", "", "Invalid sidecar plan header or empty entries.")
    for idx, entry in enumerate(plan["entries"]):
        if (not isinstance(entry, dict) or set(entry) != {"path", "sha256", "action"}
                or not isinstance(entry["path"], str)
                or not isinstance(entry["sha256"], str) or not re.fullmatch(r"[0-9a-fA-F]{64}", entry["sha256"])
                or entry["action"] not in ("clean", "preserve")):
            raise GuardError("INVALID_SIDECAR_PLAN", str(idx), "Entry must contain path, sha256, and action (clean/preserve).")


def _evaluate_sidecar_entry(root: Path, entry: dict, state_dirs: list[str] | None, policy, online_both_verified: bool,
                            seen: set) -> tuple[dict, list[dict]]:
    rel = entry["path"]
    issues: list[dict] = []
    try:
        key = tuple(collision_key(p) for p in parts(rel))
        if key in seen:
            issues.append({"code": "DUPLICATE_SIDECAR_ENTRY", "path": rel, "detail": "Duplicate or aliased sidecar path."})
        seen.add(key)
        reject_state_path(rel, state_dirs)
        resolved = source_path(root, rel)
        actual_sha = fingerprint(resolved)
        if actual_sha != entry["sha256"].lower():
            raise GuardError("SOURCE_CHANGED", rel, "Sidecar SHA-256 differs from the reviewed snapshot.")
    except (OSError, GuardError) as error:
        issues.append(_format_issue(error, "FILESYSTEM_ERROR", rel))
        return {"path": rel, "planned_action": entry["action"], "category": None, "policy_default": None}, issues

    rule = policy.lookup(resolved.suffix.lower())
    if rule is None:
        issues.append({"code": "UNSUPPORTED_SIDECAR_EXTENSION", "path": rel,
                       "detail": f"Extension '{resolved.suffix.lower()}' is not an eligible non-music sidecar."})
        return {"path": rel, "planned_action": entry["action"], "category": None, "policy_default": None}, issues

    policy_default = rule.when_online_verified if online_both_verified else rule.when_online_incomplete
    if entry["action"] == "clean" and policy_default != "clean":
        issues.append({"code": "SIDECAR_CLEANUP_BLOCKED", "path": rel,
                       "detail": "High-quality online cover and metadata are not both verified; preserve this sidecar."})
    return {
        "path": rel,
        "planned_action": entry["action"],
        "category": rule.category,
        "policy_default": policy_default,
    }, issues


def check_sidecars(root: Path, plan: dict, state_dirs: list[str] | None = None,
                   delivery_path: Path | None = None) -> dict:
    """Validate conditional non-music sidecar cleanup/preservation plans against delivery.md policy."""
    protected_roots(state_dirs)
    _validate_sidecar_plan_shape(plan)
    policy = _rules().read_sidecar_policy(delivery_path)
    issues: list[dict] = []
    if plan["online_cover_verified"] and plan["cover_source"] != "online":
        issues.append({
            "code": "INCONSISTENT_COVER_SOURCE",
            "path": "",
            "detail": f"online_cover_verified is true but cover_source is '{plan['cover_source']}' (expected 'online').",
        })
    online_both = plan["online_metadata_verified"] and plan["online_cover_verified"] and plan["cover_source"] == "online"
    evaluated, seen = [], set()
    for entry in plan["entries"]:
        record, entry_issues = _evaluate_sidecar_entry(root, entry, state_dirs, policy, online_both, seen)
        evaluated.append(record)
        issues.extend(entry_issues)
    return {
        "schema_version": 1,
        "root": str(root),
        "album_id": plan["album_id"],
        "ok": not issues,
        "scope": "sidecar_cleanup_policy_only",
        "online_cover_and_metadata_verified": online_both,
        "entries": evaluated,
        "issues": issues,
    }


CUE_FILE_RE = re.compile(r'^\s*FILE\s+(?:"([^"]+)"|(\S+))\s+\S+', re.IGNORECASE)
CUE_TRACK_RE = re.compile(r"^\s*TRACK\s+(\d+)\s+(\S+)", re.IGNORECASE)
CUE_INDEX_RE = re.compile(r"^\s*INDEX\s+(\d+)\s+(\d+):(\d{2}):(\d{2})\s*$", re.IGNORECASE)
VIDEO_BONUS_DIRS = frozenset({"video_ts", "bdmv", "audio_ts"})
VIDEO_BONUS_EXTS = frozenset({".vob", ".ifo", ".bup", ".m2ts", ".bdmv", ".clpi", ".mpls", ".iso", ".mkv", ".mp4", ".avi", ".mov", ".wmv"})
AUDIO_EXTS = frozenset({FLAC_EXT, ".wav", ".aif", ".aiff", ".aifc", ".alac", ".m4a", ".mp3", ".ogg", ".opus", ".ape", ".wv", ".tta", ".tak", ".ofr", ".wma", ".dsf", ".dff"})


def _decode_cue_text(raw: bytes) -> tuple[str, str]:
    for encoding in ("utf-8-sig", "utf-16", "cp932", "gb18030"):
        try:
            return raw.decode(encoding), encoding
        except UnicodeDecodeError:
            continue
    raise GuardError("CUE_ENCODING_ERROR", "", "Could not decode CUE file as UTF-8, UTF-16, CP932, or GB18030.")


def _validate_cue_target(root: Path, cue_dir: Path, raw_target: str, state_dirs: list[str] | None,
                         issues: list[dict]) -> dict:
    normalized = raw_target.replace("\\", "/")
    seg_list = [p for p in normalized.split("/") if p != ""]
    if (not raw_target.strip() or "\x00" in raw_target or normalized.startswith("/")
            or PureWindowsPath(raw_target).drive or "\\" in raw_target
            or any(seg in {".", ".."} for seg in seg_list)):
        issues.append({"code": "CUE_PATH_ESCAPE", "path": raw_target, "detail": "CUE FILE target escapes or uses unsafe path syntax."})
        return {"raw": raw_target, "resolved": None, "exists": False}
    candidate = (cue_dir / normalized)
    try:
        resolved = candidate.resolve(strict=False)
        rel = resolved.relative_to(root).as_posix()
    except ValueError:
        issues.append({"code": "CUE_PATH_ESCAPE", "path": raw_target, "detail": "CUE FILE target resolves outside authorized root."})
        return {"raw": raw_target, "resolved": None, "exists": False}
    if is_protected(rel, state_dirs):
        issues.append({"code": "CUE_STATE_ESCAPE", "path": rel, "detail": "CUE FILE target points inside protected state directory."})
        return {"raw": raw_target, "resolved": rel, "exists": False}
    if not candidate.exists():
        issues.append({"code": "CUE_MISSING_SOURCE", "path": rel, "detail": "CUE FILE target does not exist."})
        return {"raw": raw_target, "resolved": rel, "exists": False}
    try:
        source_path(root, rel)
    except GuardError as error:
        issues.append(error.issue)
        return {"raw": raw_target, "resolved": rel, "exists": False}
    return {"raw": raw_target, "resolved": rel, "exists": True}


def _record_cue_index(
    m: re.Match[str],
    cue_rel: str,
    lineno: int,
    last_frames: int | None,
    current_track: dict | None,
    issues: list[dict],
) -> int | None:
    idx_num, mins, secs, frames = int(m.group(1)), int(m.group(2)), int(m.group(3)), int(m.group(4))
    if secs >= 60 or frames >= 75:
        issues.append({"code": "CUE_INVALID_INDEX", "path": cue_rel, "line": lineno, "detail": f"Invalid MSF time: {mins:02d}:{secs:02d}:{frames:02d}"})
        return last_frames
    total_frames = (mins * 60 + secs) * 75 + frames
    if last_frames is not None and total_frames < last_frames:
        issues.append({"code": "CUE_NON_MONOTONIC_INDEX", "path": cue_rel, "line": lineno, "detail": "CUE index timestamp goes backwards."})
    if current_track is not None:
        current_track["indexes"][f"{idx_num:02d}"] = f"{mins:02d}:{secs:02d}:{frames:02d}"
    return total_frames


def check_cue(root: Path, cue_rel: str, state_dirs: list[str] | None = None) -> dict:
    """Validate CUE sheet encoding, FILE target safety/existence, and TRACK/INDEX monotonicity."""
    reject_state_path(cue_rel, state_dirs)
    cue_file = source_path(root, cue_rel)
    text, encoding = _decode_cue_text(cue_file.read_bytes())
    issues: list[dict] = []
    files: list[dict] = []
    tracks: list[dict] = []
    current_file: str | None = None
    last_frames: int | None = None
    current_track: dict | None = None
    for lineno, line in enumerate(text.splitlines(), 1):
        if m := CUE_FILE_RE.match(line):
            target = m.group(1) or m.group(2) or ""
            info = _validate_cue_target(root, cue_file.parent, target, state_dirs, issues)
            files.append(info)
            current_file = info["resolved"] or target
            last_frames = None
        elif m := CUE_TRACK_RE.match(line):
            current_track = {"number": int(m.group(1)), "mode": m.group(2).upper(), "file": current_file, "indexes": {}}
            tracks.append(current_track)
        elif m := CUE_INDEX_RE.match(line):
            last_frames = _record_cue_index(m, cue_rel, lineno, last_frames, current_track, issues)
    if not files:
        issues.append({"code": "CUE_NO_FILES", "path": cue_rel, "detail": "CUE sheet declares no FILE entries."})
    if not any(t["mode"] == "AUDIO" for t in tracks):
        issues.append({"code": "CUE_NO_AUDIO_TRACKS", "path": cue_rel, "detail": "CUE sheet declares no AUDIO tracks."})
    return {
        "schema_version": 1,
        "ok": not issues,
        "scope": "cue_preflight_only",
        "cue": cue_rel,
        "encoding": encoding,
        "files": files,
        "tracks": tracks,
        "issues": issues,
    }


def _classify_archive_member(name: str, sidecar_policy) -> str:
    lower_parts = [p.lower() for p in name.split("/") if p]
    if any(p in VIDEO_BONUS_DIRS for p in lower_parts):
        return "video_bonus"
    ext = Path(name).suffix.lower()
    if ext in AUDIO_EXTS:
        return "audio"
    if ext in VIDEO_BONUS_EXTS:
        return "video_bonus"
    if ext and sidecar_policy.lookup(ext) is not None:
        return "sidecar"
    return "other"


def _check_archive_member_name(name: str, issues: list[dict]) -> bool:
    if (not name or "\x00" in name or name.startswith(("/", "\\"))
            or PureWindowsPath(name).drive or "\\" in name):
        issues.append({"code": "ARCHIVE_PATH_ESCAPE", "path": name, "detail": "Unsafe absolute or drive-qualified archive member path."})
        return False
    segs = [p for p in name.rstrip("/").split("/") if p]
    if any(seg in {".", ".."} for seg in segs):
        issues.append({"code": "ARCHIVE_PATH_ESCAPE", "path": name, "detail": "Archive member contains dot traversal segment."})
        return False
    return True


def _inspect_zip_archive(archive_file: Path, sidecar_policy, categories: dict[str, list[str]], issues: list[dict]) -> int:
    import zipfile

    member_count = 0
    with zipfile.ZipFile(archive_file, "r") as zf:
        for info in zf.infolist():
            member_count += 1
            if info.flag_bits & 0x1:
                issues.append({"code": "ARCHIVE_ENCRYPTED", "path": info.filename, "detail": "Encrypted archive member requires manual handling."})
            mode = (info.external_attr >> 16) & 0xFFFF
            if mode and stat.S_ISLNK(mode):
                issues.append({"code": "ARCHIVE_UNSAFE_MEMBER", "path": info.filename, "detail": "Archive contains a symbolic link."})
            if _check_archive_member_name(info.filename, issues) and not info.is_dir():
                categories[_classify_archive_member(info.filename, sidecar_policy)].append(info.filename)
    return member_count


def _inspect_tar_archive(archive_file: Path, sidecar_policy, categories: dict[str, list[str]], issues: list[dict]) -> int:
    import tarfile

    member_count = 0
    with tarfile.open(archive_file, "r:*") as tf:
        for member in tf.getmembers():
            member_count += 1
            if member.issym() or member.islnk() or member.isdev() or member.isfifo():
                issues.append({"code": "ARCHIVE_UNSAFE_MEMBER", "path": member.name, "detail": "Archive contains a link or special device entry."})
            if _check_archive_member_name(member.name, issues) and not member.isdir():
                categories[_classify_archive_member(member.name, sidecar_policy)].append(member.name)
    return member_count


def check_archive(root: Path, archive_rel: str) -> dict:
    """Read-only archive safety inspection (traversal, links, encryption, and member classification)."""
    import tarfile
    import zipfile

    archive_file = source_path(root, archive_rel)
    sidecar_policy = _rules().read_sidecar_policy()
    issues: list[dict] = []
    categories: dict[str, list[str]] = {"audio": [], "video_bonus": [], "sidecar": [], "other": []}
    member_count = 0
    fmt = "unknown"
    if zipfile.is_zipfile(archive_file):
        fmt = "zip"
        member_count = _inspect_zip_archive(archive_file, sidecar_policy, categories, issues)
    elif tarfile.is_tarfile(archive_file):
        fmt = "tar"
        member_count = _inspect_tar_archive(archive_file, sidecar_policy, categories, issues)
    else:
        issues.append({"code": "UNSUPPORTED_OR_ENCRYPTED_ARCHIVE", "path": archive_rel, "detail": "Only unencrypted ZIP and TAR archives are directly inspectable by stdlib preflight."})
    return {
        "schema_version": 1,
        "ok": not issues,
        "scope": "archive_preflight_only",
        "archive": archive_rel,
        "format": fmt,
        "member_count": member_count,
        "categories": {k: sorted(v) for k, v in categories.items()},
        "issues": issues,
    }


def _check_readback_cover(request: dict, pictures: list[dict], issues: list[dict]) -> None:
    front_covers = [pic for pic in pictures if pic.get("type") in (3, None)]
    if len(front_covers) > 1:
        issues.append({"code": "READBACK_MULTIPLE_COVERS", "count": len(front_covers)})
    if request.get("require_cover", False) and not front_covers:
        issues.append({"code": "READBACK_MISSING_COVER"})
    expected_sha = request.get("expected_cover_sha256")
    if expected_sha is not None and (not front_covers or front_covers[0].get("sha256") != expected_sha):
        issues.append({"code": "READBACK_COVER_SHA_MISMATCH", "expected": expected_sha, "actual": front_covers[0].get("sha256") if front_covers else None})


def check_readback(root: Path, request: dict, state_dirs: list[str] | None = None, *,
                   cover_cache: dict[str, dict] | None = None, quiet_ok: bool = False) -> dict:
    """Verify written audio tags and embedded front cover directly from the audio file on disk."""
    allowed_keys = {"audio", "kind", "expected_tags", "omissions", "require_cover", "expected_cover_sha256"}
    required_keys = {"audio", "kind", "expected_tags"}
    if not isinstance(request, dict) or not required_keys <= set(request) or set(request) - allowed_keys:
        raise GuardError("INVALID_READBACK_INPUT", "", "Expected audio, kind, expected_tags, and optional omissions/require_cover/expected_cover_sha256.")
    audio_rel = request["audio"]
    reject_state_path(audio_rel, state_dirs)
    audio_file = source_path(root, audio_rel)
    rules_mod = _rules()
    info = rules_mod.inspect_audio(audio_file, cover_cache=cover_cache, include_cue_text=False)
    issues: list[dict] = list(info["issues"])
    actual_tags = {raw_key.upper(): list(values) for raw_key, values in info["tags"].items()}
    issues.extend(rules_mod.check_tags(actual_tags, request["kind"], omissions=request.get("omissions"))["issues"])
    expected_tags = request["expected_tags"]
    if not isinstance(expected_tags, dict):
        raise GuardError("INVALID_READBACK_INPUT", audio_rel, "expected_tags must be an object mapping tag keys to value lists.")
    expected_norm = {k.upper(): v for k, v in expected_tags.items()}
    for key, expected_vals in expected_norm.items():
        if actual_tags.get(key) != expected_vals:
            issues.append({"code": "READBACK_TAG_MISMATCH", "field": key, "expected": expected_vals, "actual": actual_tags.get(key)})
    for key in sorted(set(actual_tags) - set(expected_norm)):
        issues.append({"code": "READBACK_UNEXPECTED_TAG", "field": key, "actual": actual_tags[key]})
    _check_readback_cover(request, info["pictures"], issues)
    result = {
        "schema_version": 1,
        "ok": not issues,
        "scope": "audio_readback_only",
        "audio": audio_rel,
        "tag_format": info["tag_format"],
        "policy_action": info["policy_action"],
        "picture_count": len(info["pictures"]),
        "issues": issues,
    }
    if not (quiet_ok and result["ok"]):
        result["actual_tags"] = actual_tags
    return result


def check_readback_batch(root: Path, request: dict, state_dirs: list[str] | None = None, *,
                         quiet_ok: bool = False) -> dict:
    """Single-item or multi-track album readback sharing one cover Pillow decode cache."""
    if isinstance(request, dict) and set(request) == {"items"} and isinstance(request["items"], list) and request["items"]:
        cover_cache: dict[str, dict] = {}
        results = []
        for idx, item in enumerate(request["items"]):
            try:
                results.append(check_readback(root, item, state_dirs, cover_cache=cover_cache, quiet_ok=quiet_ok))
            except (OSError, ValueError) as error:
                path_val = item.get("audio", str(idx)) if isinstance(item, dict) else str(idx)
                results.append({"ok": False, "audio": path_val, "issues": [_format_issue(error, "READBACK_ERROR", str(path_val))]})
        return {
            "schema_version": 1,
            "ok": all(r["ok"] for r in results),
            "scope": "audio_readback_batch_only",
            "checked": len(results),
            "cover_decode_cache_entries": len(cover_cache),
            "items": results,
        }
    return check_readback(root, request, state_dirs, quiet_ok=quiet_ok)


def _collect_album_targets(
    root: Path,
    album_dir: str | None,
    files: list[str] | None,
    state_dirs: list[str] | None,
) -> tuple[list[tuple[str, str]], list[dict]]:
    if album_dir is not None:
        scan = inventory(root, with_hash=False, state_dirs=state_dirs, subdir=album_dir)
        targets = [(f["path"], f["hint"]) for f in scan["files"] if f.get("kind") == "file" and not f.get("protected_state")]
        return targets, list(scan["issues"])
    targets = []
    for rel in files or []:
        reject_state_path(rel, state_dirs)
        targets.append((rel, hint(source_path(root, rel))))
    return targets, []


def _inspect_album_target(
    root: Path,
    rel: str,
    file_hint: str,
    state_dirs: list[str] | None,
    compact: bool,
    cover_cache: dict[str, dict],
    buckets: dict[str, list[dict]],
) -> None:
    if file_hint == "audio_candidate":
        info = _rules().inspect_audio(source_path(root, rel), cover_cache=cover_cache, include_cue_text=not compact)
        buckets["audio"].append({"audio": rel, **info})
    elif file_hint == "cue":
        buckets["cues"].append(check_cue(root, rel, state_dirs))
    elif file_hint == "archive":
        buckets["archives"].append(check_archive(root, rel))
    elif file_hint == "image":
        info = _rules().inspect_cover(source_path(root, rel))
        buckets["images"].append({"image": rel, **info})
    else:
        buckets["other_files"].append({"path": rel, "hint": file_hint})


def inspect_album(root: Path, *, album_dir: str | None = None, files: list[str] | None = None,
                  state_dirs: list[str] | None = None, compact: bool = False) -> dict:
    """Single-process preflight for one complete album (audio, CUE, archives, cover scans) with shared cover decode cache."""
    if (album_dir is None) == (files is None):
        raise GuardError("INVALID_ALBUM_INPUT", "", "Provide exactly one of album_dir or files.")
    targets, issues = _collect_album_targets(root, album_dir, files, state_dirs)
    cover_cache: dict[str, dict] = {}
    buckets: dict[str, list[dict]] = {"audio": [], "cues": [], "archives": [], "images": [], "other_files": []}
    for rel, file_hint in sorted(targets, key=lambda pair: pair[0]):
        try:
            _inspect_album_target(root, rel, file_hint, state_dirs, compact, cover_cache, buckets)
        except (OSError, ValueError) as error:
            issues.append(_format_issue(error, "INSPECT_ERROR", rel))
    all_ok = (not issues
              and all(i["ok"] for i in buckets["audio"])
              and all(i["ok"] for i in buckets["cues"])
              and all(i["ok"] for i in buckets["archives"]))
    return {
        "schema_version": 1,
        "ok": all_ok,
        "scope": "album_preflight_only",
        "root": str(root),
        "album_dir": album_dir,
        "cover_decode_cache_entries": len(cover_cache),
        **buckets,
        "issues": issues,
    }


DISC_IMAGE_ROOT_RE = re.compile(r"^(?:video_ts|bdmv|audio_ts)$", re.IGNORECASE)
BONUS_SUBDIR_RE = re.compile(r"^(?:video_ts|bdmv|audio_ts|(?:dvd|bd|blu-?ray)[_\s-]*bonus|bonus[_\s-]*(?:dvd|bd|video))$", re.IGNORECASE)


def _partition_unit_root(rel: str) -> str:
    """Collapse disc/bonus/optical-disc subdirectories to their owning album directory; keep loose root files isolated."""
    segs = parts(rel)
    if len(segs) == 1:
        return segs[0]
    parent_segs = list(segs[:-1])
    for idx, seg in enumerate(parent_segs):
        if DISC_IMAGE_ROOT_RE.fullmatch(seg):
            parent_segs = parent_segs[:idx] if idx > 0 else parent_segs[:1]
            break
    while len(parent_segs) > 1 and (
        DISC_SUBDIR_RE.fullmatch(parent_segs[-1]) or BONUS_SUBDIR_RE.fullmatch(parent_segs[-1])
    ):
        parent_segs.pop()
    return "/".join(parent_segs)


DEFAULT_PER_ALBUM_MEMORY_MIB = 256
DEFAULT_MAX_ALBUM_WORKERS = 4


def _usable_memory_bytes() -> int | None:
    proc_meminfo = Path("/proc/meminfo")
    if proc_meminfo.is_file():
        try:
            text = proc_meminfo.read_text(encoding="ascii", errors="ignore")
            avail = re.search(r"^MemAvailable:\s+(\d+)\s+kB$", text, re.M)
            if avail:
                return int(avail.group(1)) * 1024
            total = re.search(r"^MemTotal:\s+(\d+)\s+kB$", text, re.M)
            if total:
                return (int(total.group(1)) * 1024) // 2
        except OSError:
            pass
    try:
        pages = os.sysconf("SC_PHYS_PAGES")
        page_size = os.sysconf("SC_PAGE_SIZE")
        if pages > 0 and page_size > 0:
            return (pages * page_size) // 2
    except (AttributeError, OSError, ValueError):
        pass
    return None


def compute_recommended_concurrency(
    parallel_safe_count: int,
    *,
    max_workers: int | None = None,
    cpu_count: int | None = None,
    usable_memory_bytes: int | None = None,
) -> tuple[int, dict]:
    if max_workers is not None and (isinstance(max_workers, bool) or not isinstance(max_workers, int) or max_workers < 1):
        raise GuardError("INVALID_MAX_WORKERS", "", "Expected --max-workers to be a positive integer.")
    effective_max = max_workers if max_workers is not None else DEFAULT_MAX_ALBUM_WORKERS
    cpus = max(1, int(cpu_count if cpu_count is not None else (os.cpu_count() or 1)))
    mem_bytes = usable_memory_bytes if usable_memory_bytes is not None else _usable_memory_bytes()
    usable_mib = int(max(0, mem_bytes) // (1024 * 1024)) if mem_bytes is not None else None
    by_cpu = max(1, cpus // 2)
    by_mem = max(1, usable_mib // DEFAULT_PER_ALBUM_MEMORY_MIB) if usable_mib is not None else effective_max
    recommended = 0 if parallel_safe_count <= 0 else max(1, min(parallel_safe_count, effective_max, by_cpu, by_mem))
    return recommended, {
        "per_worker_memory_mib": DEFAULT_PER_ALBUM_MEMORY_MIB,
        "cpu_count": cpus,
        "usable_memory_mib": usable_mib,
        "max_workers": effective_max,
    }


def _known_album_map(hist: dict) -> dict[str, str]:
    mapping: dict[str, str] = {}
    for album in hist.get("albums", []):
        latest = album.get("latest")
        if not latest:
            continue
        for entry in latest["event"].get("expected_files", []):
            mapping[collision_key(entry["path"])] = album["album_id"]
    return mapping


def _uf_find(parent_map: dict[str, str], key: str) -> str:
    while parent_map[key] != key:
        parent_map[key] = parent_map[parent_map[key]]
        key = parent_map[key]
    return key


def _uf_union(parent_map: dict[str, str], a: str, b: str) -> None:
    ra, rb = _uf_find(parent_map, a), _uf_find(parent_map, b)
    if ra != rb:
        winner, loser = (ra, rb) if collision_key(ra) <= collision_key(rb) else (rb, ra)
        parent_map[loser] = winner


def _is_stale_multifile_wav_cue(cue_res: dict, regular_files_by_key: dict[str, str]) -> bool:
    """True when a multi-file EAC .cue only misses pre-compression .wav files whose exact sibling .flac tracks exist."""
    issues = cue_res.get("issues") or []
    files = cue_res.get("files") or []
    tracks = cue_res.get("tracks") or []
    if len(files) < 2 or len(files) != len(tracks) or len(issues) != len(files):
        return False
    if any(i.get("code") != "CUE_MISSING_SOURCE" for i in issues):
        return False
    return all(
        isinstance(fref.get("resolved"), str)
        and fref["resolved"].lower().endswith(".wav")
        and collision_key(f"{fref['resolved'][:-4]}.flac") in regular_files_by_key
        for fref in files
    )


def _merge_cue_unit(
    root: Path,
    rec: dict,
    unit_by_file: dict[str, str],
    parent_map: dict[str, str],
    cue_state: dict,
    state_dirs: list[str] | None,
) -> None:
    u_cue = unit_by_file[rec["path"]]
    cue_blockers: dict[str, list[dict]] = cue_state["blockers"]
    stale_cues: dict[str, list[str]] = cue_state["stale"]
    regular_by_key: dict[str, str] = cue_state["regular_by_key"]
    try:
        cue_res = check_cue(root, rec["path"], state_dirs)
        if not cue_res["ok"]:
            if _is_stale_multifile_wav_cue(cue_res, regular_by_key):
                stale_cues.setdefault(u_cue, []).append(rec["path"])
                for fref in cue_res["files"]:
                    sibling = regular_by_key[collision_key(f"{fref['resolved'][:-4]}.flac")]
                    _uf_union(parent_map, u_cue, unit_by_file[sibling])
                return
            cue_blockers.setdefault(u_cue, []).extend(cue_res["issues"])
        for fref in cue_res["files"]:
            target_rel = fref.get("resolved")
            if target_rel and target_rel in unit_by_file:
                _uf_union(parent_map, u_cue, unit_by_file[target_rel])
    except (OSError, ValueError) as error:
        cue_blockers.setdefault(u_cue, []).append(_format_issue(error, "CUE_PREFLIGHT_ERROR", rec["path"]))


def _nearest_primary_ancestor(unit: str, parent_map: dict[str, str], primary_roots: set[str]) -> str | None:
    segs = parts(unit)
    for depth in range(len(segs) - 1, 0, -1):
        ancestor = "/".join(segs[:depth])
        if ancestor in parent_map:
            anc_root = _uf_find(parent_map, ancestor)
            if anc_root in primary_roots:
                return anc_root
    return None


def _fold_non_audio_descendants(
    entries: list[dict],
    unit_by_file: dict[str, str],
    parent_map: dict[str, str],
) -> None:
    """Fold non-audio/non-CUE/non-archive descendant folders (e.g. Scans/, Spectrograms/, BDMV/**) into their owning album."""
    primary_hints = frozenset({"audio_candidate", "cue", "archive"})
    primary_roots = {
        _uf_find(parent_map, unit_by_file[rec["path"]])
        for rec in entries
        if rec.get("kind") == "file" and rec.get("hint") in primary_hints
    }
    for unit in sorted(parent_map):
        root_unit = _uf_find(parent_map, unit)
        if root_unit in primary_roots:
            continue
        owner = _nearest_primary_ancestor(unit, parent_map, primary_roots)
        if owner is not None:
            parent_map[root_unit] = owner


def _group_partition_entries(
    root: Path,
    entries: list[dict],
    state_dirs: list[str] | None,
) -> tuple[dict[str, list[dict]], dict, dict[str, str]]:
    unit_by_file = {rec["path"]: _partition_unit_root(rec["path"]) for rec in entries}
    parent_map = {u: u for u in set(unit_by_file.values())}
    cue_state: dict = {
        "blockers": {},
        "stale": {},
        "regular_by_key": {collision_key(rec["path"]): rec["path"] for rec in entries if rec.get("kind") == "file"},
    }
    for rec in entries:
        if rec.get("kind") == "file" and rec.get("hint") == "cue":
            _merge_cue_unit(root, rec, unit_by_file, parent_map, cue_state, state_dirs)
    _fold_non_audio_descendants(entries, unit_by_file, parent_map)
    grouped: dict[str, list[dict]] = {}
    for rec in entries:
        grouped.setdefault(_uf_find(parent_map, unit_by_file[rec["path"]]), []).append(rec)
    return grouped, cue_state, parent_map


def _allocate_album_id(unit_root: str, matched_ids: list[str], used_ids: set[str]) -> str:
    base_id = matched_ids[0] if len(matched_ids) == 1 else f"alb-{hashlib.sha256(collision_key(unit_root).encode('utf-8')).hexdigest()[:12]}"
    album_id = base_id
    suffix = 1
    while album_id in used_ids:
        album_id = f"{base_id}-{suffix}"
        suffix += 1
    used_ids.add(album_id)
    return album_id


def _collect_partition_file_stats(unit_files: list[dict]) -> tuple[list[dict], dict[str, int]]:
    blockers: list[dict] = []
    counts = {"audio_candidate": 0, "cue": 0, "archive": 0, "image": 0, "video_or_disc_image": 0, "other": 0}
    for rec in unit_files:
        kind = rec.get("kind")
        if kind == "symlink":
            blockers.append({"code": "SYMLINK", "path": rec["path"]})
        elif kind == "special":
            blockers.append({"code": "SPECIAL_FILE", "path": rec["path"]})
        elif rec.get("links", 1) > 1:
            blockers.append({"code": "HARDLINK", "path": rec["path"], "links": rec["links"]})
        if kind == "file":
            counts[rec.get("hint", "other")] = counts.get(rec.get("hint", "other"), 0) + 1
    return blockers, counts


def _collect_unit_cue_items(mapping: dict[str, list], parent_map: dict[str, str], unit_root: str) -> list:
    collected: list = []
    for member_unit, items in mapping.items():
        if _uf_find(parent_map, member_unit) == unit_root:
            collected.extend(items)
    return collected


def _build_partition_unit(
    unit_root: str,
    raw_files: list[dict],
    known_album_by_path: dict[str, str],
    cue_state: dict,
    parent_map: dict[str, str],
    used_ids: set[str],
    run_segment: str,
) -> dict:
    unit_files = sorted(raw_files, key=lambda r: r["path"])
    matched_ids = sorted({known_album_by_path[collision_key(f["path"])] for f in unit_files if collision_key(f["path"]) in known_album_by_path})
    blockers: list[dict] = []
    if len(matched_ids) > 1:
        blockers.append({"code": "MULTIPLE_HISTORY_ALBUM_IDS", "path": unit_root, "album_ids": matched_ids})
    album_id = _allocate_album_id(unit_root, matched_ids, used_ids)
    blockers.extend(_collect_unit_cue_items(cue_state["blockers"], parent_map, unit_root))
    stale_cues = _collect_unit_cue_items(cue_state["stale"], parent_map, unit_root)
    file_blockers, counts = _collect_partition_file_stats(unit_files)
    blockers.extend(file_blockers)
    return {
        "album_id": album_id,
        "unit_root": unit_root,
        "is_single_file": len(parts(unit_root)) == 1 and len(unit_files) == 1 and unit_files[0]["path"] == unit_root,
        "history_matched": len(matched_ids) == 1,
        "parallel_safe": not blockers,
        "blockers": blockers,
        "stale_sidecar_cues": sorted(stale_cues),
        "counts": counts,
        "files": [f["path"] for f in unit_files],
        "isolated_paths": {
            "staging_dir": f"{DEFAULT_STATE_DIR}/runs/{run_segment}/albums/{album_id}/staging",
            "events_dir": f"{DEFAULT_STATE_DIR}/runs/{run_segment}/albums/{album_id}/events",
            "evidence_dir": f"{DEFAULT_STATE_DIR}/runs/{run_segment}/albums/{album_id}/evidence",
            "preserved_dir": f"{DEFAULT_STATE_DIR}/runs/{run_segment}/preserved/{album_id}",
        },
    }


def partition(
    root: Path,
    *,
    run_id: str | None = None,
    state_dirs: list[str] | None = None,
    max_workers: int | None = None,
) -> dict:
    """Deterministically partition a multi-album library into disjoint album-level work units for parallel subagents.

    Strictly album-level: never splits tracks of one album across subagents; keeps CUE sheets and referenced targets together.
    """
    scan = inventory(root, with_hash=False, state_dirs=state_dirs)
    known_album_by_path = _known_album_map(history(root, state_dirs))
    entries = [r for r in scan["files"] if not r.get("protected_state") and r.get("kind") != "directory"]
    grouped, cue_state, parent_map = _group_partition_entries(root, entries, state_dirs)
    run_segment = run_id or "<run_id>"
    used_ids: set[str] = set()
    units = [
        _build_partition_unit(unit_root, grouped[unit_root], known_album_by_path, cue_state, parent_map, used_ids, run_segment)
        for unit_root in sorted(grouped, key=lambda u: (collision_key(u), u))
    ]
    parallel_safe_count = sum(1 for u in units if u["parallel_safe"])
    recommended_concurrency, resource_budget = compute_recommended_concurrency(
        parallel_safe_count, max_workers=max_workers
    )
    return {
        "schema_version": 1,
        "ok": scan["ok"],
        "scope": "album_partition_only",
        "granularity": "album",
        "root": str(root),
        "unit_count": len(units),
        "parallel_safe_count": parallel_safe_count,
        "recommended_concurrency": recommended_concurrency,
        "resource_budget": resource_budget,
        "shared_throttle_state": f"{DEFAULT_STATE_DIR}/runs/{run_segment}/throttle-state.json",
        "units": units,
        "issues": scan["issues"],
    }


_FLAG_ROOT = "--root <abs-dir>"
_FLAG_INPUT = "--input <file.json|->"
_FLAG_STATE_DIR = "[--state-dir <rel>]"
_FLAG_COMPACT = "[--compact]"
_FLAG_OUTPUT = "[--output <file>]"
_HEX64 = "<64-hex>"
_KIND_SPEC = "album|singleton"
_HELP_ROOT = "Explicit authorized absolute root directory."


GUARD_SCHEMAS: dict[str, dict] = {
    "inventory": {"flags": [_FLAG_ROOT, "[--hash]", "[--jobs N]", "[--subdir <rel>]", "[--skip-video-hash]", "[--include-state]", _FLAG_STATE_DIR, _FLAG_COMPACT, _FLAG_OUTPUT]},
    "partition": {
        "flags": [_FLAG_ROOT, "[--run-id <id>]", "[--max-workers N]", _FLAG_STATE_DIR, _FLAG_COMPACT, _FLAG_OUTPUT],
        "notes": "Groups a multi-album library into disjoint album-level work units (1 complete album per subagent; never splits a single album).",
    },
    "inspect-album": {
        "flags": [_FLAG_ROOT, "--dir <rel> | --files-json <file|->", _FLAG_STATE_DIR, _FLAG_COMPACT, _FLAG_OUTPUT],
        "notes": "Single-process preflight for one complete album (audio, CUE, archives, cover scans) with SHA-256-memoized cover Pillow decoding.",
    },
    "check-paths": {
        "flags": [_FLAG_ROOT, "--plan <file.json|->", _FLAG_STATE_DIR, _FLAG_COMPACT, _FLAG_OUTPUT],
        "input_schema": {
            "schema_version": 1,
            "entries": [{"source": "rel/source", "source_sha256": _HEX64, "target": "rel/target", "operation": "create|keep"}],
        },
        "notes": "Use operation='create' for rendered canonical targets (including 0101/0201 multi-disc prefixes); 'keep' requires target == source.",
    },
    "render-paths": {
        "flags": [_FLAG_ROOT, _FLAG_INPUT, _FLAG_STATE_DIR, _FLAG_COMPACT, _FLAG_OUTPUT],
        "input_schema": {"tracks": [{"source": "rel/source", "source_sha256": _HEX64, "kind": _KIND_SPEC, "tags": {"TITLE": ["..."]}, "extension": FLAC_EXT, "operation": "create|keep", "omissions": {}}]},
        "notes": "Emits canonical album/singleton targets (0101/0201 when DISCTOTAL > 1) and rejects VIDEO_TS/BDMV discs counted in DISCTOTAL.",
    },
    "check-tags": {
        "flags": [_FLAG_INPUT, _FLAG_COMPACT, _FLAG_OUTPUT],
        "input_schema": {"kind": _KIND_SPEC, "tags": {"TITLE": ["..."]}, "omissions": {"COUNTRY": "reason", "GENRE": "reason"}},
        "batch_input_schema": {"items": [{"id": "optional", "kind": _KIND_SPEC, "tags": {"TITLE": ["..."]}, "omissions": {}}]},
    },
    "check-sidecars": {
        "flags": [_FLAG_ROOT, _FLAG_INPUT, _FLAG_STATE_DIR, _FLAG_COMPACT, _FLAG_OUTPUT],
        "input_schema": {
            "schema_version": 1,
            "album_id": "id",
            "online_metadata_verified": True,
            "online_cover_verified": True,
            "cover_source": "online|embedded|local_scan_front|local_scan_crop|missing",
            "entries": [{"path": "rel/sidecar", "sha256": _HEX64, "action": "clean|preserve"}],
        },
    },
    "check-cue": {"flags": [_FLAG_ROOT, "--cue <rel/sheet.cue> [--cue ...]", _FLAG_STATE_DIR, _FLAG_COMPACT, _FLAG_OUTPUT]},
    "check-archive": {"flags": [_FLAG_ROOT, "--archive <rel/archive.zip|tar> [--archive ...]", _FLAG_COMPACT, _FLAG_OUTPUT]},
    "check-readback": {
        "flags": [_FLAG_ROOT, _FLAG_INPUT, "[--quiet-ok]", _FLAG_STATE_DIR, _FLAG_COMPACT, _FLAG_OUTPUT],
        "input_schema": {"audio": "rel/track.flac", "kind": _KIND_SPEC, "expected_tags": {"TITLE": ["..."]}, "omissions": {}, "require_cover": True, "expected_cover_sha256": _HEX64},
        "batch_input_schema": {"items": [{"audio": "rel/track.flac", "kind": _KIND_SPEC, "expected_tags": {"TITLE": ["..."]}}]},
    },
    "history": {"flags": [_FLAG_ROOT, _FLAG_STATE_DIR, _FLAG_COMPACT, _FLAG_OUTPUT]},
    "staging-audit": {"flags": [_FLAG_ROOT, _FLAG_STATE_DIR, _FLAG_COMPACT, _FLAG_OUTPUT]},
    "cover-info": {"flags": [_FLAG_ROOT, "--image <rel/image> [--image ...]", "[--crop L,T,R,B]", _FLAG_COMPACT, _FLAG_OUTPUT]},
    "audio-info": {"flags": [_FLAG_ROOT, "--audio <rel/audio> [--audio ...]", _FLAG_COMPACT, _FLAG_OUTPUT]},
    "schema": {"flags": ["[command]"]},
}


def guard_schema(target: str | None = None) -> dict:
    if target is not None:
        if target not in GUARD_SCHEMAS:
            raise GuardError("UNKNOWN_SCHEMA_TARGET", "", f"Unknown subcommand for schema: {target}")
        return {"ok": True, "command": target, "schema": GUARD_SCHEMAS[target]}
    policies = _rules().load_policies()
    return {
        "ok": True,
        "schema_version": 1,
        "commands": GUARD_SCHEMAS,
        "policies": {
            "whitelist": policies["whitelist"],
            "input_tag_aliases": policies["input_tag_aliases"],
            "vocabulary": policies["vocabulary"],
            "staging_policy": policies["staging_policy"],
            "sidecar_policy": policies["sidecar_policy"],
        },
    }


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    scan = commands.add_parser("inventory", help="List files and tool availability without modifying files.")
    scan.add_argument("--root", required=True, help=_HELP_ROOT)
    scan.add_argument("--hash", action="store_true", help="Include SHA-256 for regular files.")
    scan.add_argument("--jobs", type=int, default=4, help="Bounded worker threads for --hash (default: 4).")
    scan.add_argument("--subdir", default=None, help="Optional root-relative directory to scope the scan.")
    scan.add_argument("--skip-video-hash", action="store_true", help="Skip SHA-256 hashing for video_or_disc_image files.")
    scan.add_argument("--include-state", action="store_true", help="Diagnostic only: include protected state artifacts without classifying them as music.")
    part = commands.add_parser("partition", help="Partition a multi-album library into disjoint album-level work units for parallel subagents.")
    part.add_argument("--root", required=True, help=_HELP_ROOT)
    part.add_argument("--run-id", default=None, help="Optional run_id for pre-computing isolated per-album state paths.")
    part.add_argument("--max-workers", type=int, default=None, help="Optional positive integer upper bound for recommended_concurrency (default: 4).")
    album_cmd = commands.add_parser("inspect-album", help="Single-process preflight for one complete album (audio, CUE, archives, images) with cover decode caching.")
    album_cmd.add_argument("--root", required=True)
    album_group = album_cmd.add_mutually_exclusive_group(required=True)
    album_group.add_argument("--dir", dest="album_dir", help="Root-relative album directory.")
    album_group.add_argument("--files-json", help="JSON array of root-relative file paths (or - for stdin).")
    check = commands.add_parser("check-paths", help="Check a JSON path plan; never execute it.")
    check.add_argument("--root", required=True, help=_HELP_ROOT)
    check.add_argument("--plan", required=True, help="UTF-8 JSON plan path, or - for stdin.")
    resume = commands.add_parser("history", help="Enumerate prior runs and verify latest album snapshots against current files.")
    resume.add_argument("--root", required=True)
    staging = commands.add_parser("staging-audit", help="Audit orphaned staging/quarantine files, temp/PCM residue, empty staging dirs, and bypass .staging dirs.")
    staging.add_argument("--root", required=True)
    sidecars = commands.add_parser("check-sidecars", help="Check a non-music sidecar cleanup/preservation plan against delivery.md policy.")
    sidecars.add_argument("--root", required=True)
    sidecars.add_argument("--input", required=True, help="UTF-8 JSON sidecar plan path, or - for stdin.")
    render = commands.add_parser("render-paths", help="Render canonical final tags into a JSON plan; follow with check-paths.")
    render.add_argument("--root", required=True)
    render.add_argument("--input", required=True, help="UTF-8 JSON render request path, or - for stdin.")
    tags = commands.add_parser("check-tags", help="Check canonical field names, required fields and nonempty ordered values (single or batch).")
    tags.add_argument("--input", required=True, help="UTF-8 JSON tag check path, or - for stdin.")
    cover = commands.add_parser("cover-info", help="Decode one or more images via Pillow and check cover dimensions, optional crop box, and ratio.")
    cover.add_argument("--root", required=True)
    cover.add_argument("--image", required=True, action="append", help="Root-relative image file (repeatable for batch inspection).")
    cover.add_argument("--crop", default=None, help="Optional EXIF-oriented crop box LEFT,TOP,RIGHT,BOTTOM (read-only preflight).")
    audio = commands.add_parser("audio-info", help="Inspect one or more audio files (header, codec, native tags, embedded CUE, pictures with shared cover cache).")
    audio.add_argument("--root", required=True)
    audio.add_argument("--audio", required=True, action="append", help="Root-relative audio file (repeatable for batch inspection).")
    cue = commands.add_parser("check-cue", help="Validate one or more CUE sheets (encoding, FILE targets, TRACK/INDEX monotonicity).")
    cue.add_argument("--root", required=True)
    cue.add_argument("--cue", required=True, action="append", help="Root-relative CUE file (repeatable for batch inspection).")
    archive = commands.add_parser("check-archive", help="Read-only safety inspection of one or more ZIP/TAR archives.")
    archive.add_argument("--root", required=True)
    archive.add_argument("--archive", required=True, action="append", help="Root-relative archive file (repeatable for batch inspection).")
    readback = commands.add_parser("check-readback", help="Verify written audio tags and embedded cover directly from disk (single or batch).")
    readback.add_argument("--root", required=True)
    readback.add_argument("--input", required=True, help="UTF-8 JSON readback spec path, or - for stdin.")
    readback.add_argument("--quiet-ok", action="store_true", help="Omit verbose actual_tags for tracks that pass readback.")
    schema_cmd = commands.add_parser("schema", help="Print machine-readable CLI schemas and active policy tables.")
    schema_cmd.add_argument("target", nargs="?", default=None, help="Optional subcommand name.")
    for command in (scan, part, album_cmd, check, resume, staging, sidecars, render, cue, readback):
        command.add_argument("--state-dir", action="append", default=[], help="Additional protected root-relative state directory; repeat for previous locations.")
    for command in (scan, part, album_cmd, check, resume, staging, sidecars, render, tags, cover, audio, cue, archive, readback, schema_cmd):
        command.add_argument("--compact", action="store_true", help="Emit compact single-line JSON (and omit redundant embedded CUE text in audio inspections).")
        command.add_argument("--output", type=Path, default=None, help="Atomically write full JSON to file and print only a compact summary to stdout.")
    return parser


def _read_json_source(target: str | Path):
    raw = sys.stdin.read() if str(target) == "-" else Path(target).read_text(encoding="utf-8")
    return json.loads(raw, object_pairs_hook=unique_object)


def _check_tags_request(target: str | Path) -> dict:
    request = _read_json_source(target)
    rules_mod = _rules()
    if isinstance(request, dict) and set(request) == {"items"} and isinstance(request["items"], list) and request["items"]:
        whitelist = rules_mod.read_whitelist()
        results = []
        for idx, item in enumerate(request["items"]):
            if not isinstance(item, dict) or not {"kind", "tags"} <= set(item) or set(item) - {"id", "kind", "tags", "omissions"}:
                raise GuardError("INVALID_TAG_INPUT", str(idx), "Batch item must contain kind and tags (optional id, omissions).")
            checked = rules_mod.check_tags(item["tags"], item["kind"], whitelist, omissions=item.get("omissions"))
            if "id" in item:
                checked = {"id": item["id"], **checked}
            results.append(checked)
        return {"schema_version": 1, "ok": all(r["ok"] for r in results), "checked": len(results), "items": results}
    if not isinstance(request, dict) or set(request) not in ({"kind", "tags"}, {"kind", "tags", "omissions"}):
        raise GuardError("INVALID_TAG_INPUT", "", "Expected kind and tags, with optional omissions.")
    return rules_mod.check_tags(request["tags"], request["kind"], omissions=request.get("omissions"))


def _batch_audio_info(root: Path, audio_list: list[str], *, compact: bool = False) -> dict:
    rules_mod = _rules()
    if len(audio_list) == 1:
        return rules_mod.inspect_audio(source_path(root, audio_list[0]), include_cue_text=not compact)
    cover_cache: dict[str, dict] = {}
    items = []
    for rel in audio_list:
        try:
            items.append({"audio": rel, **rules_mod.inspect_audio(source_path(root, rel), cover_cache=cover_cache, include_cue_text=not compact)})
        except (OSError, ValueError) as error:
            items.append({"audio": rel, "ok": False, "issues": [_format_issue(error, "AUDIO_INFO_ERROR", rel)]})
    return {
        "schema_version": 1,
        "ok": all(i["ok"] for i in items),
        "scope": "header_and_metadata_batch_only",
        "checked": len(items),
        "cover_decode_cache_entries": len(cover_cache),
        "items": items,
    }


def _batch_cover_info(root: Path, images: list[str], crop_raw: str | None) -> dict:
    rules_mod = _rules()
    crop = _parse_crop_arg(crop_raw)
    if len(images) == 1:
        return rules_mod.inspect_cover(source_path(root, images[0]), crop=crop)
    items = []
    for rel in images:
        try:
            items.append({"image": rel, **rules_mod.inspect_cover(source_path(root, rel), crop=crop)})
        except (OSError, ValueError) as error:
            items.append({"image": rel, "ok": False, "issues": [_format_issue(error, "COVER_INFO_ERROR", rel)]})
    return {"schema_version": 1, "ok": all(i["ok"] for i in items), "checked": len(items), "items": items}


def _batch_check_cue(root: Path, cues: list[str], state_dirs: list[str] | None) -> dict:
    if len(cues) == 1:
        return check_cue(root, cues[0], state_dirs)
    items = []
    for rel in cues:
        try:
            items.append(check_cue(root, rel, state_dirs))
        except (OSError, ValueError) as error:
            items.append({"cue": rel, "ok": False, "issues": [_format_issue(error, "CUE_ERROR", rel)]})
    return {"schema_version": 1, "ok": all(i["ok"] for i in items), "checked": len(items), "items": items}


def _batch_check_archive(root: Path, archives: list[str]) -> dict:
    if len(archives) == 1:
        return check_archive(root, archives[0])
    items = []
    for rel in archives:
        try:
            items.append(check_archive(root, rel))
        except (OSError, ValueError) as error:
            items.append({"archive": rel, "ok": False, "issues": [_format_issue(error, "ARCHIVE_ERROR", rel)]})
    return {"schema_version": 1, "ok": all(i["ok"] for i in items), "checked": len(items), "items": items}


def _inspect_album_request(root: Path, args: argparse.Namespace) -> dict:
    if args.files_json is not None:
        raw_files = _read_json_source(args.files_json)
        if not isinstance(raw_files, list) or not all(isinstance(v, str) for v in raw_files):
            raise GuardError("INVALID_ALBUM_INPUT", "", "--files-json must contain a JSON array of relative path strings.")
        return inspect_album(root, files=raw_files, state_dirs=args.state_dir, compact=args.compact)
    return inspect_album(root, album_dir=args.album_dir, state_dirs=args.state_dir, compact=args.compact)


def _atomic_write_json(target: Path, payload: dict, *, compact: bool) -> int:
    target.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":") if compact else None, indent=None if compact else 2) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".tmp", dir=str(target.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
            handle.flush()
        os.replace(tmp_name, target)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return len(text.encode("utf-8"))


def _dispatch_command(args: argparse.Namespace) -> dict:
    root = root_path(args.root) if hasattr(args, "root") else None
    handlers = {
        "inventory": lambda: inventory(
            root, args.hash, args.state_dir, args.include_state,
            subdir=args.subdir, skip_video_hash=args.skip_video_hash, jobs=args.jobs,
        ),
        "partition": lambda: partition(root, run_id=args.run_id, state_dirs=args.state_dir, max_workers=args.max_workers),
        "inspect-album": lambda: _inspect_album_request(root, args),
        "check-paths": lambda: check_paths(root, _read_json_source(args.plan), args.state_dir),
        "history": lambda: history(root, args.state_dir),
        "staging-audit": lambda: staging_audit(root, args.state_dir),
        "check-sidecars": lambda: check_sidecars(root, _read_json_source(args.input), args.state_dir),
        "render-paths": lambda: render_paths(root, _read_json_source(args.input), args.state_dir),
        "cover-info": lambda: _batch_cover_info(root, args.image, args.crop),
        "audio-info": lambda: _batch_audio_info(root, args.audio, compact=args.compact),
        "check-tags": lambda: _check_tags_request(args.input),
        "check-cue": lambda: _batch_check_cue(root, args.cue, args.state_dir),
        "check-archive": lambda: _batch_check_archive(root, args.archive),
        "check-readback": lambda: check_readback_batch(root, _read_json_source(args.input), args.state_dir, quiet_ok=args.quiet_ok),
        "schema": lambda: guard_schema(args.target),
    }
    return handlers[args.command]()


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    try:
        result = _dispatch_command(args)
        code = 0 if result.get("ok", True) else 1
    except (OSError, ValueError) as error:
        issue = error.issue if isinstance(error, _rule_error_types()) else {"code": "INPUT_ERROR", "path": "", "detail": str(error)}
        result, code = {"ok": False, "issues": [issue]}, 2
    if args.output is not None:
        written_bytes = _atomic_write_json(args.output, result, compact=args.compact)
        summary = {
            "ok": result.get("ok", True),
            "command": args.command,
            "output": str(args.output),
            "bytes": written_bytes,
            "issue_count": len(result.get("issues", [])) if isinstance(result.get("issues"), list) else 0,
        }
        print(json.dumps(summary, ensure_ascii=False, separators=(",", ":") if args.compact else None))
    elif args.compact:
        print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
    else:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    return code


if __name__ == "__main__":
    sys.exit(main())
