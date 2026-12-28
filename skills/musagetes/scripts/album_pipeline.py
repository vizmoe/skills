#!/usr/bin/env python3
"""Deterministic batch audio prep, serial online prefetch, and one-shot album staging for Musagetes.

Safety boundary: never modifies, moves, or deletes original library files; writes strictly inside
the authorized state directory (.musagetes/runs/<run_id>/ or explicit --state-dir).
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import contextlib
from dataclasses import dataclass, field
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any, Callable
import urllib.error
import urllib.parse
import urllib.request

sys.dont_write_bytecode = True

import library_guard as guard
import music_rules as rules

SCRIPTS_DIR = Path(__file__).resolve().parent
DEFAULT_USER_AGENT = "Musagetes/0.12.0 (https://github.com/vizmoe/skills; local-music-organizer)"
MAX_FLAC_PICTURE_BLOCK_BYTES = 16_777_215
FLAC_PICTURE_HEADER_FIXED_BYTES = 32
MORA_ISRC_UUID = "93A74BEA-CE97-5571-A56A-C5084DBA9873"
MORA_PRODUCT_UUID = "8E90F26B-372A-5C8C-BB05-1EC0F36EE60C"
OPAQUE_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")
CUE_INDEX01_RE = re.compile(r"^\s*INDEX\s+01\s+(\d+):(\d{2}):(\d{2})\s*$", re.IGNORECASE)
CUE_TRACK_RE = re.compile(r"^\s*TRACK\s+(\d+)\s+AUDIO", re.IGNORECASE)
CUE_CATALOG_RE = re.compile(r"^\s*CATALOG\s+(\d{12,14})\s*$", re.IGNORECASE)
CUE_ISRC_RE = re.compile(r"^\s*ISRC\s+([A-Za-z0-9-]{12,15})\s*$", re.IGNORECASE)
MORA_BARCODE_RE = re.compile(r"^(\d{12,14})(?:[_-]|$)")
SEARCH_BRACKET_NOISE_RE = re.compile(r"\s*(?:\[(?:[^\]\n]*(?:flac|web|hi-?res|mora|\d{2,3}\s*[/_\-]\s*\d{2,3}|24bit|16bit)[^\]\n]*)\]|\((?:[^)\n]*(?:ep|single|mora|hi-?res|web|flac)[^)\n]*)\))\s*", re.IGNORECASE)
SEARCH_SUFFIX_NOISE_RE = re.compile(r"\s+-\s+(?:EP|Single)\s*$", re.IGNORECASE)
SEARCH_FANRIP_PREFIX_RE = re.compile(r"^(?:\[\d{4}(?:[.\-_]?\d{2}){0,2}\]\s*|[^-\n]+\s+(?:OP|ED|OST|Theme)\s+Single\s*-\s*)", re.IGNORECASE)
ZERO_MD5 = "0" * 32

_FLAG_ROOT = "--root <abs-dir>"
_FLAG_RUN_ID = "--run-id <id>"
_FLAG_PARTITION = "--partition <file.json|->"
_FLAG_ALBUM_ID = "[--album-id <id> ...]"
_FLAG_STATE_DIR = "[--state-dir <rel>]"
_FLAG_COMPACT = "[--compact]"
_FLAG_OUTPUT = "[--output <file>]"
_MB_RELEASE_SEARCH_URL = "https://musicbrainz.org/ws/2/release/?"
_HEX64 = "<64-hex>"

_MODULE_CACHE: dict[str, Any] = {}


PIPELINE_SCHEMAS: dict[str, dict] = {
    "prepare-audio": {
        "flags": [_FLAG_ROOT, _FLAG_RUN_ID, _FLAG_PARTITION, _FLAG_ALBUM_ID, "[--jobs N]", _FLAG_STATE_DIR, _FLAG_COMPACT, _FLAG_OUTPUT],
        "notes": "Pre-transcodes independent FLAC/lossless tracks and splits valid CUE disc images into per-album staging/ using a bounded worker pool, streaming one source PCM SHA-256 per track (zero .pcm temp files).",
    },
    "prefetch-online": {
        "flags": [_FLAG_ROOT, _FLAG_RUN_ID, _FLAG_PARTITION, _FLAG_ALBUM_ID, "[--user-agent <ua>]", "[--max-mb-queries N]", "[--mb-batch-size N]", "[--countries jp,us]", "[--skip-host <host> ...]", "[--no-fetch-covers]", _FLAG_STATE_DIR, _FLAG_COMPACT, _FLAG_OUTPUT],
        "notes": "Single-process throttled Apple/iTunes + batched MusicBrainz Lucene OR prefetch (default max-mb-queries=1, mb-batch-size=6) with Mora/CUE hint extraction, noisy title cleaning, run-wide 401/403 short-circuit, non-blocking defer, and optional high-res cover pre-download.",
    },
    "draft-plan": {
        "flags": [_FLAG_ROOT, _FLAG_RUN_ID, _FLAG_PARTITION, _FLAG_ALBUM_ID, _FLAG_STATE_DIR, _FLAG_COMPACT, _FLAG_OUTPUT],
        "notes": "Deterministically generates per-album evidence/draft_plan.json (whitelist-filtered tags, alias mapping, Mora/CUE ISRC extraction, pre-hashed sidecars) and compact evidence/worker_brief.json (pre-run check_tags issues, cover matrix, Apple/MB digest, exact stage-album command).",
    },
    "stage-album": {
        "flags": [_FLAG_ROOT, _FLAG_RUN_ID, "--album-id <id>", "--plan <file.json|->", _FLAG_STATE_DIR, _FLAG_COMPACT, _FLAG_OUTPUT],
        "input_schema": {
            "schema_version": 1,
            "unit_root": "rel/album_dir_or_file",
            "match_status": "FULL|PARTIAL_MATCH|UNCONFIRMED",
            "online_metadata_verified": True,
            "online_cover_verified": True,
            "cover_source": "online|embedded|local_scan_front|local_scan_crop|missing",
            "cover_path": "rel/or/state/path/to/cover.jpg",
            "tracks": [{"source": "rel/src.flac", "staged": ".musagetes/runs/<id>/albums/<aid>/staging/01.flac", "kind": "album|singleton", "tags": {"TITLE": ["..."]}, "omissions": {}, "skip_tag_write": False}],
            "sidecars": [{"path": "rel/sidecar", "sha256": _HEX64, "action": "clean|preserve"}],
            "preserved_in_place_files": [{"path": "rel/booklet.pdf", "sha256": _HEX64}],
            "blockers": [],
        },
        "notes": "One-shot tag/cover write (enforcing FLAC 16 MiB picture limit & STREAMINFO MD5 invariance), check-tags, check-readback, render-paths, check-paths, check-sidecars, monotonic immutable events, and worker_handoff.json.",
    },
    "publish-batch": {
        "flags": [_FLAG_ROOT, _FLAG_RUN_ID, _FLAG_PARTITION, _FLAG_ALBUM_ID, "[--jobs N]", "[--original-policy delete-after-verification|preserve]", "[--confirm-publish]", _FLAG_STATE_DIR, _FLAG_COMPACT, _FLAG_OUTPUT],
        "notes": "Dry-run cross-album preflight by default; with explicit --confirm-publish, executes atomic refuse-to-overwrite publish, post-publish check-readback & multi-core PCM/byte verification, 5-stage cleanup-audit, conditional sidecar cleanup, empty-dir rmdir, COMMITTED/FINALIZED events, merged report-audit --report-md, staging-audit, and history verification.",
    },
    "schema": {"flags": ["[command]"]},
}


@dataclass(frozen=True)
class AlbumRunPaths:
    state_rel: str
    run_dir: Path
    album_dir: Path
    staging_dir: Path
    evidence_dir: Path
    events_dir: Path
    http_dir: Path
    throttle_state: Path


def _load_script_module(filename: str) -> Any:
    cached = _MODULE_CACHE.get(filename)
    if cached is not None:
        return cached
    target = SCRIPTS_DIR / filename
    mod_name = f"_musagetes_{target.stem.replace('-', '_')}"
    spec = importlib.util.spec_from_file_location(mod_name, target)
    if spec is None or spec.loader is None:
        raise guard.GuardError("SCRIPT_LOAD_ERROR", str(target), f"Cannot load bundled script {filename}.")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    _MODULE_CACHE[filename] = module
    return module


def _validate_opaque_id(value: str, label: str) -> str:
    if not isinstance(value, str) or not OPAQUE_ID_RE.fullmatch(value):
        raise guard.GuardError("INVALID_IDENTIFIER", str(value), f"{label} must be an opaque ASCII identifier of 1–64 characters.")
    return value


def _state_root_rel(state_dirs: list[str] | None) -> str:
    if not state_dirs:
        return guard.DEFAULT_STATE_DIR
    return "/".join(guard.parts(state_dirs[0]))


def _ensure_safe_dir(root: Path, rel_segments: tuple[str, ...], *, create: bool = False) -> Path:
    """Walk segments under root, rejecting symlinks/non-directories and optionally creating missing directories."""
    current = root
    for seg in rel_segments:
        current = current / seg
        try:
            info = current.lstat()
        except FileNotFoundError:
            if not create:
                return root.joinpath(*rel_segments)
            try:
                current.mkdir()
                continue
            except FileExistsError:
                info = current.lstat()
        if stat.S_ISLNK(info.st_mode):
            raise guard.GuardError("SYMLINK", "/".join(rel_segments), f"State directory segment is a symlink: {seg}")
        if not stat.S_ISDIR(info.st_mode):
            raise guard.GuardError("NOT_A_DIRECTORY", "/".join(rel_segments), f"Expected directory at segment: {seg}")
    resolved = current.resolve()
    if not resolved.is_relative_to(root):
        raise guard.GuardError("PATH_ESCAPE", "/".join(rel_segments), "Directory escapes authorized root.")
    return current


def _ensure_safe_target(target: Path, *, root: Path | None = None) -> None:
    if root is not None:
        rel_parent = target.parent.relative_to(root)
        _ensure_safe_dir(root, rel_parent.parts, create=True)
    else:
        target.parent.mkdir(parents=True, exist_ok=True)
    with contextlib.suppress(FileNotFoundError):
        if stat.S_ISLNK(target.lstat().st_mode):
            raise guard.GuardError("SYMLINK", str(target), "Refusing to write through symlink target.")


def _album_paths(root: Path, run_id: str, album_id: str, state_dirs: list[str] | None = None) -> AlbumRunPaths:
    _validate_opaque_id(run_id, "run_id")
    _validate_opaque_id(album_id, "album_id")
    state_rel = _state_root_rel(state_dirs)
    state_segs = guard.parts(state_rel)
    run_segs = (*state_segs, "runs", run_id)
    album_segs = (*run_segs, "albums", album_id)
    for segs in (run_segs, album_segs, (*album_segs, "staging"), (*album_segs, "evidence"), (*album_segs, "evidence", "http"), (*album_segs, "events")):
        _ensure_safe_dir(root, segs, create=False)
    run_dir = root.joinpath(*run_segs)
    album_dir = root.joinpath(*album_segs)
    return AlbumRunPaths(
        state_rel=state_rel,
        run_dir=run_dir,
        album_dir=album_dir,
        staging_dir=album_dir / "staging",
        evidence_dir=album_dir / "evidence",
        events_dir=album_dir / "events",
        http_dir=album_dir / "evidence" / "http",
        throttle_state=run_dir / "throttle-state.json",
    )


def _atomic_write_json(target: Path, payload: dict | list, *, compact: bool = False, root: Path | None = None) -> int:
    _ensure_safe_target(target, root=root)
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":") if compact else None, indent=None if compact else 2) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".tmp", dir=str(target.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
            handle.flush()
        os.replace(tmp_name, target)
    except Exception:
        with contextlib.suppress(OSError):
            os.unlink(tmp_name)
        raise
    return len(text.encode("utf-8"))


def _append_jsonl(target: Path, record: dict, *, root: Path | None = None) -> None:
    _ensure_safe_target(target, root=root)
    with target.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(record, ensure_ascii=False) + "\n")


def _read_json_arg(raw_arg: str) -> Any:
    raw = sys.stdin.read() if raw_arg == "-" else Path(raw_arg).read_text(encoding="utf-8")
    return json.loads(raw, object_pairs_hook=guard.unique_object)


def _resolve_existing_path_inside_root(root: Path, rel: str) -> Path:
    """Resolve an existing path inside root (allowing protected state dir, forbidding symlinks/escapes)."""
    current = root
    for segment in guard.parts(rel):
        current = current / segment
        info = current.lstat()
        if stat.S_ISLNK(info.st_mode):
            raise guard.GuardError("SYMLINK", rel, "Path crosses a symlink.")
    resolved = current.resolve()
    if not resolved.is_relative_to(root):
        raise guard.GuardError("PATH_ESCAPE", rel, "Path escapes authorized root.")
    return resolved


def _resolve_staging_target(root: Path, paths: AlbumRunPaths, rel: str) -> Path:
    """Ensure a staged audio path lies strictly inside albums/<album_id>/staging/ without symlinks."""
    segs = guard.parts(rel)
    expected_prefix = guard.parts(paths.staging_dir.relative_to(root).as_posix())
    if len(segs) <= len(expected_prefix) or tuple(guard.collision_key(s) for s in segs[:len(expected_prefix)]) != tuple(guard.collision_key(s) for s in expected_prefix):
        raise guard.GuardError("STAGING_PATH_ESCAPE", rel, "Staged file must live inside the album's own staging directory.")
    return _resolve_existing_path_inside_root(root, rel)


def _select_partition_units(partition_data: dict, album_ids: list[str] | None) -> list[dict]:
    units = partition_data.get("units")
    if not isinstance(units, list):
        raise guard.GuardError("INVALID_PARTITION", "", "Partition JSON must contain a units list.")
    wanted = set(album_ids) if album_ids else None
    selected = [u for u in units if wanted is None or u.get("album_id") in wanted]
    if wanted is not None:
        missing = sorted(wanted - {u.get("album_id") for u in selected})
        if missing:
            raise guard.GuardError("UNKNOWN_ALBUM_ID", ",".join(missing), "Requested album_id not present in partition.")
    return selected


def _read_regular_json_inside_root(root: Path, target: Path) -> Any | None:
    try:
        resolved = _resolve_existing_path_inside_root(root, target.relative_to(root).as_posix())
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(resolved.lstat().st_mode):
        raise guard.GuardError("NOT_A_FILE", str(target), "Expected a regular file.")
    return json.loads(resolved.read_text(encoding="utf-8"))


def _load_or_run_inspect(root: Path, unit: dict, paths: AlbumRunPaths, state_dirs: list[str] | None) -> dict:
    inspect_path = paths.evidence_dir / "inspect.json"
    files_path = paths.evidence_dir / "unit_files.json"
    cached_files = _read_regular_json_inside_root(root, files_path)
    if cached_files == unit["files"]:
        cached_inspect = _read_regular_json_inside_root(root, inspect_path)
        if isinstance(cached_inspect, dict):
            return cached_inspect
    _atomic_write_json(files_path, unit["files"], root=root)
    inspected = guard.inspect_album(root, files=unit["files"], state_dirs=state_dirs)
    _atomic_write_json(inspect_path, inspected, root=root)
    return inspected


# ---------------------------------------------------------------------------
# Subcommand 1: prepare-audio (early multi-core FLAC/lossless/CUE pre-staging)
# ---------------------------------------------------------------------------

def _require_binary(name: str) -> None:
    if shutil.which(name) is None:
        raise RuntimeError(f"Required audio tool '{name}' is not installed on PATH.")


def _pcm_format_for_bits(bits: int) -> str:
    formats = {16: "s16le", 24: "s24le", 32: "s32le"}
    if bits not in formats:
        raise ValueError(f"Unsupported bits_per_sample for raw PCM digest: {bits}")
    return formats[bits]


def _drain_stream(stream: Any, sink: list[bytes]) -> None:
    try:
        sink.append(stream.read())
    finally:
        stream.close()


def _stream_single_pcm_file(target: Path, fmt: str, hasher: Any) -> int:
    cmd = ["ffmpeg", "-nostats", "-v", "error", "-i", str(target), "-map", "0:a:0", "-f", fmt, "-"]
    err_chunks: list[bytes] = []
    copied = 0
    with subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
        if proc.stdout is None or proc.stderr is None:
            raise RuntimeError(f"ffmpeg pipes unavailable for {target.name}")
        err_thread = threading.Thread(target=_drain_stream, args=(proc.stderr, err_chunks), daemon=True)
        err_thread.start()
        try:
            while chunk := proc.stdout.read(1024 * 1024):
                hasher.update(chunk)
                copied += len(chunk)
        except Exception:
            proc.kill()
            raise
        finally:
            proc.stdout.close()
            err_thread.join()
        rc = proc.wait()
    if rc != 0:
        stderr_txt = b"".join(err_chunks).decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"ffmpeg PCM decode failed for {target.name}: {stderr_txt}")
    return copied


def _stream_pcm_sha256(audio_paths: list[Path], bits: int) -> tuple[str, int, str]:
    _require_binary("ffmpeg")
    fmt = _pcm_format_for_bits(bits)
    hasher = hashlib.sha256()
    total_bytes = sum(_stream_single_pcm_file(target, fmt, hasher) for target in audio_paths)
    suffix = " (concatenated ordered tracks)" if len(audio_paths) > 1 else ""
    return hasher.hexdigest(), total_bytes, f"ffmpeg -nostats -v error -i <file> -map 0:a:0 -f {fmt} -{suffix}"


def _flac_stream_signature(path: Path) -> dict[str, Any]:
    from mutagen.flac import FLAC

    audio = FLAC(str(path))
    md5_int = getattr(audio.info, "md5_signature", 0) or 0
    return {
        "sample_rate": int(audio.info.sample_rate),
        "channels": int(audio.info.channels),
        "bits_per_sample": int(audio.info.bits_per_sample),
        "total_samples": int(audio.info.total_samples),
        "md5_signature": f"{md5_int:032x}",
    }


def _verify_flac_integrity(path: Path) -> None:
    _require_binary("flac")
    res = subprocess.run(["flac", "-t", "-s", str(path)], capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"flac -t failed for {path.name}: {res.stderr.strip()}")


def _prepare_single_flac(root: Path, src_rel: str, dst_path: Path) -> dict:
    src_path = guard.source_path(root, src_rel)
    _verify_flac_integrity(src_path)
    src_sig = _flac_stream_signature(src_path)
    _ensure_safe_target(dst_path, root=root)
    try:
        enc = subprocess.run(
            ["flac", "-8", "-s", "-f", "--no-keep-foreign-metadata", "-o", str(dst_path), str(src_path)],
            capture_output=True, text=True,
        )
        if enc.returncode != 0:
            raise RuntimeError(f"flac -8 failed for {src_rel}: {enc.stderr.strip()}")
        _verify_flac_integrity(dst_path)
        dst_sig = _flac_stream_signature(dst_path)
        for key in ("sample_rate", "channels", "bits_per_sample", "total_samples"):
            if src_sig[key] != dst_sig[key]:
                raise RuntimeError(f"Stream parameter mismatch ({key}) for {src_rel}: {src_sig[key]} != {dst_sig[key]}")
        # Compute source PCM SHA-256 once; matching non-zero STREAMINFO MD5 guarantees identical decoded PCM.
        src_pcm, pcm_bytes, pcm_cmd = _stream_pcm_sha256([src_path], src_sig["bits_per_sample"])
        if src_sig["md5_signature"] == ZERO_MD5 or src_sig["md5_signature"] != dst_sig["md5_signature"]:
            dst_pcm, dst_bytes, _ = _stream_pcm_sha256([dst_path], dst_sig["bits_per_sample"])
            if src_pcm != dst_pcm or pcm_bytes != dst_bytes:
                raise RuntimeError(f"Decoded PCM mismatch for {src_rel}")
    except Exception:
        dst_path.unlink(missing_ok=True)
        raise
    return {
        "ok": True,
        "source": src_rel,
        "source_sha256": guard.fingerprint(src_path),
        "staged": dst_path.relative_to(root).as_posix(),
        "staged_sha256": guard.fingerprint(dst_path),
        "policy_action": "reencode_flac",
        "equivalence_method": "pcm",
        "stream": dst_sig,
        "pcm_sha256": src_pcm,
        "pcm_bytes": pcm_bytes,
        "pcm_command": pcm_cmd,
    }


def _pipe_lossless_to_flac(src_path: Path, dst_path: Path) -> None:
    _require_binary("flac")
    if src_path.suffix.lower() == ".ape" and shutil.which("mac"):
        dec_cmd = ["mac", str(src_path), "-", "-d"]
    else:
        _require_binary("ffmpeg")
        dec_cmd = ["ffmpeg", "-nostats", "-v", "error", "-i", str(src_path), "-map", "0:a:0", "-f", "wav", "-"]
    enc_cmd = ["flac", "-8", "-s", "-f", "-o", str(dst_path), "-"]
    dec_err_chunks: list[bytes] = []
    with subprocess.Popen(dec_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as dec:
        if dec.stdout is None or dec.stderr is None:
            raise RuntimeError(f"Decoder pipes unavailable for {src_path.name}")
        err_thread = threading.Thread(target=_drain_stream, args=(dec.stderr, dec_err_chunks), daemon=True)
        err_thread.start()
        try:
            with subprocess.Popen(enc_cmd, stdin=dec.stdout, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as enc:
                dec.stdout.close()
                _, enc_err = enc.communicate()
                enc_rc = enc.returncode
        except Exception:
            dec.kill()
            raise
        finally:
            dec.stdout.close()
            err_thread.join()
        dec_rc = dec.wait()
    if dec_rc != 0 or enc_rc != 0:
        dec_err = b"".join(dec_err_chunks).decode("utf-8", "replace").strip()
        raise RuntimeError(
            f"Lossless pipe failed (dec={dec_rc}, enc={enc_rc}): "
            f"{dec_err} {enc_err.decode('utf-8', 'replace').strip()}"
        )


def _prepare_lossless_non_flac(root: Path, src_rel: str, dst_path: Path, bits_hint: int) -> dict:
    src_path = guard.source_path(root, src_rel)
    _ensure_safe_target(dst_path, root=root)
    try:
        _pipe_lossless_to_flac(src_path, dst_path)
        _verify_flac_integrity(dst_path)
        dst_sig = _flac_stream_signature(dst_path)
        bits = dst_sig["bits_per_sample"] or bits_hint
        src_pcm, src_bytes, pcm_cmd = _stream_pcm_sha256([src_path], bits)
        dst_pcm, dst_bytes, _ = _stream_pcm_sha256([dst_path], bits)
        if src_pcm != dst_pcm or src_bytes != dst_bytes:
            raise RuntimeError(f"Decoded PCM mismatch after converting {src_rel}")
    except Exception:
        dst_path.unlink(missing_ok=True)
        raise
    return {
        "ok": True,
        "source": src_rel,
        "source_sha256": guard.fingerprint(src_path),
        "staged": dst_path.relative_to(root).as_posix(),
        "staged_sha256": guard.fingerprint(dst_path),
        "policy_action": "convert_to_flac",
        "equivalence_method": "pcm",
        "stream": dst_sig,
        "pcm_sha256": src_pcm,
        "pcm_bytes": src_bytes,
        "pcm_command": pcm_cmd,
    }


def _prepare_copy_only(root: Path, src_rel: str, dst_path: Path, action: str) -> dict:
    src_path = guard.source_path(root, src_rel)
    _ensure_safe_target(dst_path, root=root)
    try:
        shutil.copyfile(src_path, dst_path)
        src_sha = guard.fingerprint(src_path)
        dst_sha = guard.fingerprint(dst_path)
        if src_sha != dst_sha:
            raise RuntimeError(f"Byte copy SHA-256 mismatch for {src_rel}")
    except Exception:
        dst_path.unlink(missing_ok=True)
        raise
    return {
        "ok": True,
        "source": src_rel,
        "source_sha256": src_sha,
        "staged": dst_path.relative_to(root).as_posix(),
        "staged_sha256": dst_sha,
        "policy_action": action,
        "equivalence_method": "bytes",
    }


def _cue_has_track01_pregap(cue_text: str) -> bool:
    in_track01 = False
    for line in cue_text.splitlines():
        tr = CUE_TRACK_RE.match(line)
        if tr:
            if in_track01:
                break
            in_track01 = int(tr.group(1)) == 1
            continue
        if in_track01:
            idx = CUE_INDEX01_RE.match(line)
            if idx:
                return (int(idx.group(1)), int(idx.group(2)), int(idx.group(3))) != (0, 0, 0)
    return False


def _materialize_clean_cue(root: Path, cue_path: Path, cue_raw: bytes, cue_text: str, cue_entry: dict, disc_index: int, paths: AlbumRunPaths) -> tuple[Path, Path | None]:
    if not cue_raw.startswith(b"\xef\xbb\xbf") and cue_entry.get("encoding") in ("utf-8", "utf-8-sig", "ascii"):
        return cue_path, None
    clean_path = paths.evidence_dir / f".split_disc_{disc_index:02d}.cue"
    _ensure_safe_target(clean_path, root=root)
    clean_path.write_text(cue_text.lstrip("\ufeff"), encoding="utf-8")
    return clean_path, clean_path


def _prepare_cue_image(root: Path, cue_entry: dict, disc_index: int, multi_disc: bool, paths: AlbumRunPaths) -> dict:
    cue_rel = cue_entry["cue"]
    src_rel = cue_entry["files"][0]["resolved"]
    cue_path = guard.source_path(root, cue_rel)
    src_path = guard.source_path(root, src_rel)
    cue_raw = cue_path.read_bytes()
    cue_text, _ = guard._decode_cue_text(cue_raw)
    if _cue_has_track01_pregap(cue_text):
        return {
            "ok": False,
            "source": src_rel,
            "cue": cue_rel,
            "issue": {"code": "CUE_TRACK01_PREGAP_REVIEW", "path": cue_rel, "detail": "Track 01 INDEX 01 is non-zero; review pregap disposition manually."},
        }
    _require_binary("shnsplit")
    _require_binary("flac")
    prefix = f"{disc_index:02d}" if multi_disc else ""
    expected_n = len(cue_entry["tracks"])
    created_files = [paths.staging_dir / f"{prefix}{i:02d}.flac" for i in range(1, expected_n + 1)]
    pregap_candidate = paths.staging_dir / f"{prefix}00.flac"
    cue_for_split, clean_cue_path = _materialize_clean_cue(root, cue_path, cue_raw, cue_text, cue_entry, disc_index, paths)
    try:
        _ensure_safe_dir(root, paths.staging_dir.relative_to(root).parts, create=True)
        res = subprocess.run(
            ["shnsplit", "-f", str(cue_for_split), "-t", f"{prefix}%n", "-o", "flac flac -8 -s -f -o %f -",
             "-d", str(paths.staging_dir), str(src_path)],
            capture_output=True, text=True,
        )
        if res.returncode != 0:
            raise RuntimeError(f"shnsplit failed for {cue_rel}: {res.stderr.strip()}")
        if not all(p.is_file() for p in created_files):
            raise RuntimeError(f"shnsplit output track count mismatch for {cue_rel}")
        sigs = []
        for out_p in created_files:
            _verify_flac_integrity(out_p)
            sigs.append(_flac_stream_signature(out_p))
        bits = sigs[0]["bits_per_sample"]
        src_pcm, src_bytes, pcm_cmd = _stream_pcm_sha256([src_path], bits)
        out_pcm, out_bytes, _ = _stream_pcm_sha256(created_files, bits)
        if src_pcm != out_pcm or src_bytes != out_bytes:
            raise RuntimeError(f"Concatenated split PCM mismatch for {src_rel}: {src_pcm} != {out_pcm}")
        src_sha = guard.fingerprint(src_path)
        return {
            "ok": True,
            "disc_number": disc_index,
            "source": src_rel,
            "source_sha256": src_sha,
            "cue": cue_rel,
            "split_from_image": True,
            "pcm_sha256": src_pcm,
            "pcm_bytes": src_bytes,
            "pcm_command": pcm_cmd,
            "tracks": [
                {
                    "disc_number": disc_index,
                    "track_number": idx,
                    "source": src_rel,
                    "source_sha256": src_sha,
                    "staged": p.relative_to(root).as_posix(),
                    "staged_sha256": guard.fingerprint(p),
                    "stream": sig,
                }
                for idx, (p, sig) in enumerate(zip(created_files, sigs), 1)
            ],
        }
    except Exception:
        for p in (*created_files, pregap_candidate):
            p.unlink(missing_ok=True)
        raise
    finally:
        if clean_cue_path is not None:
            clean_cue_path.unlink(missing_ok=True)


def _identify_cue_images(inspected: dict) -> tuple[list[dict], set[str]]:
    cue_images: list[dict] = []
    image_audio_paths: set[str] = set()
    for cue in inspected.get("cues", []):
        files = cue.get("files") or []
        tracks = cue.get("tracks") or []
        if cue.get("ok") and len(files) == 1 and len(tracks) > 1 and files[0].get("resolved"):
            cue_images.append(cue)
            image_audio_paths.add(files[0]["resolved"])
    return cue_images, image_audio_paths


def _run_track_job(root: Path, audio_entry: dict, dst_path: Path) -> dict:
    src_rel = audio_entry["audio"]
    action = audio_entry.get("policy_action")
    if not audio_entry.get("ok") or action == "review_required":
        return {"ok": False, "source": src_rel, "issue": {"code": "AUDIO_REVIEW_REQUIRED", "path": src_rel}}
    if action == "reencode_flac":
        return _prepare_single_flac(root, src_rel, dst_path)
    if action == "convert_to_flac":
        bits = int((audio_entry.get("stream") or {}).get("bits_per_sample") or 16)
        return _prepare_lossless_non_flac(root, src_rel, dst_path, bits)
    if action in ("keep_dsd", "keep_lossy"):
        return _prepare_copy_only(root, src_rel, dst_path, action)
    return {"ok": False, "source": src_rel, "issue": {"code": "UNSUPPORTED_POLICY_ACTION", "path": src_rel, "action": action}}


def _collect_futures(cue_futures: list, track_futures: list) -> tuple[list[dict], list[dict], list[dict]]:
    image_results, track_results, issues = [], [], []
    for fut in cue_futures:
        try:
            res = fut.result()
            image_results.append(res)
            if not res.get("ok"):
                issues.append(res.get("issue") or {"code": "CUE_SPLIT_FAILED"})
        except Exception as exc:
            issues.append({"code": "CUE_SPLIT_FAILED", "detail": str(exc)})
    for src_rel, fut in track_futures:
        try:
            res = fut.result()
            track_results.append(res)
            if not res.get("ok"):
                issues.append(res.get("issue") or {"code": "TRANSCODE_FAILED", "path": src_rel})
        except Exception as exc:
            issues.append({"code": "TRANSCODE_FAILED", "path": src_rel, "detail": str(exc)})
    return image_results, track_results, issues


def _collect_inspect_issues(inspected: dict, stale_cues: set[str] | None = None) -> list[dict]:
    issues = list(inspected.get("issues") or [])
    ignored = stale_cues or set()
    for item in inspected.get("archives") or []:
        if not item.get("ok"):
            issues.extend(item.get("issues") or [{"code": "ARCHIVES_FAILED"}])
    for item in inspected.get("cues") or []:
        if not item.get("ok") and item.get("cue") not in ignored:
            issues.extend(item.get("issues") or [{"code": "CUES_FAILED"}])
    return issues


def _prepare_unit_audio(
    root: Path,
    run_id: str,
    unit: dict,
    state_dirs: list[str] | None,
    executor: ThreadPoolExecutor,
) -> dict:
    aid = unit["album_id"]
    paths = _album_paths(root, run_id, aid, state_dirs)
    inspected = _load_or_run_inspect(root, unit, paths, state_dirs)
    cue_images, image_audio_paths = _identify_cue_images(inspected)
    standalone = [a for a in inspected.get("audio", []) if a["audio"] not in image_audio_paths]

    cue_futures = [
        executor.submit(_prepare_cue_image, root, cue, idx, len(cue_images) > 1, paths)
        for idx, cue in enumerate(cue_images, 1)
    ]
    track_futures = []
    for idx, audio_entry in enumerate(standalone, 1):
        ext = ".flac" if audio_entry.get("policy_action") in ("reencode_flac", "convert_to_flac") else Path(audio_entry["audio"]).suffix.lower()
        dst = paths.staging_dir / f"{idx:03d}{ext}"
        track_futures.append((audio_entry["audio"], executor.submit(_run_track_job, root, audio_entry, dst)))

    image_results, track_results, issues = _collect_futures(cue_futures, track_futures)
    stale_cues = set(unit.get("stale_sidecar_cues") or [])
    issues = _collect_inspect_issues(inspected, stale_cues) + issues
    prep_payload = {
        "schema_version": 1,
        "ok": not issues,
        "album_id": aid,
        "unit_root": unit["unit_root"],
        "split_from_images": bool(cue_images),
        "cue_images": image_results,
        "tracks": track_results,
        "issues": issues,
    }
    _atomic_write_json(paths.evidence_dir / "audio_prep.json", prep_payload, root=root)
    return {
        "album_id": aid,
        "unit_root": unit["unit_root"],
        "ok": not issues,
        "staged_count": len(track_results) + sum(len(ci.get("tracks", [])) for ci in image_results if ci.get("ok")),
        "split_from_images": bool(cue_images),
        "issues": issues,
        "audio_prep_path": (paths.evidence_dir / "audio_prep.json").relative_to(root).as_posix(),
    }


def prepare_audio(
    root: Path,
    run_id: str,
    partition_data: dict,
    *,
    album_ids: list[str] | None = None,
    jobs: int | None = None,
    state_dirs: list[str] | None = None,
) -> dict:
    """Batch pre-transcode/split all parallel-safe audio albums into staging/ with a bounded worker pool."""
    _validate_opaque_id(run_id, "run_id")
    workers = jobs if jobs is not None else min(8, max(2, (os.cpu_count() or 4) - 2))
    if isinstance(workers, bool) or not isinstance(workers, int) or workers < 1:
        raise guard.GuardError("INVALID_JOBS", "", "--jobs must be a positive integer.")
    units = _select_partition_units(partition_data, album_ids)
    skipped, active = [], []
    for unit in units:
        if not unit.get("parallel_safe"):
            skipped.append({"album_id": unit["album_id"], "reason": "not_parallel_safe", "blockers": unit.get("blockers", [])})
        elif unit.get("counts", {}).get("audio_candidate", 0) <= 0:
            skipped.append({"album_id": unit["album_id"], "reason": "no_audio_candidates"})
        else:
            active.append(unit)
    with ThreadPoolExecutor(max_workers=workers) as executor:
        results = [_prepare_unit_audio(root, run_id, unit, state_dirs, executor) for unit in active]
    return {
        "schema_version": 1,
        "ok": all(r["ok"] for r in results),
        "scope": "audio_pre_staging_only",
        "root": str(root),
        "run_id": run_id,
        "jobs": workers,
        "albums": results,
        "skipped": skipped,
    }


# ---------------------------------------------------------------------------
# Subcommand 2: prefetch-online (single-process serial dual-source prefetch)
# ---------------------------------------------------------------------------

def _clean_search_title(raw: str) -> str:
    """Strip uploader/format noise only for online search terms (never mutates audio tags)."""
    cleaned = SEARCH_FANRIP_PREFIX_RE.sub("", raw.strip())
    cleaned = SEARCH_BRACKET_NOISE_RE.sub(" ", cleaned)
    cleaned = SEARCH_SUFFIX_NOISE_RE.sub("", cleaned)
    cleaned = " ".join(cleaned.split())
    return cleaned or raw.strip()


def _parse_cue_metadata_hints(cue_text: str) -> tuple[str | None, dict[int, str]]:
    catalog: str | None = None
    track_isrcs: dict[int, str] = {}
    current_track: int | None = None
    for line in cue_text.splitlines():
        if cat_m := CUE_CATALOG_RE.match(line):
            catalog = cat_m.group(1)
        elif tr_m := CUE_TRACK_RE.match(line):
            current_track = int(tr_m.group(1))
        elif current_track is not None and (isrc_m := CUE_ISRC_RE.match(line)):
            code = isrc_m.group(1).replace("-", "").upper()
            if len(code) == 12 and code.isalnum():
                track_isrcs[current_track] = code
    return catalog, track_isrcs


def _merge_single_cue_hints(
    root: Path,
    cue: dict,
    upcs: set[str],
    cue_isrcs: dict[int, str],
    isrcs_by_source: dict[str, dict[str, str]],
) -> None:
    rel = cue.get("cue")
    if not rel:
        return
    with contextlib.suppress(OSError, ValueError):
        cue_text, _ = guard._decode_cue_text(guard.source_path(root, rel).read_bytes())
        catalog, track_isrcs = _parse_cue_metadata_hints(cue_text)
        if catalog:
            upcs.add(catalog)
        for k, v in track_isrcs.items():
            cue_isrcs.setdefault(k, v)
        files = cue.get("files") or []
        if len(files) == 1 and files[0].get("resolved") and track_isrcs:
            isrcs_by_source[files[0]["resolved"]] = {str(k): v for k, v in sorted(track_isrcs.items())}


def _extract_cue_hints(root: Path | None, inspected: dict) -> tuple[set[str], dict[int, str], dict[str, dict[str, str]]]:
    upcs: set[str] = set()
    cue_isrcs: dict[int, str] = {}
    isrcs_by_source: dict[str, dict[str, str]] = {}
    if root is None:
        return upcs, cue_isrcs, isrcs_by_source
    for cue in inspected.get("cues") or []:
        _merge_single_cue_hints(root, cue, upcs, cue_isrcs, isrcs_by_source)
    return upcs, cue_isrcs, isrcs_by_source


def _nonempty_tag_values(tags: dict[str, list[str]], keys: tuple[str, ...]) -> list[str]:
    return [v.strip() for key in keys for v in tags.get(key, []) if v.strip()]


def _extract_track_isrcs(tags: dict[str, list[str]]) -> list[str]:
    found: list[str] = []
    for raw in _nonempty_tag_values(tags, ("ISRC", MORA_ISRC_UUID)):
        cleaned = raw.replace("-", "").upper()
        if len(cleaned) == 12 and cleaned.isalnum():
            found.append(cleaned)
    return found


def _collect_track_hints(item: dict, buckets: dict[str, Any]) -> None:
    dur = (item.get("stream") or {}).get("duration_seconds")
    if dur:
        buckets["durations_ms"].append(int(round(float(dur) * 1000)))
    tags = {k.upper(): v for k, v in (item.get("tags") or {}).items()}
    buckets["upcs"].update(_nonempty_tag_values(tags, ("UPC", "BARCODE")))
    for val in _nonempty_tag_values(tags, (MORA_PRODUCT_UUID,)):
        if m := MORA_BARCODE_RE.match(val):
            buckets["upcs"].add(m.group(1))
    buckets["catnos"].update(_nonempty_tag_values(tags, ("CATALOGNUMBER",)))
    buckets["isrcs"].extend(_extract_track_isrcs(tags))
    buckets["albums"].update(_nonempty_tag_values(tags, ("ALBUM",)))
    buckets["aas"].update(_nonempty_tag_values(tags, ("ALBUMARTIST", "ALBUM ARTIST")))
    buckets["artists"].update(_nonempty_tag_values(tags, ("ARTIST",)))


def _embedded_cover_summary(audios: list[dict]) -> dict | None:
    if not audios or not audios[0].get("pictures"):
        return None
    p0 = audios[0]["pictures"][0]
    return {k: p0.get(k) for k in ("width", "height", "byte_length", "sha256", "format", "ratio_ok")}


def _first_sorted(values: set[str], default: str | None = None) -> str | None:
    return sorted(values)[0] if values else default


def _extract_album_hints(
    inspected: dict,
    unit_root: str,
    *,
    is_single_file: bool = False,
    root: Path | None = None,
) -> dict:
    audios = inspected.get("audio", [])
    buckets: dict[str, Any] = {
        "upcs": set(), "catnos": set(), "isrcs": [],
        "albums": set(), "aas": set(), "artists": set(), "durations_ms": [],
    }
    for item in audios:
        _collect_track_hints(item, buckets)
    cue_upcs, cue_isrcs, cue_isrcs_by_source = _extract_cue_hints(root, inspected)
    buckets["upcs"].update(cue_upcs)
    if not buckets["isrcs"] and cue_isrcs:
        buckets["isrcs"].extend(cue_isrcs[k] for k in sorted(cue_isrcs))
    cue_images, image_audio_paths = _identify_cue_images(inspected)
    track_count = sum(len(c.get("tracks") or []) for c in cue_images) + sum(1 for a in audios if a.get("audio") not in image_audio_paths)
    fallback_album = Path(unit_root).stem if is_single_file else Path(unit_root).name
    raw_album = _first_sorted(buckets["albums"], fallback_album) or fallback_album
    albumartist = _first_sorted(buckets["aas"]) or _first_sorted(buckets["artists"], "") or ""
    return {
        "unit_root": unit_root,
        "track_count": track_count,
        "upc": _first_sorted(buckets["upcs"]),
        "catalognumber": _first_sorted(buckets["catnos"]),
        "first_isrc": buckets["isrcs"][0] if buckets["isrcs"] else None,
        "cue_isrcs": {str(k): v for k, v in sorted(cue_isrcs.items())},
        "cue_isrcs_by_source": cue_isrcs_by_source,
        "album": raw_album,
        "search_album": _clean_search_title(raw_album),
        "albumartist": albumartist,
        "durations_ms": buckets["durations_ms"],
        "embedded_cover": _embedded_cover_summary(audios),
    }


def _default_http_open(req: urllib.request.Request, timeout: int) -> tuple[int, dict[str, str], bytes]:
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            hdrs = {k.lower(): v for k, v in resp.headers.items()}
            return int(resp.status), hdrs, resp.read()
    except urllib.error.HTTPError as exc:
        with exc:
            hdrs = {k.lower(): v for k, v in exc.headers.items()} if exc.headers else {}
            body = exc.read() if exc.fp else b""
            return int(exc.code), hdrs, body


def _classify_transport_error(exc: Exception) -> str:
    if isinstance(exc, TimeoutError) or "timed out" in str(exc).lower():
        return "timeout"
    if any(tok in str(exc).lower() for tok in ("ssl", "tls", "certificate")):
        return "tls"
    if isinstance(exc, urllib.error.URLError):
        return "connection"
    return "unknown"


@dataclass
class _FetchContext:
    root: Path
    throttle_mod: Any
    throttle_state: Path
    user_agent: str
    skip_hosts: set[str]
    blocked_hosts: set[str]
    http_opener: Callable[[urllib.request.Request, int], tuple[int, dict[str, str], bytes]]
    sleep_fn: Callable[[float], None]
    notes: list[dict] = field(default_factory=list)


def _record_http_artifact(root: Path, http_dir: Path, label: str, url: str, status: int | None, err: str | None, body: bytes) -> dict:
    parsed = None
    if body:
        try:
            parsed = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            parsed = None
    saved_path = None
    if parsed is not None:
        saved = http_dir / f"{label}.json"
        _atomic_write_json(saved, parsed, compact=True, root=root)
        saved_path = saved.relative_to(root).as_posix()
    meta = {
        "url": url,
        "http_status": status,
        "transport_error": err,
        "bytes": len(body),
        "json_valid": parsed is not None,
        "saved_path": saved_path,
        "fetched_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    _atomic_write_json(http_dir / f"{label}.meta.json", meta, root=root)
    return {**meta, "data": parsed, "deferred": False, "skipped": False}


def _precheck_throttle(ctx: _FetchContext, host: str, url: str, label: str) -> tuple[dict | None, float]:
    if host in ctx.skip_hosts or host in ctx.blocked_hosts:
        reason = "host_skipped" if host in ctx.skip_hosts else "host_blocked"
        ctx.notes.append({"label": label, "host": host, "status": "skipped", "reason": reason})
        return {"url": url, "skipped": True, "deferred": False, "skip_reason": reason, "http_status": None, "transport_error": None, "data": None}, 0.0
    decision = ctx.throttle_mod.evaluate_locked(ctx.throttle_state, {"operation": "reserve", "url": url, "attempt": 1})
    action = decision.get("action")
    if action == "blocked":
        ctx.blocked_hosts.add(host)
        ctx.notes.append({"label": label, "host": host, "status": "skipped", "reason": "source_blocked"})
        return {"url": url, "skipped": True, "deferred": False, "skip_reason": "source_blocked", "http_status": None, "transport_error": None, "data": None}, 0.0
    if action in ("defer", "stop"):
        ctx.notes.append({"label": label, "host": host, "status": action, "wait_seconds": decision.get("wait_seconds")})
        return {"url": url, "skipped": False, "deferred": True, "wait_seconds": decision.get("wait_seconds"), "http_status": None, "transport_error": None, "data": None}, 0.0
    return None, float(decision.get("wait_seconds") or 0.0)


def _throttled_get(ctx: _FetchContext, url: str, http_dir: Path, label: str, *, timeout: int = 20) -> dict:
    host = (urllib.parse.urlsplit(url).hostname or "").lower()
    short_circuit, wait = _precheck_throttle(ctx, host, url, label)
    if short_circuit is not None:
        return short_circuit
    if wait > 0:
        ctx.sleep_fn(wait)
    req = urllib.request.Request(url, headers={"User-Agent": ctx.user_agent, "Accept": "application/json"}, method="GET")
    status, headers, body, err = None, {}, b"", None
    try:
        status, headers, body = ctx.http_opener(req, timeout)
    except Exception as exc:
        err = _classify_transport_error(exc)
    obs: dict[str, Any] = {"operation": "observe", "url": url, "attempt": 1}
    if status is not None:
        obs["status"] = status
        obs["headers"] = {k: v for k, v in headers.items() if k in ("retry-after", "etag", "last-modified", "date")}
    else:
        obs["error"] = err or "unknown"
    obs_res = ctx.throttle_mod.evaluate_locked(ctx.throttle_state, obs)
    if obs_res.get("action") == "blocked":
        ctx.blocked_hosts.add(host)
    return _record_http_artifact(ctx.root, http_dir, label, url, status, err, body)


def _ledger_attempts(query: str, resp: dict, result_count: int | None, *, pages_complete: bool = True) -> list[dict]:
    if resp.get("skipped") or resp.get("deferred"):
        return []
    status = resp.get("http_status")
    err = resp.get("transport_error")
    if status is None and err is None:
        err = "unknown"
    ok_200 = status == 200 and resp.get("json_valid") is True and result_count is not None
    return [{
        "query": query,
        "syntax_valid": True,
        "response_valid": ok_200,
        "http_status": status,
        "transport_error": None if status is not None else err,
        "result_count": result_count if ok_200 else None,
        "pages_complete": pages_complete if ok_200 else None,
    }]


def _apple_candidate(country: str, rows: list[dict]) -> dict:
    col = rows[0]
    return {
        "country": country,
        "collectionId": col.get("collectionId"),
        "collectionName": col.get("collectionName"),
        "artistName": col.get("artistName"),
        "releaseDate": col.get("releaseDate"),
        "trackCount": col.get("trackCount"),
        "primaryGenreName": col.get("primaryGenreName"),
        "artworkUrl100": col.get("artworkUrl100"),
        "tracks_returned": sum(1 for r in rows if r.get("wrapperType") == "track"),
    }


def _prefetch_apple_upc(ctx: _FetchContext, upc: str, http_dir: Path, countries: tuple[str, ...]) -> tuple[list[dict], list[dict]]:
    routes, candidates = [], []
    for idx, country in enumerate(countries):
        q = f"upc={upc}&country={country}"
        url = f"https://itunes.apple.com/lookup?upc={urllib.parse.quote(upc)}&entity=song&country={country}"
        resp = _throttled_get(ctx, url, http_dir, f"apple_upc_{country}")
        rows = (resp.get("data") or {}).get("results", []) if resp.get("http_status") == 200 else None
        routes.append({"id": f"apple-upc-{country}", "source": "apple-music", "required": idx == 0, "attempts": _ledger_attempts(q, resp, len(rows) if rows is not None else None)})
        if rows:
            candidates.append(_apple_candidate(country, rows))
            break
    return routes, candidates


def _apple_results(resp: dict) -> list[dict] | None:
    if resp.get("http_status") != 200:
        return None
    return (resp.get("data") or {}).get("results", [])


def _prefetch_apple_collection(ctx: _FetchContext, cid: Any, country: str, http_dir: Path) -> tuple[dict | None, dict | None]:
    if isinstance(cid, bool):
        return None, None
    try:
        cid_str = str(int(cid))
    except (TypeError, ValueError):
        return None, None
    lurl = f"https://itunes.apple.com/lookup?id={cid_str}&entity=song&country={urllib.parse.quote(country, safe='')}&limit=200"
    lresp = _throttled_get(ctx, lurl, http_dir, f"apple_lookup_{country}")
    lrows = _apple_results(lresp)
    attempts = _ledger_attempts(f"id={cid_str}&country={country}", lresp, None if lrows is None else len(lrows))
    route = {"id": f"apple-lookup-{country}", "source": "apple-music", "required": False, "attempts": attempts} if attempts else None
    candidate = _apple_candidate(country, lrows) if lrows else None
    return route, candidate


def _apple_artist_matches(rows: list[dict], albumartist: str) -> list[dict]:
    needle = albumartist.strip().lower()
    if not needle:
        return rows
    matched = [r for r in rows if needle in (r.get("artistName") or "").lower() or (r.get("artistName") or "").lower() in needle]
    return matched


def _search_apple_storefront(
    ctx: _FetchContext,
    hints: dict,
    country: str,
    http_dir: Path,
    *,
    required: bool,
) -> tuple[dict, list[dict]]:
    album_term = hints.get("search_album") or hints["album"]
    term = f"{hints['albumartist']} {album_term}".strip() or hints["unit_root"]
    url = "https://itunes.apple.com/search?" + urllib.parse.urlencode({"term": term, "entity": "album", "country": country, "limit": 10})
    resp = _throttled_get(ctx, url, http_dir, f"apple_search_{country}")
    rows = _apple_results(resp)
    route = {"id": f"apple-search-{country}", "source": "itunes-search", "required": required, "attempts": _ledger_attempts(term, resp, None if rows is None else len(rows))}
    return route, rows or []


def _search_apple_storefronts(
    ctx: _FetchContext,
    hints: dict,
    http_dir: Path,
    countries: tuple[str, ...],
    *,
    has_prior_routes: bool,
) -> tuple[list[dict], str, list[dict]]:
    routes: list[dict] = []
    chosen_country, chosen_rows = countries[0], []
    for idx, country in enumerate(countries):
        route, rows = _search_apple_storefront(ctx, hints, country, http_dir, required=(idx == 0 and not has_prior_routes))
        routes.append(route)
        if not rows:
            continue
        artist_hits = _apple_artist_matches(rows, hints["albumartist"])
        chosen_country, chosen_rows = country, artist_hits or rows
        if artist_hits:
            break
    return routes, chosen_country, chosen_rows


def _prefetch_apple_album(ctx: _FetchContext, hints: dict, http_dir: Path, countries: tuple[str, ...]) -> tuple[list[dict], list[dict]]:
    routes, candidates = [], []
    if hints["upc"]:
        routes, candidates = _prefetch_apple_upc(ctx, hints["upc"], http_dir, countries)
        if candidates:
            return routes, candidates
    search_routes, chosen_country, chosen_rows = _search_apple_storefronts(ctx, hints, http_dir, countries, has_prior_routes=bool(routes))
    routes.extend(search_routes)
    if not chosen_rows:
        return routes, candidates
    best = min(chosen_rows, key=lambda r: abs(int(r.get("trackCount") or 0) - hints["track_count"]))
    cid = best.get("collectionId")
    if cid:
        route, candidate = _prefetch_apple_collection(ctx, cid, chosen_country, http_dir)
        if route is not None:
            routes.append(route)
        if candidate is not None:
            candidates.append(candidate)
    return routes, candidates


def _escape_lucene(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"')


def _build_mb_release_clause(hints: dict) -> str:
    clauses = []
    if hints["upc"]:
        clauses.append(f'barcode:"{_escape_lucene(hints["upc"])}"')
    if hints["catalognumber"]:
        clauses.append(f'catno:"{_escape_lucene(hints["catalognumber"])}"')
    if clauses:
        return " OR ".join(clauses)
    album_q = hints.get("search_album") or hints["album"]
    if hints["albumartist"]:
        return f'release:"{_escape_lucene(album_q)}" AND artist:"{_escape_lucene(hints["albumartist"])}"'
    return f'release:"{_escape_lucene(album_q)}"'


def _build_mb_query(hints: dict) -> tuple[str, str, str]:
    if hints["upc"] or hints["catalognumber"]:
        q = _build_mb_release_clause(hints)
        return "musicbrainz-release", q, _MB_RELEASE_SEARCH_URL + urllib.parse.urlencode({"query": q, "fmt": "json", "limit": 10})
    if hints["first_isrc"]:
        q = f"isrc:{hints['first_isrc']}"
        return "musicbrainz-recording", q, "https://musicbrainz.org/ws/2/recording/?" + urllib.parse.urlencode({"query": q, "fmt": "json", "limit": 10})
    q = _build_mb_release_clause(hints)
    return "musicbrainz-release", q, _MB_RELEASE_SEARCH_URL + urllib.parse.urlencode({"query": q, "fmt": "json", "limit": 10})


def _extract_mb_releases(source_type: str, data: dict | None) -> list[dict]:
    if not isinstance(data, dict):
        return []
    if source_type == "musicbrainz-release":
        return list(data.get("releases") or [])
    rels: list[dict] = []
    for rec in data.get("recordings") or []:
        rels.extend(rec.get("releases") or [])
    return rels


def _fetch_caa_fronts(ctx: _FetchContext, mbid: str, http_dir: Path) -> list[dict]:
    safe_mbid = urllib.parse.quote(str(mbid).strip(), safe="")
    if not safe_mbid:
        return []
    cresp = _throttled_get(ctx, f"https://coverartarchive.org/release/{safe_mbid}", http_dir, "caa_release")
    if cresp.get("http_status") != 200 or not isinstance(cresp.get("data"), dict):
        return []
    return [
        {"mbid": mbid, "image_url": img.get("image"), "approved": img.get("approved")}
        for img in (cresp["data"].get("images") or [])
        if img.get("front")
    ]


def _prefetch_mb_release_and_caa(ctx: _FetchContext, mbid: str, http_dir: Path) -> tuple[dict | None, list[dict]]:
    safe_mbid = urllib.parse.quote(str(mbid).strip(), safe="")
    if not safe_mbid:
        return None, []
    inc = "recordings+artists+artist-credits+labels+isrcs+release-groups+url-rels+recording-level-rels+work-rels"
    lresp = _throttled_get(ctx, f"https://musicbrainz.org/ws/2/release/{safe_mbid}?inc={inc}&fmt=json", http_dir, "mb_release_full")
    attempts = _ledger_attempts(f"reid:{mbid}", lresp, 1 if lresp.get("http_status") == 200 else None)
    route = {"id": "mb-release-full", "source": "musicbrainz-release", "required": False, "attempts": attempts} if attempts else None
    return route, _fetch_caa_fronts(ctx, mbid, http_dir)


def _format_mb_candidate(rel: dict) -> dict:
    return {
        "id": rel.get("id"),
        "title": rel.get("title"),
        "date": rel.get("date"),
        "country": rel.get("country"),
        "barcode": rel.get("barcode"),
        "track_count": rel.get("track-count"),
        "label_info": rel.get("label-info"),
        "release_group": rel.get("release-group"),
        "artist_credit": rel.get("artist-credit"),
        "media": rel.get("media"),
    }


def _mb_release_matches_identifiers(hints: dict, rel: dict) -> bool:
    bc = str(rel.get("barcode") or "").strip()
    if hints["upc"] and bc and bc.lstrip("0") == hints["upc"].lstrip("0"):
        return True
    if not hints["catalognumber"]:
        return False
    catnos = {str(li.get("catalog-number") or "").strip().upper() for li in (rel.get("label-info") or []) if li.get("catalog-number")}
    return hints["catalognumber"].strip().upper() in catnos


def _mb_release_matches_title_artist(hints: dict, rel: dict) -> bool:
    title = (rel.get("title") or "").strip().lower()
    want_title = (hints.get("search_album") or hints["album"]).strip().lower()
    if not want_title or (want_title not in title and title not in want_title):
        return False
    want_aa = hints["albumartist"].strip().lower()
    if not want_aa:
        return True
    credit_parts = [
        f"{ac.get('name') or ''} {(ac.get('artist') or {}).get('name') or ''}"
        for ac in (rel.get("artist-credit") or [])
    ]
    credit_text = " ".join(credit_parts).lower()
    return want_aa in credit_text or any(tok in credit_text for tok in want_aa.split() if len(tok) >= 3)


def _match_batch_mb_release(hints: dict, rel: dict) -> bool:
    return _mb_release_matches_identifiers(hints, rel) or _mb_release_matches_title_artist(hints, rel)


def _resolve_mb_album_candidates(
    ctx: _FetchContext,
    hints: dict,
    http_dir: Path,
    rels: list[dict] | None,
    max_mb_queries: int,
) -> tuple[list[dict], list[dict], list[dict]]:
    if not rels:
        return [], [], []
    mb_cands = [_format_mb_candidate(r) for r in rels[:5]]
    chosen = next((r for r in rels if r.get("track-count") == hints["track_count"]), rels[0])
    mbid = chosen.get("id")
    if not mbid:
        return [], mb_cands, []
    if max_mb_queries >= 2:
        full_route, caa_cands = _prefetch_mb_release_and_caa(ctx, mbid, http_dir)
        return ([full_route] if full_route is not None else []), mb_cands, caa_cands
    return [], mb_cands, _fetch_caa_fronts(ctx, mbid, http_dir)


def _prefetch_mb_album(ctx: _FetchContext, hints: dict, http_dir: Path, max_mb_queries: int) -> tuple[list[dict], list[dict], list[dict]]:
    if max_mb_queries < 1:
        return [], [], []
    source_type, query, url = _build_mb_query(hints)
    resp = _throttled_get(ctx, url, http_dir, "mb_primary_search")
    rels = _extract_mb_releases(source_type, resp.get("data")) if resp.get("http_status") == 200 else None
    routes = [{"id": "mb-primary", "source": source_type, "required": True, "attempts": _ledger_attempts(query, resp, None if rels is None else len(rels))}]
    extra_routes, mb_cands, caa_cands = _resolve_mb_album_candidates(ctx, hints, http_dir, rels, max_mb_queries)
    return routes + extra_routes, mb_cands, caa_cands


def _resolve_mb_batch_item(
    ctx: _FetchContext,
    item: dict,
    batch_meta: dict[str, Any],
    max_mb_queries: int,
) -> tuple[list[dict], list[dict], list[dict]]:
    hints, paths = item["hints"], item["paths"]
    all_rels = batch_meta["all_rels"]
    matched = [r for r in all_rels if _match_batch_mb_release(hints, r)] if all_rels is not None else None
    if matched is not None:
        _atomic_write_json(paths.http_dir / "mb_batch_search.json", {"query": batch_meta["query"], "matched_releases": matched}, root=ctx.root)
    attempts = _ledger_attempts(batch_meta["query"], batch_meta["resp"], None if matched is None else len(matched), pages_complete=batch_meta["pages_complete"])
    routes = [{"id": "mb-primary", "source": "musicbrainz-release", "required": True, "attempts": attempts}]
    extra_routes, mb_cands, caa_cands = _resolve_mb_album_candidates(ctx, hints, paths.http_dir, matched, max_mb_queries)
    return routes + extra_routes, mb_cands, caa_cands


def _prefetch_mb_batch(
    ctx: _FetchContext,
    batch_items: list[dict],
    batch_http_dir: Path,
    batch_index: int,
    max_mb_queries: int,
) -> dict[str, tuple[list[dict], list[dict], list[dict]]]:
    query = " OR ".join(f"({_build_mb_release_clause(item['hints'])})" for item in batch_items)
    url = _MB_RELEASE_SEARCH_URL + urllib.parse.urlencode({"query": query, "fmt": "json", "limit": 100})
    resp = _throttled_get(ctx, url, batch_http_dir, f"mb_batch_{batch_index:02d}")
    resp_data = resp.get("data") if isinstance(resp.get("data"), dict) else None
    all_rels = _extract_mb_releases("musicbrainz-release", resp_data) if resp.get("http_status") == 200 else None
    total_count = resp_data.get("count") if resp_data else None
    batch_meta = {
        "query": query,
        "resp": resp,
        "all_rels": all_rels,
        "pages_complete": not (isinstance(total_count, int) and total_count > 100),
    }
    return {item["album_id"]: _resolve_mb_batch_item(ctx, item, batch_meta, max_mb_queries) for item in batch_items}


def _download_single_cover_url(ctx: _FetchContext, url: str, out_stem: Path, max_raw: int) -> dict | None:
    parsed = urllib.parse.urlsplit(url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in ("http", "https") or host in ctx.skip_hosts or host in ctx.blocked_hosts:
        return None
    req = urllib.request.Request(url, headers={"User-Agent": ctx.user_agent}, method="GET")
    try:
        st, _, body = ctx.http_opener(req, 20)
    except Exception:
        return None
    if st != 200 or not (100 < len(body) <= max_raw):
        return None
    out_path = out_stem.with_suffix(".png" if body.startswith(b"\x89PNG") else ".jpg")
    _ensure_safe_target(out_path, root=ctx.root)
    out_path.write_bytes(body)
    try:
        info = rules.inspect_cover(out_path)
    except rules.RuleError:
        out_path.unlink(missing_ok=True)
        return None
    fmt = (info.get("format") or "").upper()
    if not info.get("ok") or fmt not in ("JPEG", "JPG", "PNG"):
        out_path.unlink(missing_ok=True)
        return None
    return {
        "source_url": url,
        "path": out_path.relative_to(ctx.root).as_posix(),
        "width": info["width"],
        "height": info["height"],
        "bytes": len(body),
        "format": info["format"],
        "sha256": hashlib.sha256(body).hexdigest(),
    }


def _download_cover_image(ctx: _FetchContext, urls: list[str], out_stem: Path) -> dict | None:
    max_raw = MAX_FLAC_PICTURE_BLOCK_BYTES - 128
    for url in dict.fromkeys(urls):
        downloaded = _download_single_cover_url(ctx, url, out_stem, max_raw)
        if downloaded is not None:
            return downloaded
    return None


def _collect_local_cover_candidates(inspected: dict) -> list[dict]:
    matrix: list[dict] = []
    emb = _embedded_cover_summary(inspected.get("audio") or [])
    if emb is not None:
        matrix.append({"kind": "embedded", "width": emb["width"], "height": emb["height"], "bytes": emb["byte_length"], "format": emb["format"], "ratio_ok": emb["ratio_ok"], "sha256": emb["sha256"]})
    for img in inspected.get("images") or []:
        matrix.append({"kind": "local_sidecar", "path": img.get("image"), "width": img.get("width"), "height": img.get("height"), "format": img.get("format"), "ratio_ok": img.get("ok")})
    return matrix


def _fetch_online_cover_candidates(
    ctx: _FetchContext,
    paths: AlbumRunPaths,
    apple_cands: list[dict],
    caa_cands: list[dict],
) -> list[dict]:
    online: list[dict] = []
    art_url = apple_cands[0].get("artworkUrl100") if apple_cands else None
    if art_url:
        hi_urls = [re.sub(r"/\d+x\d+bb\.(?:jpg|png|webp)$", f"/{sz}", art_url) for sz in ("3000x3000bb.jpg", "1400x1400bb.jpg")]
        if dl := _download_cover_image(ctx, hi_urls, paths.evidence_dir / "apple_cover"):
            online.append({"kind": "apple_online", **dl})
    caa_urls = [c["image_url"] for c in caa_cands[:1] if c.get("image_url")]
    if caa_urls:
        if dl := _download_cover_image(ctx, caa_urls, paths.evidence_dir / "caa_cover"):
            online.append({"kind": "caa_online", **dl})
    return online


def _build_cover_matrix(
    ctx: _FetchContext,
    inspected: dict,
    paths: AlbumRunPaths,
    apple_cands: list[dict],
    caa_cands: list[dict],
    *,
    fetch_covers: bool,
) -> list[dict]:
    matrix = _collect_local_cover_candidates(inspected)
    if fetch_covers:
        matrix.extend(_fetch_online_cover_candidates(ctx, paths, apple_cands, caa_cands))
    return matrix


@dataclass(frozen=True)
class PrefetchOptions:
    album_ids: list[str] | None = None
    user_agent: str = DEFAULT_USER_AGENT
    max_mb_queries: int = 1
    mb_batch_size: int = 6
    countries: tuple[str, ...] = ("jp", "us")
    skip_hosts: tuple[str, ...] = ()
    fetch_covers: bool = True
    state_dirs: list[str] | None = None
    http_opener: Callable[[urllib.request.Request, int], tuple[int, dict[str, str], bytes]] | None = None
    sleep_fn: Callable[[float], None] = time.sleep


def _validate_prefetch_options(run_id: str, opts: PrefetchOptions) -> None:
    _validate_opaque_id(run_id, "run_id")
    if isinstance(opts.max_mb_queries, bool) or not isinstance(opts.max_mb_queries, int) or opts.max_mb_queries < 1:
        raise guard.GuardError("INVALID_MAX_MB_QUERIES", "", "--max-mb-queries must be a positive integer.")
    if isinstance(opts.mb_batch_size, bool) or not isinstance(opts.mb_batch_size, int) or opts.mb_batch_size < 1:
        raise guard.GuardError("INVALID_MB_BATCH_SIZE", "", "--mb-batch-size must be a positive integer.")


def _run_mb_prefetch_for_items(
    ctx: _FetchContext,
    items: list[dict],
    batch_http_dir: Path,
    opts: PrefetchOptions,
) -> dict[str, tuple[list[dict], list[dict], list[dict]]]:
    mb_map: dict[str, tuple[list[dict], list[dict], list[dict]]] = {}
    if opts.mb_batch_size > 1 and len(items) > 1:
        for b_idx, start in enumerate(range(0, len(items), opts.mb_batch_size), 1):
            chunk = items[start:start + opts.mb_batch_size]
            if len(chunk) > 1:
                mb_map.update(_prefetch_mb_batch(ctx, chunk, batch_http_dir, b_idx, opts.max_mb_queries))
            else:
                it = chunk[0]
                mb_map[it["album_id"]] = _prefetch_mb_album(ctx, it["hints"], it["paths"].http_dir, opts.max_mb_queries)
    else:
        for it in items:
            mb_map[it["album_id"]] = _prefetch_mb_album(ctx, it["hints"], it["paths"].http_dir, opts.max_mb_queries)
    return mb_map


def prefetch_online(
    root: Path,
    run_id: str,
    partition_data: dict,
    *,
    options: PrefetchOptions | None = None,
) -> dict:
    """Single-process host-paced dual-source metadata prefetch across all partitioned albums."""
    opts = options or PrefetchOptions()
    _validate_prefetch_options(run_id, opts)
    throttle_mod = _load_script_module("source-throttle.py")
    ledger_mod = _load_script_module("search-ledger.py")
    units = [u for u in _select_partition_units(partition_data, opts.album_ids) if u.get("counts", {}).get("audio_candidate", 0) > 0]
    state_rel = _state_root_rel(opts.state_dirs)
    run_dir = _ensure_safe_dir(root, (*guard.parts(state_rel), "runs", run_id), create=True)
    run_throttle = run_dir / "throttle-state.json"
    _ensure_safe_target(run_throttle, root=root)
    _ensure_safe_target(run_throttle.with_name(run_throttle.name + ".lock"), root=root)
    ctx = _FetchContext(
        root=root,
        throttle_mod=throttle_mod,
        throttle_state=run_throttle,
        user_agent=opts.user_agent,
        skip_hosts={h.lower().strip() for h in opts.skip_hosts if h.strip()},
        blocked_hosts=set(),
        http_opener=opts.http_opener or _default_http_open,
        sleep_fn=opts.sleep_fn,
    )

    items: list[dict] = []
    for unit in units:
        aid = unit["album_id"]
        paths = _album_paths(root, run_id, aid, opts.state_dirs)
        inspected = _load_or_run_inspect(root, unit, paths, opts.state_dirs)
        hints = _extract_album_hints(inspected, unit["unit_root"], is_single_file=bool(unit.get("is_single_file")), root=root)
        ctx.notes.clear()
        apple_routes, apple_cands = _prefetch_apple_album(ctx, hints, paths.http_dir, opts.countries)
        items.append({
            "album_id": aid, "unit": unit, "paths": paths, "inspected": inspected,
            "hints": hints, "apple_routes": apple_routes, "apple_cands": apple_cands,
            "notes": list(ctx.notes),
        })

    ctx.notes.clear()
    mb_map = _run_mb_prefetch_for_items(ctx, items, run_dir / "evidence" / "http", opts)
    mb_notes = list(ctx.notes)

    summaries = []
    for it in items:
        aid, paths, unit = it["album_id"], it["paths"], it["unit"]
        mb_routes, mb_cands, caa_cands = mb_map[aid]
        cover_candidates = _build_cover_matrix(ctx, it["inspected"], paths, it["apple_cands"], caa_cands, fetch_covers=opts.fetch_covers)
        ledger = {"routes": it["apple_routes"] + mb_routes}
        _atomic_write_json(paths.evidence_dir / "search-ledger.json", ledger, root=root)
        ledger_audit = ledger_mod.audit(ledger, require_dual_source=True)
        notes = it["notes"] + mb_notes
        summary = {
            "schema_version": 1,
            "album_id": aid,
            "unit_root": unit["unit_root"],
            "hints": it["hints"],
            "apple_candidates": it["apple_cands"],
            "musicbrainz_candidates": mb_cands,
            "caa_front_candidates": caa_cands,
            "cover_candidates": cover_candidates,
            "dual_source_complete": ledger_audit["coverage_complete"],
            "missing_sources": ledger_audit.get("missing_sources", []),
            "scheduling_notes": notes,
        }
        _atomic_write_json(paths.evidence_dir / "prefetch_summary.json", summary, root=root)
        summaries.append({
            "album_id": aid,
            "dual_source_complete": ledger_audit["coverage_complete"],
            "missing_sources": ledger_audit.get("missing_sources", []),
            "apple_hits": len(it["apple_cands"]),
            "mb_hits": len(mb_cands),
            "caa_fronts": len(caa_cands),
            "cover_candidates": len(cover_candidates),
            "scheduling_notes": notes,
            "summary_path": (paths.evidence_dir / "prefetch_summary.json").relative_to(root).as_posix(),
        })
    return {
        "schema_version": 1,
        "ok": True,
        "scope": "online_prefetch_only",
        "root": str(root),
        "run_id": run_id,
        "blocked_hosts": sorted(ctx.blocked_hosts),
        "albums": summaries,
    }


# ---------------------------------------------------------------------------
# Subcommand 3: stage-album (one-shot tag/cover write, guard validation, events)
# ---------------------------------------------------------------------------

def _validate_cover_for_staging(root: Path, cover_rel: str, has_flac: bool) -> dict:
    cover_file = _resolve_existing_path_inside_root(root, cover_rel)
    try:
        info = rules.inspect_cover(cover_file)
    except rules.RuleError as error:
        raise guard.GuardError("INVALID_COVER", cover_rel, str(error)) from error
    if not info.get("ok"):
        raise guard.GuardError("INVALID_COVER", cover_rel, f"Cover failed cover-info validation: {info.get('issues')}")
    fmt = (info.get("format") or "").upper()
    mime = "image/jpeg" if fmt in ("JPEG", "JPG") else "image/png" if fmt == "PNG" else None
    if mime is None:
        raise guard.GuardError("UNSUPPORTED_COVER_FORMAT", cover_rel, f"Embedded cover must be JPEG or PNG (got {fmt}).")
    raw = cover_file.read_bytes()
    block_size = FLAC_PICTURE_HEADER_FIXED_BYTES + len(mime.encode("ascii")) + len(raw)
    if has_flac and block_size > MAX_FLAC_PICTURE_BLOCK_BYTES:
        raise guard.GuardError(
            "COVER_EXCEEDS_FLAC_LIMIT",
            cover_rel,
            f"Cover picture block ({block_size} bytes) exceeds FLAC 16 MiB METADATA_BLOCK_PICTURE limit ({MAX_FLAC_PICTURE_BLOCK_BYTES} bytes).",
        )
    return {
        "path": cover_rel,
        "raw": raw,
        "mime": mime,
        "width": info["width"],
        "height": info["height"],
        "sha256": hashlib.sha256(raw).hexdigest(),
        "byte_length": len(raw),
    }


def _write_staged_vorbis_audio(staged_path: Path, tags: dict[str, list[str]], cover: dict | None) -> dict:
    from mutagen.flac import FLAC, Picture

    suffix = staged_path.suffix.lower()
    if suffix != ".flac":
        raise guard.GuardError("UNSUPPORTED_TAG_WRITER", staged_path.name, f"Direct tag writer supports .flac (got {suffix}); tag externally via kid3-cli and set skip_tag_write=true.")
    pre_sig = _flac_stream_signature(staged_path)
    audio = FLAC(str(staged_path))
    audio.clear()
    audio.clear_pictures()
    for key in sorted(tags):
        if tags[key]:
            audio[key] = list(tags[key])
    if cover is not None:
        pic = Picture()
        pic.type = 3
        pic.mime = cover["mime"]
        pic.desc = ""
        pic.width = cover["width"]
        pic.height = cover["height"]
        pic.depth = 24
        pic.data = cover["raw"]
        audio.add_picture(pic)
    audio.save()
    post_sig = _flac_stream_signature(staged_path)
    if pre_sig != post_sig:
        raise guard.GuardError("STREAMINFO_MUTATED", staged_path.name, f"FLAC STREAMINFO changed after tagging: {pre_sig} != {post_sig}")
    return post_sig


@dataclass(frozen=True)
class _EventSpec:
    run_id: str
    album_id: str
    sequence: int
    phase: str
    status: str | None
    match_status: str
    expected_files: list[dict]
    removed_paths: list[str]
    details: dict


def _write_immutable_event(root: Path, paths: AlbumRunPaths, spec: _EventSpec) -> str:
    ev_path = paths.events_dir / f"{spec.sequence:06d}.json"
    if ev_path.exists():
        raise guard.GuardError("EVENT_EXISTS", ev_path.relative_to(root).as_posix(), "Refusing to overwrite immutable event snapshot.")
    payload = {
        "schema_version": 1,
        "root": str(root),
        "run_id": spec.run_id,
        "album_id": spec.album_id,
        "sequence": spec.sequence,
        "skill_version": guard.skill_version(),
        "phase": spec.phase,
        "status": spec.status,
        "match_status": spec.match_status,
        "expected_files": spec.expected_files,
        "removed_paths": spec.removed_paths,
        "details": spec.details,
    }
    _atomic_write_json(ev_path, payload, root=root)
    rel = ev_path.relative_to(root).as_posix()
    _append_jsonl(
        paths.album_dir / "operations.jsonl",
        {"timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "sequence": spec.sequence, "phase": spec.phase, "status": spec.status, "match_status": spec.match_status, "event_path": rel},
        root=root,
    )
    return rel


def _load_prep_lookup(root: Path, paths: AlbumRunPaths) -> tuple[dict[str, dict], dict[str, dict]]:
    prep = _read_regular_json_inside_root(root, paths.evidence_dir / "audio_prep.json")
    if not isinstance(prep, dict):
        return {}, {}
    by_staged: dict[str, dict] = {}
    by_img_src: dict[str, dict] = {}
    for tr in prep.get("tracks", []):
        if tr.get("staged"):
            by_staged[tr["staged"]] = tr
    for ci in prep.get("cue_images", []):
        if ci.get("source"):
            by_img_src[ci["source"]] = ci
        for tr in ci.get("tracks", []):
            if tr.get("staged"):
                by_staged[tr["staged"]] = tr
    return by_staged, by_img_src


def _validate_stage_plan_header(plan: dict, state_dirs: list[str] | None) -> None:
    req = {"schema_version", "unit_root", "match_status", "online_metadata_verified", "online_cover_verified", "cover_source", "tracks"}
    if not isinstance(plan, dict) or not req <= set(plan) or plan.get("schema_version") != 1:
        raise guard.GuardError("INVALID_STAGE_PLAN", "", "Plan must match stage-album schema_version 1.")
    if plan["match_status"] not in rules.read_vocabulary().match:
        raise guard.GuardError("INVALID_STAGE_PLAN", str(plan["match_status"]), "match_status must be a valid vocabulary.match value.")
    if plan["cover_source"] not in guard.COVER_SOURCES:
        raise guard.GuardError("INVALID_STAGE_PLAN", str(plan["cover_source"]), "cover_source must be a valid cover source.")
    tracks = plan["tracks"]
    if not isinstance(tracks, list) or not tracks:
        raise guard.GuardError("INVALID_STAGE_PLAN", "", "Plan tracks must be a nonempty list.")
    seen_staged: set[str] = set()
    for tr in tracks:
        if not isinstance(tr, dict) or not tr.get("source") or not tr.get("staged"):
            raise guard.GuardError("INVALID_STAGE_PLAN", "", "Each track requires source and staged paths.")
        guard.reject_state_path(tr["source"], state_dirs)
        key = guard.collision_key(tr["staged"])
        if key in seen_staged:
            raise guard.GuardError("DUPLICATE_STAGED_TRACK", tr["staged"], "Plan references the same staged path more than once.")
        seen_staged.add(key)


def _stage_single_track(
    root: Path,
    paths: AlbumRunPaths,
    tr: dict,
    cover: dict | None,
    prep_lookup: tuple[dict[str, dict], dict[str, dict]],
) -> tuple[dict, dict, str]:
    prep_by_staged, prep_by_img = prep_lookup
    src_sha = guard.fingerprint(guard.source_path(root, tr["source"]))
    staged_path = _resolve_staging_target(root, paths, tr["staged"])
    stream_sig = None if tr.get("skip_tag_write") else _write_staged_vorbis_audio(staged_path, tr["tags"], cover)
    if stream_sig is None and staged_path.suffix.lower() == ".flac":
        stream_sig = _flac_stream_signature(staged_path)
    prep_meta = prep_by_staged.get(tr["staged"], {})
    img_meta = prep_by_img.get(tr["source"], {})
    cover_sha = cover["sha256"] if cover else None
    record = {
        "source": tr["source"],
        "source_sha256": src_sha,
        "staged": tr["staged"],
        "staged_sha256": guard.fingerprint(staged_path),
        "kind": tr.get("kind", "album"),
        "tags": tr["tags"],
        "omissions": tr.get("omissions") or {},
        "stream": stream_sig,
        "pcm_sha256": prep_meta.get("pcm_sha256") or img_meta.get("pcm_sha256"),
        "pcm_bytes": prep_meta.get("pcm_bytes") or img_meta.get("pcm_bytes"),
        "bits_per_sample": stream_sig["bits_per_sample"] if stream_sig else None,
        "cover_sha256": cover_sha,
    }
    rb_item = {
        "audio": staged_path.relative_to(paths.staging_dir).as_posix(),
        "kind": record["kind"],
        "expected_tags": tr["tags"],
        "omissions": record["omissions"],
        "require_cover": cover is not None,
    }
    if cover_sha is not None:
        rb_item["expected_cover_sha256"] = cover_sha
    return record, rb_item, src_sha


def _stage_write_tracks(
    root: Path,
    paths: AlbumRunPaths,
    plan: dict,
    cover: dict | None,
) -> tuple[list[dict], list[dict], dict[str, str]]:
    prep_lookup = _load_prep_lookup(root, paths)
    track_records, rb_items, source_hashes = [], [], {}
    for tr in plan["tracks"]:
        record, rb_item, src_sha = _stage_single_track(root, paths, tr, cover, prep_lookup)
        source_hashes[tr["source"]] = src_sha
        track_records.append(record)
        rb_items.append(rb_item)
    return track_records, rb_items, source_hashes


def _stage_validate_paths_and_sidecars(
    root: Path,
    paths: AlbumRunPaths,
    album_id: str,
    plan: dict,
    track_records: list[dict],
    state_dirs: list[str] | None,
) -> tuple[bool, bool | None, list[dict]]:
    blockers = list(plan.get("blockers") or [])
    render_req = {
        "tracks": [
            {
                "source": tr["source"],
                "source_sha256": tr["source_sha256"],
                "kind": tr["kind"],
                "tags": tr["tags"],
                "extension": Path(tr["staged"]).suffix.lower(),
                "operation": "create",
                "omissions": tr["omissions"],
            }
            for tr in track_records
        ]
    }
    paths_ok = False
    try:
        rendered = guard.render_paths(root, render_req, state_dirs)
        _atomic_write_json(paths.evidence_dir / "render_paths.json", rendered, root=root)
        for tr, entry in zip(track_records, rendered["entries"]):
            tr["target"] = entry["target"]
        checked = guard.check_paths(root, rendered, state_dirs)
        _atomic_write_json(paths.evidence_dir / "check_paths.json", checked, root=root)
        paths_ok = checked["ok"]
        if not paths_ok:
            blockers.extend(checked["issues"])
    except (guard.GuardError, rules.RuleError) as error:
        issue = error.issue
        _atomic_write_json(paths.evidence_dir / "render_paths.json", {"schema_version": 1, "ok": False, "issues": [issue]}, root=root)
        for tr in track_records:
            tr["target"] = None
        blockers.append(issue)

    sidecars = plan.get("sidecars") or []
    sidecars_ok = None
    if sidecars:
        sc_plan = {
            "schema_version": 1,
            "album_id": album_id,
            "online_metadata_verified": bool(plan["online_metadata_verified"]),
            "online_cover_verified": bool(plan["online_cover_verified"]),
            "cover_source": plan["cover_source"],
            "entries": sidecars,
        }
        _atomic_write_json(paths.evidence_dir / "sidecar_plan.json", sc_plan, root=root)
        sc_res = guard.check_sidecars(root, sc_plan, state_dirs)
        sidecars_ok = sc_res["ok"]
        if not sidecars_ok:
            blockers.extend(sc_res["issues"])
    return paths_ok, sidecars_ok, blockers


@dataclass(frozen=True)
class _HandoffContext:
    run_id: str
    album_id: str
    plan: dict
    cover: dict | None
    track_records: list[dict]
    checks: dict[str, Any]
    events: list[str]
    blockers: list[dict]


def _build_worker_handoff(root: Path, paths: AlbumRunPaths, ctx: _HandoffContext) -> dict:
    plan = ctx.plan
    cover = ctx.cover
    return {
        "schema_version": 1,
        "run_id": ctx.run_id,
        "album_id": ctx.album_id,
        "unit_root": plan["unit_root"],
        "match_status": plan["match_status"],
        "online_metadata_verified": bool(plan["online_metadata_verified"]),
        "online_cover_verified": bool(plan["online_cover_verified"]),
        "cover_source": plan["cover_source"],
        "cover_sha256": cover["sha256"] if cover else None,
        "cover_details": plan.get("cover_details") or ({k: cover[k] for k in ("path", "mime", "width", "height", "byte_length", "sha256")} if cover else None),
        "sources_used": plan.get("sources_used") or [],
        "split_from_images": bool(plan.get("split_from_images")),
        "original_audio_files": plan.get("original_audio_files") or [],
        "tracks": ctx.track_records,
        "sidecar_plan": (paths.evidence_dir / "sidecar_plan.json").relative_to(root).as_posix() if plan.get("sidecars") else None,
        "preserved_in_place_files": plan.get("preserved_in_place_files") or [],
        "search_ledger_ok": ctx.checks["ledger_ok"],
        "check_tags_ok": True,
        "check_readback_ok": True,
        "check_paths_ok": ctx.checks["paths_ok"],
        "check_sidecars_ok": ctx.checks["sidecars_ok"],
        "events": ctx.events,
        "blockers": ctx.blockers,
    }


def _ensure_cover_for_plan(root: Path, plan: dict, has_flac: bool) -> dict | None:
    if plan.get("cover_path"):
        return _validate_cover_for_staging(root, plan["cover_path"], has_flac)
    if plan["cover_source"] != "missing":
        raise guard.GuardError("MISSING_COVER_PATH", "", "cover_path is required unless cover_source is 'missing'.")
    return None


def _audit_existing_search_ledger(root: Path, paths: AlbumRunPaths) -> bool | None:
    ledger = _read_regular_json_inside_root(root, paths.evidence_dir / "search-ledger.json")
    if ledger is None:
        return None
    ledger_mod = _load_script_module("search-ledger.py")
    return ledger_mod.audit(ledger, require_dual_source=True)["coverage_complete"]


def _read_run_album_sequences(root: Path, state_segs: tuple[str, ...], run_name: str, album_id: str) -> list[int]:
    events_segs = (*state_segs, "runs", run_name, "albums", album_id, "events")
    events_dir = root.joinpath(*events_segs)
    if not events_dir.exists():
        return []
    _ensure_safe_dir(root, events_segs, create=False)
    found: list[int] = []
    for ev_file in sorted(events_dir.iterdir(), key=lambda p: p.name):
        if ev_file.suffix != ".json":
            continue
        data = _read_regular_json_inside_root(root, ev_file)
        seq = data.get("sequence") if isinstance(data, dict) else None
        if type(seq) is not int or seq < 1:
            raise guard.GuardError("INVALID_HISTORY", ev_file.relative_to(root).as_posix(), "Existing event has invalid sequence.")
        found.append(seq)
    return found


def _read_album_event_sequences(root: Path, state_rel: str, album_id: str) -> list[int]:
    state_segs = guard.parts(state_rel)
    runs_dir = root.joinpath(*state_segs, "runs")
    if not runs_dir.exists():
        return []
    _ensure_safe_dir(root, (*state_segs, "runs"), create=False)
    sequences: list[int] = []
    for run_entry in sorted(runs_dir.iterdir(), key=lambda p: p.name):
        if run_entry.is_symlink() or not run_entry.is_dir():
            continue
        sequences.extend(_read_run_album_sequences(root, state_segs, run_entry.name, album_id))
    return sequences


def _next_event_sequences(root: Path, paths: AlbumRunPaths, album_id: str, state_dirs: list[str] | None) -> tuple[int, int]:
    state_roots = [s for s in (state_dirs or [guard.DEFAULT_STATE_DIR])]
    sequences: list[int] = []
    for raw_state in state_roots:
        sequences.extend(_read_album_event_sequences(root, "/".join(guard.parts(raw_state)), album_id))
    if len(sequences) != len(set(sequences)):
        raise guard.GuardError("DUPLICATE_SEQUENCE", album_id, "Existing history contains duplicate event sequence numbers.")
    max_seq = max(sequences, default=0)
    seq1, seq2 = max_seq + 1, max_seq + 2
    for seq in (seq1, seq2):
        ev_path = paths.events_dir / f"{seq:06d}.json"
        if ev_path.exists():
            raise guard.GuardError("EVENT_EXISTS", ev_path.relative_to(root).as_posix(), "Refusing to overwrite immutable event snapshot.")
    return seq1, seq2


def _verify_preserved_hashes(root: Path, plan: dict, state_dirs: list[str] | None) -> dict[str, str]:
    verified: dict[str, str] = {}
    for item in plan.get("preserved_in_place_files") or []:
        rel = item["path"]
        guard.reject_state_path(rel, state_dirs)
        actual = guard.fingerprint(guard.source_path(root, rel))
        if actual != item["sha256"].lower():
            raise guard.GuardError("PRESERVED_HASH_MISMATCH", rel, f"Declared sha256 does not match file on disk ({actual}).")
        verified[rel] = actual
    return verified


def stage_album(
    root: Path,
    run_id: str,
    album_id: str,
    plan: dict,
    *,
    state_dirs: list[str] | None = None,
) -> dict:
    """Deterministically tag, embed cover, run all readback/path/sidecar guards, and emit immutable events."""
    _validate_stage_plan_header(plan, state_dirs)
    paths = _album_paths(root, run_id, album_id, state_dirs)
    seq1, seq2 = _next_event_sequences(root, paths, album_id, state_dirs)
    preserved_hashes = _verify_preserved_hashes(root, plan, state_dirs)
    tag_issues = [
        iss
        for tr in plan["tracks"]
        for iss in rules.check_tags(tr["tags"], tr.get("kind", "album"), omissions=tr.get("omissions"))["issues"]
    ]
    if tag_issues:
        return {"schema_version": 1, "ok": False, "album_id": album_id, "stage": "check_tags", "issues": tag_issues}

    has_flac = any(Path(tr["staged"]).suffix.lower() == ".flac" for tr in plan["tracks"])
    cover = _ensure_cover_for_plan(root, plan, has_flac)
    track_records, rb_items, source_hashes = _stage_write_tracks(root, paths, plan, cover)
    rb_res = guard.check_readback_batch(paths.staging_dir, {"items": rb_items}, quiet_ok=True)
    if not rb_res["ok"]:
        return {"schema_version": 1, "ok": False, "album_id": album_id, "stage": "check_readback", "readback": rb_res}

    paths_ok, sidecars_ok, blockers = _stage_validate_paths_and_sidecars(root, paths, album_id, plan, track_records, state_dirs)
    if plan["cover_source"] == "missing" and has_flac and not any(b.get("code") == "COVER_MISSING" for b in blockers):
        blockers.append({"code": "COVER_MISSING", "path": plan["unit_root"], "detail": "FLAC album has no verified front cover; review required before destructive cleanup."})
    ledger_ok = _audit_existing_search_ledger(root, paths)

    for sc in plan.get("sidecars") or []:
        source_hashes[sc["path"]] = sc["sha256"].lower()
    source_hashes.update(preserved_hashes)
    source_expected = [{"path": p, "sha256": sha, "role": "source"} for p, sha in sorted(source_hashes.items())]
    staging_expected = [{"path": tr["staged"], "sha256": tr["staged_sha256"], "role": "staging"} for tr in track_records]
    ev1 = _write_immutable_event(
        root, paths,
        _EventSpec(run_id, album_id, seq1, "PLANNED", None, plan["match_status"], source_expected, [], {"unit_root": plan["unit_root"]}),
    )
    ev2_status = "REVIEW_REQUIRED" if blockers else None
    ev2 = _write_immutable_event(
        root, paths,
        _EventSpec(
            run_id, album_id, seq2, "VERIFIED", ev2_status, plan["match_status"],
            source_expected + staging_expected, [],
            {"check_tags_ok": True, "check_readback_ok": True, "check_paths_ok": paths_ok, "check_sidecars_ok": sidecars_ok, "blockers": blockers},
        ),
    )
    handoff = _build_worker_handoff(
        root, paths,
        _HandoffContext(
            run_id=run_id, album_id=album_id, plan=plan, cover=cover, track_records=track_records,
            checks={"ledger_ok": ledger_ok, "paths_ok": paths_ok, "sidecars_ok": sidecars_ok},
            events=[ev1, ev2], blockers=blockers,
        ),
    )
    handoff_path = paths.evidence_dir / "worker_handoff.json"
    _atomic_write_json(handoff_path, handoff, root=root)
    return {
        "schema_version": 1,
        "ok": not blockers,
        "scope": "album_staging_only",
        "album_id": album_id,
        "status": ev2_status or "VERIFIED",
        "tracks_staged": len(track_records),
        "cover_sha256": cover["sha256"] if cover else None,
        "check_paths_ok": paths_ok,
        "check_sidecars_ok": sidecars_ok,
        "search_ledger_ok": ledger_ok,
        "events": [ev1, ev2],
        "handoff_path": handoff_path.relative_to(root).as_posix(),
        "blockers": blockers,
    }


def pipeline_schema(command: str | None = None) -> dict:
    if command is not None:
        if command not in PIPELINE_SCHEMAS:
            raise guard.GuardError("UNKNOWN_COMMAND", command, f"Unknown album_pipeline command: {command}")
        return {"ok": True, "schema_version": 1, "command": command, "schema": PIPELINE_SCHEMAS[command]}
    return {"ok": True, "schema_version": 1, "script": "album_pipeline.py", "commands": PIPELINE_SCHEMAS}


def _add_common_flags(sub: argparse.ArgumentParser) -> None:
    sub.add_argument("--state-dir", action="append", help="Override protected state directory (default: .musagetes).")
    sub.add_argument("--compact", action="store_true", help="Emit compact single-line JSON.")
    sub.add_argument("--output", type=Path, default=None, help="Atomically write full JSON output to file.")


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--schema", action="store_true", help="Print machine-readable schema and exit.")
    sub = parser.add_subparsers(dest="command")

    p_prep = sub.add_parser("prepare-audio")
    p_prep.add_argument("--root", required=True)
    p_prep.add_argument("--run-id", required=True)
    p_prep.add_argument("--partition", required=True)
    p_prep.add_argument("--album-id", action="append")
    p_prep.add_argument("--jobs", type=int, default=None)
    _add_common_flags(p_prep)

    p_pre = sub.add_parser("prefetch-online")
    p_pre.add_argument("--root", required=True)
    p_pre.add_argument("--run-id", required=True)
    p_pre.add_argument("--partition", required=True)
    p_pre.add_argument("--album-id", action="append")
    p_pre.add_argument("--user-agent", default=DEFAULT_USER_AGENT)
    p_pre.add_argument("--max-mb-queries", type=int, default=1)
    p_pre.add_argument("--mb-batch-size", type=int, default=6)
    p_pre.add_argument("--countries", default="jp,us")
    p_pre.add_argument("--skip-host", action="append", default=[])
    p_pre.add_argument("--no-fetch-covers", action="store_true")
    _add_common_flags(p_pre)

    p_draft = sub.add_parser("draft-plan")
    p_draft.add_argument("--root", required=True)
    p_draft.add_argument("--run-id", required=True)
    p_draft.add_argument("--partition", required=True)
    p_draft.add_argument("--album-id", action="append")
    _add_common_flags(p_draft)

    p_stage = sub.add_parser("stage-album")
    p_stage.add_argument("--root", required=True)
    p_stage.add_argument("--run-id", required=True)
    p_stage.add_argument("--album-id", required=True)
    p_stage.add_argument("--plan", required=True)
    _add_common_flags(p_stage)

    p_pub = sub.add_parser("publish-batch")
    p_pub.add_argument("--root", required=True)
    p_pub.add_argument("--run-id", required=True)
    p_pub.add_argument("--partition", required=True)
    p_pub.add_argument("--album-id", action="append")
    p_pub.add_argument("--jobs", type=int, default=None)
    p_pub.add_argument("--original-policy", default="delete-after-verification")
    p_pub.add_argument("--confirm-publish", action="store_true")
    _add_common_flags(p_pub)

    p_schema = sub.add_parser("schema")
    p_schema.add_argument("target", nargs="?")
    return parser


def _emit_output(result: dict, *, compact: bool, output: Path | None) -> None:
    if output is not None:
        written = _atomic_write_json(output, result, compact=compact)
        summary = {"ok": result.get("ok"), "output": str(output), "bytes": written}
        print(json.dumps(summary, ensure_ascii=False, separators=(",", ":") if compact else None))
    elif compact:
        print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
    else:
        print(json.dumps(result, ensure_ascii=False, indent=2))


def _dispatch_command(args: argparse.Namespace, root: Path) -> dict:
    if args.command == "prepare-audio":
        return prepare_audio(root, args.run_id, _read_json_arg(args.partition), album_ids=args.album_id, jobs=args.jobs, state_dirs=args.state_dir)
    if args.command == "prefetch-online":
        countries = tuple(c.strip().lower() for c in args.countries.split(",") if c.strip()) or ("jp", "us")
        return prefetch_online(
            root, args.run_id, _read_json_arg(args.partition),
            options=PrefetchOptions(
                album_ids=args.album_id,
                user_agent=args.user_agent,
                max_mb_queries=args.max_mb_queries,
                mb_batch_size=args.mb_batch_size,
                countries=countries,
                skip_hosts=tuple(args.skip_host),
                fetch_covers=not args.no_fetch_covers,
                state_dirs=args.state_dir,
            ),
        )
    if args.command == "draft-plan":
        import pipeline_publish

        return pipeline_publish.draft_plan(root, args.run_id, _read_json_arg(args.partition), album_ids=args.album_id, state_dirs=args.state_dir)
    if args.command == "publish-batch":
        import pipeline_publish

        return pipeline_publish.publish_batch(
            root, args.run_id, _read_json_arg(args.partition),
            options=pipeline_publish.PublishOptions(
                album_ids=args.album_id,
                jobs=args.jobs,
                original_policy=args.original_policy,
                confirm_publish=args.confirm_publish,
                state_dirs=args.state_dir,
            ),
        )
    return stage_album(root, args.run_id, args.album_id, _read_json_arg(args.plan), state_dirs=args.state_dir)


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    if args.schema:
        _emit_output(pipeline_schema(), compact=False, output=None)
        return 0
    if not args.command:
        parser.error("Expected a subcommand or --schema.")
    try:
        if args.command == "schema":
            _emit_output(pipeline_schema(args.target), compact=False, output=None)
            return 0
        root = guard.root_path(args.root)
        res = _dispatch_command(args, root)
        _emit_output(res, compact=args.compact, output=args.output)
        return 0 if res.get("ok") else 1
    except (OSError, ValueError, guard.GuardError, rules.RuleError) as error:
        code = error.issue["code"] if isinstance(error, (guard.GuardError, rules.RuleError)) else "PIPELINE_ERROR"
        _emit_output({"ok": False, "error": code, "detail": str(error)}, compact=False, output=None)
        return 2


if __name__ == "__main__":
    sys.exit(main())
