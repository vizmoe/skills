#!/usr/bin/env python3
"""Deterministic draft-plan generation and gated coordinator batch publishing for Musagetes.

Imported lazily by album_pipeline.py. Never modifies original library files unless
publish-batch is invoked with explicit --confirm-publish after all preflight gates pass.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import contextlib
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import sys
import tempfile
from typing import Any

sys.dont_write_bytecode = True

import album_pipeline as ap
import library_guard as guard
import music_rules as rules

_POLICY_DELETE = "delete-after-verification"

ISO_COUNTRY_NAMES: dict[str, str] = {
    "JP": "Japan",
    "US": "United States",
    "GB": "United Kingdom",
    "UK": "United Kingdom",
    "DE": "Germany",
    "FR": "France",
    "RU": "Russia",
    "KR": "South Korea",
    "CN": "China",
    "TW": "Taiwan",
    "HK": "Hong Kong",
    "CA": "Canada",
    "AU": "Australia",
    "XE": "Europe",
    "XW": "Worldwide",
}
APPLE_SUFFIX_RE = re.compile(r"\s+-\s+(?:EP|Single)\s*$", re.IGNORECASE)
FRACTION_RE = re.compile(r"^(\d+)\s*/\s*(\d+)$")


# ---------------------------------------------------------------------------
# Subcommand: draft-plan (deterministic pre-filled album_plan + worker_brief)
# ---------------------------------------------------------------------------

def _normalize_number_pair(
    cleaned: dict[str, list[str]],
    num_key: str,
    tot_key: str,
    default_num: int,
    default_tot: int,
) -> None:
    raw_num = (cleaned.get(num_key) or [""])[0].strip()
    raw_tot = (cleaned.get(tot_key) or [""])[0].strip()
    if m := FRACTION_RE.match(raw_num):
        num_val, tot_val = int(m.group(1)), int(m.group(2))
    else:
        num_val = int(raw_num) if raw_num.isdigit() and int(raw_num) > 0 else default_num
        tot_val = int(raw_tot) if raw_tot.isdigit() and int(raw_tot) > 0 else default_tot
    cleaned[num_key] = [f"{num_val:02d}"]
    cleaned[tot_key] = [f"{max(tot_val, num_val):02d}"]


def _extract_track_isrc(raw_upper: dict[str, list[str]], track_idx: int, cue_isrcs: dict[str, str]) -> str | None:
    for key in ("ISRC", ap.MORA_ISRC_UUID):
        for val in raw_upper.get(key) or []:
            code = val.strip().replace("-", "").upper()
            if len(code) == 12 and code.isalnum():
                return code
    return cue_isrcs.get(str(track_idx))


def _apply_mb_label_defaults(mb0: dict, defaults: dict[str, list[str]]) -> None:
    for li in mb0.get("label_info") or []:
        catno = (li.get("catalog-number") or "").strip()
        if catno and "CATALOGNUMBER" not in defaults:
            defaults["CATALOGNUMBER"] = [catno]
        lbl = ((li.get("label") or {}).get("name") or "").strip()
        if lbl and "LABEL" not in defaults:
            defaults["LABEL"] = [lbl]


def _album_prefetch_defaults(prefetch: dict | None, hints: dict) -> dict[str, list[str]]:
    defaults: dict[str, list[str]] = {}
    if not isinstance(prefetch, dict):
        return defaults
    mb0 = (prefetch.get("musicbrainz_candidates") or [{}])[0]
    ap0 = (prefetch.get("apple_candidates") or [{}])[0]
    date_val = (mb0.get("date") or "").strip() or (ap0.get("releaseDate") or "")[:10].strip()
    if date_val:
        defaults["DATE"] = [date_val]
    cc = (mb0.get("country") or "").strip().upper()
    if cc in ISO_COUNTRY_NAMES:
        defaults["COUNTRY"] = [ISO_COUNTRY_NAMES[cc]]
    bc = str(mb0.get("barcode") or hints.get("upc") or "").strip()
    if bc:
        defaults["UPC"] = [bc]
    _apply_mb_label_defaults(mb0, defaults)
    return defaults


def _map_allowed_tags(
    raw_upper: dict[str, list[str]],
    allowed: frozenset[str],
    aliases: dict[str, str],
) -> dict[str, list[str]]:
    cleaned: dict[str, list[str]] = {}
    for key, vals in raw_upper.items():
        if not vals:
            continue
        target = key if key in allowed else aliases.get(key)
        if target and target in allowed and target not in cleaned:
            cleaned[target] = list(vals)
    return cleaned


def _clean_track_tags(
    raw_tags: dict[str, list[str]],
    *,
    track_idx: int,
    total_tracks: int,
    disc_num: int,
    disc_total: int,
    ctx: dict[str, Any],
) -> dict[str, list[str]]:
    raw_upper = {k.upper(): [str(v).strip() for v in vals if str(v).strip()] for k, vals in raw_tags.items()}
    cleaned = _map_allowed_tags(raw_upper, ctx["allowed"], ctx["aliases"])
    if "ALBUM" in cleaned:
        cleaned["ALBUM"] = [APPLE_SUFFIX_RE.sub("", v) or v for v in cleaned["ALBUM"]]
    if "ALBUMARTIST" not in cleaned and cleaned.get("ARTIST"):
        cleaned["ALBUMARTIST"] = list(cleaned["ARTIST"])
    isrc = _extract_track_isrc(raw_upper, track_idx, ctx["cue_isrcs"])
    if isrc and "ISRC" not in cleaned:
        cleaned["ISRC"] = [isrc]
    for key, vals in ctx["defaults"].items():
        cleaned.setdefault(key, list(vals))
    _normalize_number_pair(cleaned, "TRACKNUMBER", "TRACKTOTAL", track_idx, total_tracks)
    _normalize_number_pair(cleaned, "DISCNUMBER", "DISCTOTAL", disc_num, disc_total)
    return dict(sorted(cleaned.items()))


def _disc_cue_isrcs(tag_ctx: dict[str, Any], source_rel: str, disc_total: int) -> dict[str, str]:
    per_source = (tag_ctx.get("cue_isrcs_by_source") or {}).get(source_rel)
    if per_source is not None:
        return per_source
    return tag_ctx["cue_isrcs"] if disc_total == 1 else {}


def _draft_split_tracks(
    audio_by_path: dict[str, dict],
    cue_images: list[dict],
    tag_ctx: dict[str, Any],
) -> tuple[list[dict], list[dict]]:
    disc_total = max(1, len(cue_images))
    draft_tracks: list[dict] = []
    for ci in cue_images:
        ci_tracks = ci.get("tracks") or []
        disc_num = int(ci.get("disc_number") or 1)
        raw_tags = (audio_by_path.get(ci["source"]) or {}).get("tags") or {}
        disc_ctx = {**tag_ctx, "cue_isrcs": _disc_cue_isrcs(tag_ctx, ci["source"], disc_total)}
        for tr in ci_tracks:
            idx = int(tr.get("track_number") or 1)
            tags = _clean_track_tags(
                raw_tags, track_idx=idx, total_tracks=len(ci_tracks),
                disc_num=disc_num, disc_total=disc_total, ctx=disc_ctx,
            )
            draft_tracks.append({"source": tr["source"], "staged": tr["staged"], "kind": "album", "tags": tags, "omissions": {}})
    orig_audio = [
        {"disc_number": ci.get("disc_number", 1), "path": ci["source"], "sha256": ci["source_sha256"], "pcm_sha256": ci.get("pcm_sha256"), "pcm_bytes": ci.get("pcm_bytes")}
        for ci in cue_images
    ]
    return draft_tracks, orig_audio


def _draft_standalone_tracks(
    audio_by_path: dict[str, dict],
    staged_tracks: list[dict],
    is_single_file: bool,
    tag_ctx: dict[str, Any],
) -> list[dict]:
    has_album = any((audio_by_path.get(t["source"]) or {}).get("tags", {}).get("ALBUM") for t in staged_tracks)
    kind = "singleton" if is_single_file and not has_album else "album"
    total = len(staged_tracks)
    draft_tracks: list[dict] = []
    for idx, tr in enumerate(staged_tracks, 1):
        raw_tags = (audio_by_path.get(tr["source"]) or {}).get("tags") or {}
        tags = _clean_track_tags(raw_tags, track_idx=idx, total_tracks=total, disc_num=1, disc_total=1, ctx=tag_ctx)
        if kind == "singleton":
            for album_key in ("ALBUM", "ALBUMARTIST", "TRACKNUMBER", "TRACKTOTAL", "DISCNUMBER", "DISCTOTAL"):
                tags.pop(album_key, None)
        draft_tracks.append({"source": tr["source"], "staged": tr["staged"], "kind": kind, "tags": tags, "omissions": {}})
    return draft_tracks


def _draft_tracks_from_prep(
    inspected: dict,
    prep: dict,
    unit: dict,
    tag_ctx: dict[str, Any],
) -> tuple[list[dict], list[dict], bool]:
    audio_by_path = {a["audio"]: a for a in inspected.get("audio") or []}
    if prep.get("split_from_images"):
        cue_images = [ci for ci in prep.get("cue_images") or [] if ci.get("ok")]
        tracks, orig_audio = _draft_split_tracks(audio_by_path, cue_images, tag_ctx)
        return tracks, orig_audio, True
    staged_tracks = [t for t in prep.get("tracks") or [] if t.get("ok")]
    tracks = _draft_standalone_tracks(audio_by_path, staged_tracks, bool(unit.get("is_single_file")), tag_ctx)
    return tracks, [], False


def _choose_provisional_cover(prefetch: dict | None) -> tuple[str | None, str]:
    if not isinstance(prefetch, dict):
        return None, "missing"
    online = [
        c for c in (prefetch.get("cover_candidates") or [])
        if c.get("kind") in ("apple_online", "caa_online") and c.get("path")
    ]
    if not online:
        return None, "missing"
    best = max(online, key=lambda c: (int(c.get("width") or 0) * int(c.get("height") or 0), int(c.get("bytes") or 0)))
    return best["path"], "online"


def _draft_sidecars(root: Path, unit: dict, audio_sources: set[str]) -> list[dict]:
    sidecars: list[dict] = []
    for rel in sorted(unit.get("files") or []):
        if rel in audio_sources:
            continue
        sidecars.append({"path": rel, "sha256": guard.fingerprint(guard.source_path(root, rel)), "action": "preserve"})
    return sidecars


def _build_worker_brief(
    root: Path,
    run_id: str,
    unit: dict,
    paths: ap.AlbumRunPaths,
    policy_ctx: dict[str, Any],
    prefetch: dict | None,
    tag_issues: list[dict],
) -> dict:
    aid = unit["album_id"]
    draft_rel = (paths.evidence_dir / "draft_plan.json").relative_to(root).as_posix()
    plan_target = (paths.evidence_dir / "album_plan.json").relative_to(root).as_posix()
    return {
        "schema_version": 1,
        "album_id": aid,
        "unit_root": unit["unit_root"],
        "dual_source_complete": bool((prefetch or {}).get("dual_source_complete")),
        "needs_visual_cover_verification": True,
        "stale_sidecar_cues": unit.get("stale_sidecar_cues") or [],
        "allowed_tags": sorted(policy_ctx["allowed"]),
        "valid_match_statuses": sorted(policy_ctx["match_statuses"]),
        "valid_cover_sources": sorted(guard.COVER_SOURCES),
        "draft_plan_path": draft_rel,
        "draft_tag_issue_count": len(tag_issues),
        "draft_tag_issues": tag_issues[:25],
        "cover_candidates": (prefetch or {}).get("cover_candidates") or [],
        "apple_candidates": (prefetch or {}).get("apple_candidates") or [],
        "musicbrainz_candidates": (prefetch or {}).get("musicbrainz_candidates") or [],
        "stage_command": (
            f"python3 <skill-directory>/scripts/album_pipeline.py stage-album "
            f"--root {shlex.quote(str(root))} --run-id {shlex.quote(run_id)} "
            f"--album-id {shlex.quote(aid)} --plan {shlex.quote(str(root / plan_target))}"
        ),
    }


def _draft_single_unit(
    root: Path,
    run_id: str,
    unit: dict,
    policy_ctx: dict[str, Any],
    state_dirs: list[str] | None,
) -> dict:
    aid = unit["album_id"]
    paths = ap._album_paths(root, run_id, aid, state_dirs)
    inspected = ap._load_or_run_inspect(root, unit, paths, state_dirs)
    prep = ap._read_regular_json_inside_root(root, paths.evidence_dir / "audio_prep.json")
    if not isinstance(prep, dict):
        raise guard.GuardError("MISSING_AUDIO_PREP", aid, "Run prepare-audio before draft-plan.")
    prefetch = ap._read_regular_json_inside_root(root, paths.evidence_dir / "prefetch_summary.json")
    hints = (prefetch or {}).get("hints") or ap._extract_album_hints(inspected, unit["unit_root"], is_single_file=bool(unit.get("is_single_file")), root=root)
    tag_ctx = {
        "allowed": policy_ctx["allowed"],
        "aliases": policy_ctx["aliases"],
        "cue_isrcs": hints.get("cue_isrcs") or {},
        "cue_isrcs_by_source": hints.get("cue_isrcs_by_source") or {},
        "defaults": _album_prefetch_defaults(prefetch, hints),
    }
    draft_tracks, orig_audio, split_from_images = _draft_tracks_from_prep(inspected, prep, unit, tag_ctx)
    cover_path, cover_source = _choose_provisional_cover(prefetch)
    dual_ok = bool((prefetch or {}).get("dual_source_complete"))
    draft = {
        "schema_version": 1,
        "unit_root": unit["unit_root"],
        "match_status": "FULL" if dual_ok else "UNCONFIRMED",
        "online_metadata_verified": dual_ok,
        "online_cover_verified": cover_source == "online",
        "cover_source": cover_source,
        "cover_path": cover_path,
        "split_from_images": split_from_images,
        "original_audio_files": orig_audio,
        "tracks": draft_tracks,
        "sidecars": _draft_sidecars(root, unit, {t["source"] for t in draft_tracks}),
        "preserved_in_place_files": [],
        "blockers": [],
    }
    tag_issues = [
        {"track_index": idx, **iss}
        for idx, tr in enumerate(draft_tracks, 1)
        for iss in rules.check_tags(tr["tags"], tr["kind"], omissions=tr["omissions"])["issues"]
    ]
    draft_path = paths.evidence_dir / "draft_plan.json"
    brief_path = paths.evidence_dir / "worker_brief.json"
    ap._atomic_write_json(draft_path, draft, root=root)
    ap._atomic_write_json(brief_path, _build_worker_brief(root, run_id, unit, paths, policy_ctx, prefetch, tag_issues), root=root)
    return {
        "album_id": aid,
        "unit_root": unit["unit_root"],
        "tracks_drafted": len(draft_tracks),
        "draft_tag_issue_count": len(tag_issues),
        "provisional_cover": cover_path,
        "draft_plan_path": draft_path.relative_to(root).as_posix(),
        "worker_brief_path": brief_path.relative_to(root).as_posix(),
    }


def draft_plan(
    root: Path,
    run_id: str,
    partition_data: dict,
    *,
    album_ids: list[str] | None = None,
    state_dirs: list[str] | None = None,
) -> dict:
    """Deterministically generate per-album draft_plan.json and worker_brief.json from pre-staged evidence."""
    ap._validate_opaque_id(run_id, "run_id")
    whitelist = rules.read_whitelist()
    raw_policies = rules.load_policies()
    policy_ctx = {
        "allowed": whitelist.allowed,
        "aliases": {k.upper(): v for k, v in (raw_policies.get("input_tag_aliases") or {}).items()},
        "match_statuses": rules.read_vocabulary().match,
    }
    units = [
        u for u in ap._select_partition_units(partition_data, album_ids)
        if u.get("counts", {}).get("audio_candidate", 0) > 0
    ]
    albums = [_draft_single_unit(root, run_id, unit, policy_ctx, state_dirs) for unit in units]
    return {
        "schema_version": 1,
        "ok": True,
        "scope": "draft_plan_only",
        "root": str(root),
        "run_id": run_id,
        "albums": albums,
    }


# ---------------------------------------------------------------------------
# Subcommand: publish-batch (gated coordinator publish, PCM, cleanup, audits)
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class PublishOptions:
    album_ids: list[str] | None = None
    jobs: int | None = None
    original_policy: str = _POLICY_DELETE
    confirm_publish: bool = False
    state_dirs: list[str] | None = None


def _atomic_write_text(path: Path, text: str, *, root: Path | None = None) -> None:
    ap._ensure_safe_target(path, root=root)
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
        os.replace(tmp_name, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp_name)
        raise


def _plan_binding(entry: dict) -> str:
    plan = {k: v for k, v in entry.items() if k not in {"stage", "audit"}}
    return hashlib.sha256(json.dumps(plan, sort_keys=True, ensure_ascii=True, separators=(",", ":")).encode()).hexdigest()


def _atomic_move_no_clobber(root: Path, src: Path, dst: Path) -> None:
    ap._ensure_safe_target(dst, root=root)
    os.link(src, dst)
    os.unlink(src)


def _rmdir_empty_tree(root: Path, rel_root: str) -> list[str]:
    target = ap._ensure_safe_dir(root, guard.parts(rel_root), create=False)
    if not target.exists() or not target.is_dir():
        return []
    removed: list[str] = []
    for dirpath, _, _ in os.walk(target, topdown=False, followlinks=False):
        d = Path(dirpath)
        if d == root or d.is_symlink():
            continue
        with contextlib.suppress(OSError):
            if not any(d.iterdir()):
                d.rmdir()
                removed.append(d.relative_to(root).as_posix())
    return removed


def _retire_staging_dir(root: Path, paths: ap.AlbumRunPaths) -> None:
    if not paths.staging_dir.exists():
        return
    ap._ensure_safe_dir(root, paths.staging_dir.relative_to(root).parts, create=False)
    for item in sorted(paths.staging_dir.rglob("*"), reverse=True):
        if item.is_symlink() or item.is_file():
            item.unlink()
        elif item.is_dir():
            item.rmdir()
    paths.staging_dir.rmdir()


def _retire_all_staging_dirs(root: Path, ready: list[dict]) -> None:
    for item in ready:
        item["staged_removed"] = [tr["staged"] for tr in item["handoff"]["tracks"]]
        _retire_staging_dir(root, item["paths"])


def _verify_handoff_tracks(
    root: Path,
    paths: ap.AlbumRunPaths,
    tracks: list[dict],
    state_dirs: list[str] | None,
) -> None:
    for tr in tracks:
        staged_p = ap._resolve_staging_target(root, paths, tr["staged"])
        if guard.fingerprint(staged_p) != tr["staged_sha256"]:
            raise guard.GuardError("STAGED_HASH_MISMATCH", tr["staged"], "Staged file hash changed since stage-album.")
        if not tr.get("target"):
            raise guard.GuardError("MISSING_TARGET", tr["staged"], "Track has no rendered target path.")
        guard.reject_state_path(tr["target"], state_dirs)
        if root.joinpath(*guard.parts(tr["target"])).exists():
            raise guard.GuardError("TARGET_EXISTS", tr["target"], "Refusing to overwrite existing target path.")


def _load_ready_album(root: Path, run_id: str, unit: dict, state_dirs: list[str] | None) -> dict:
    aid = unit["album_id"]
    paths = ap._album_paths(root, run_id, aid, state_dirs)
    ho = ap._read_regular_json_inside_root(root, paths.evidence_dir / "worker_handoff.json")
    if not isinstance(ho, dict):
        raise guard.GuardError("MISSING_HANDOFF", aid, "Album has no worker_handoff.json; run stage-album first.")
    checks_ok = ho.get("check_tags_ok") and ho.get("check_readback_ok") and ho.get("check_paths_ok")
    if ho.get("blockers") or not checks_ok:
        raise guard.GuardError("ALBUM_NOT_READY", aid, f"Album has blockers or failed checks: {ho.get('blockers')}")
    tracks = ho.get("tracks") or []
    if not tracks:
        raise guard.GuardError("ALBUM_NOT_READY", aid, "Handoff contains zero tracks.")
    _verify_handoff_tracks(root, paths, tracks, state_dirs)
    sc_data = ap._read_regular_json_inside_root(root, paths.evidence_dir / "sidecar_plan.json")
    return {"unit": unit, "paths": paths, "handoff": ho, "sidecars": (sc_data or {}).get("entries") or []}


def _resolved_original_audio_files(ho: dict) -> list[dict]:
    explicit = ho.get("original_audio_files") or []
    if explicit:
        return explicit
    seen: dict[str, dict] = {}
    for tr in ho["tracks"]:
        seen.setdefault(tr["source"], {"path": tr["source"], "sha256": tr["source_sha256"], "pcm_sha256": tr.get("pcm_sha256")})
    return list(seen.values())


def _verify_split_image_equivalence(root: Path, ho: dict, paths: ap.AlbumRunPaths) -> list[dict]:
    aid = ho["album_id"]
    by_src: dict[str, list[dict]] = {}
    for tr in ho["tracks"]:
        by_src.setdefault(tr["source"], []).append(tr)
    entries: list[dict] = []
    for idx, oa in enumerate(_resolved_original_audio_files(ho), 1):
        disc_tracks = by_src.get(oa["path"])
        if not disc_tracks:
            raise guard.GuardError("INVALID_HANDOFF", oa["path"], "original_audio_files path not found in handoff tracks.")
        out_paths = [root.joinpath(*guard.parts(t["target"])) for t in disc_tracks]
        for p in out_paths:
            ap._verify_flac_integrity(p)
        out_pcm, out_bytes, cmd_str = ap._stream_pcm_sha256(out_paths, int(disc_tracks[0]["bits_per_sample"]))
        src_pcm = oa.get("pcm_sha256") or disc_tracks[0].get("pcm_sha256")
        if out_pcm != src_pcm:
            raise guard.GuardError("PCM_MISMATCH", oa["path"], f"Concatenated split PCM mismatch: {out_pcm} != {src_pcm}")
        eq_rel = (paths.evidence_dir / f"equiv_{idx:02d}.json").relative_to(root).as_posix()
        outs = [{"path": t["target"], "sha256": t["staged_sha256"]} for t in disc_tracks]
        ap._atomic_write_json(root / eq_rel, {
            "method": "pcm", "source": {"path": oa["path"], "sha256": oa["sha256"]}, "outputs": outs,
            "source_digest": src_pcm, "output_digest": out_pcm, "pcm_bytes": out_bytes, "command": cmd_str,
        }, root=root)
        entries.append({
            "id": f"{aid}-{idx:02d}", "role": "original",
            "source": {"path": oa["path"], "sha256": oa["sha256"]},
            "quarantine": f"{paths.state_rel}/quarantine/{aid}/{oa['path']}",
            "outputs": outs, "reason": "CUE disc image split into verified FLAC tracks with bit-identical PCM.",
            "stage": "prepared",
            "equivalence": {"method": "pcm", "evidence": {"path": eq_rel, "sha256": guard.fingerprint(root / eq_rel)}},
            "audit": None,
        })
    return entries


PACKET_HASH_RE = re.compile(r"^SHA256=([0-9a-f]{64})$", re.IGNORECASE)


def _stream_packet_sha256(audio_path: Path) -> tuple[str, str]:
    ap._require_binary("ffmpeg")
    cmd = ["ffmpeg", "-v", "error", "-i", str(audio_path), "-map", "0:a:0", "-c", "copy", "-f", "hash", "-hash", "sha256", "-"]
    proc = ap.subprocess.run(cmd, text=True, capture_output=True, check=False)
    if proc.returncode != 0:
        raise guard.GuardError("PACKET_HASH_FAILED", audio_path.name, proc.stderr.strip() or f"ffmpeg exit {proc.returncode}")
    m = PACKET_HASH_RE.match(proc.stdout.strip())
    if not m:
        raise guard.GuardError("PACKET_HASH_FAILED", audio_path.name, f"Unexpected ffmpeg hash output: {proc.stdout.strip()!r}")
    return m.group(1).lower(), " ".join(cmd)


def _compute_track_equivalence(root: Path, tr: dict) -> tuple[str, dict[str, Any]]:
    tgt = root.joinpath(*guard.parts(tr["target"]))
    if tr.get("pcm_sha256") and tr.get("bits_per_sample"):
        ap._verify_flac_integrity(tgt)
        out_pcm, out_bytes, cmd_str = ap._stream_pcm_sha256([tgt], int(tr["bits_per_sample"]))
        if out_pcm != tr["pcm_sha256"]:
            raise guard.GuardError("PCM_MISMATCH", tr["target"], f"Post-publish PCM mismatch: {out_pcm} != {tr['pcm_sha256']}")
        return "pcm", {"source_digest": tr["pcm_sha256"], "output_digest": out_pcm, "pcm_bytes": out_bytes, "command": cmd_str}
    actual_sha = guard.fingerprint(tgt)
    if actual_sha != tr["staged_sha256"]:
        raise guard.GuardError("PUBLISHED_HASH_MISMATCH", tr["target"], "Published file SHA-256 mismatch.")
    if tr["source_sha256"] == actual_sha:
        return "bytes", {"source_digest": tr["source_sha256"], "output_digest": actual_sha}
    src = guard.source_path(root, tr["source"])
    src_pkt, _ = _stream_packet_sha256(src)
    out_pkt, cmd_str = _stream_packet_sha256(tgt)
    if src_pkt != out_pkt:
        raise guard.GuardError("PACKET_MISMATCH", tr["target"], f"Post-publish packet mismatch: {out_pkt} != {src_pkt}")
    return "packets", {"source_digest": src_pkt, "output_digest": out_pkt, "command": cmd_str}


def _verify_standalone_track_equiv(root: Path, paths: ap.AlbumRunPaths, aid: str, idx: int, tr: dict) -> dict:
    method, eq_body = _compute_track_equivalence(root, tr)
    eq_rel = (paths.evidence_dir / f"equiv_{idx:02d}.json").relative_to(root).as_posix()
    ap._atomic_write_json(root / eq_rel, {
        "method": method,
        "source": {"path": tr["source"], "sha256": tr["source_sha256"]},
        "outputs": [{"path": tr["target"], "sha256": tr["staged_sha256"]}],
        **eq_body,
    }, root=root)
    equivalence = {"method": "bytes"} if method == "bytes" else {"method": method, "evidence": {"path": eq_rel, "sha256": guard.fingerprint(root / eq_rel)}}
    return {
        "id": f"{aid}-{idx:02d}", "role": "original",
        "source": {"path": tr["source"], "sha256": tr["source_sha256"]},
        "quarantine": f"{paths.state_rel}/quarantine/{aid}/{tr['source']}",
        "outputs": [{"path": tr["target"], "sha256": tr["staged_sha256"]}],
        "reason": "Verified published replacement with bit-identical audio equivalence.",
        "stage": "prepared",
        "equivalence": equivalence,
        "audit": None,
    }


def _verify_album_equivalence(root: Path, item: dict, executor: ThreadPoolExecutor) -> list[dict]:
    ho, paths = item["handoff"], item["paths"]
    if ho.get("split_from_images"):
        return _verify_split_image_equivalence(root, ho, paths)
    aid = ho["album_id"]
    futs = [executor.submit(_verify_standalone_track_equiv, root, paths, aid, idx, tr) for idx, tr in enumerate(ho["tracks"], 1)]
    return [f.result() for f in futs]


def _append_audio_report_entries(
    ho: dict,
    ev_commit_rel: str,
    ev_rel: str,
    src_status: str,
    buckets: dict[str, list[dict]],
) -> list[str]:
    aid, ms = ho["album_id"], ho["match_status"]
    pub_ids, pub_by_src = [], {}
    for idx, tr in enumerate(ho["tracks"], 1):
        fid = f"{aid}-out-{idx:02d}"
        pub_ids.append(fid)
        pub_by_src.setdefault(tr["source"], []).append(fid)
        buckets["files"].append({"id": fid, "group": aid, "path": tr["target"], "sha256": tr["staged_sha256"], "kind": "audio", "match_status": ms})
        buckets["publications"].append({"file_id": fid, "sequence": 1, "status": "published", "outputs": [fid], "evidence": ev_commit_rel})
    if ho.get("split_from_images"):
        sources = []
        for oa in _resolved_original_audio_files(ho):
            outs = pub_by_src.get(oa["path"])
            if not outs:
                raise guard.GuardError("INVALID_HANDOFF", oa["path"], "original_audio_files path not found in handoff tracks.")
            sources.append((oa["path"], oa["sha256"].lower(), outs))
    else:
        sources = [(tr["source"], tr["source_sha256"].lower(), [out_id]) for tr, out_id in zip(ho["tracks"], pub_ids)]
    for idx, (src_path, src_sha, outs) in enumerate(sources, 1):
        sfid = f"{aid}-src-{idx:02d}"
        buckets["files"].append({"id": sfid, "group": aid, "path": src_path, "sha256": src_sha, "kind": "audio", "match_status": ms})
        buckets["cleanups"].append({"file_id": sfid, "sequence": 1, "status": src_status, "outputs": outs, "evidence": f"{ev_rel}/equiv_{idx:02d}.json"})
    return pub_ids


def _append_non_audio_report_entries(
    item: dict,
    ev_rel: str,
    pub_ids: list[str],
    stage: str,
    original_policy: str,
    buckets: dict[str, list[dict]],
) -> None:
    ho = item["handoff"]
    aid = ho["album_id"]
    for sc_idx, sc in enumerate(item["sidecars"], 1):
        sfid = f"{aid}-sc-{sc_idx:02d}"
        is_cue = sc["path"].lower().endswith(".cue")
        buckets["files"].append({"id": sfid, "group": aid, "path": sc["path"], "sha256": sc["sha256"].lower(), "kind": "cue" if is_cue else "evidence", "match_status": None})
        sc_status = "preserved" if (original_policy == "preserve" or sc["action"] != "clean") else ("removed" if stage == "final" else "pending")
        buckets["cleanups"].append({"file_id": sfid, "sequence": 1, "status": sc_status, "outputs": pub_ids, "evidence": f"{ev_rel}/sidecar_plan.json"})
        if is_cue:
            buckets["cues"].append({"file_id": sfid, "sequence": 1, "status": "resolved", "evidence": f"{ev_rel}/sidecar_plan.json"})
    for po_idx, po in enumerate(ho.get("preserved_in_place_files") or [], 1):
        pfid = f"{aid}-keep-{po_idx:02d}"
        buckets["files"].append({"id": pfid, "group": aid, "path": po["path"], "sha256": po["sha256"].lower(), "kind": "evidence", "match_status": None})
        buckets["cleanups"].append({"file_id": pfid, "sequence": 1, "status": "preserved", "outputs": pub_ids, "evidence": f"{ev_rel}/worker_handoff.json"})


def _build_report_request(root: Path, item: dict, ev_commit_rel: str, *, stage: str, original_policy: str) -> dict:
    ho, paths = item["handoff"], item["paths"]
    ev_rel = paths.evidence_dir.relative_to(root).as_posix()
    src_status = "preserved" if original_policy == "preserve" else ("removed" if stage == "final" else "pending")
    buckets: dict[str, list[dict]] = {
        "groups": [{"id": ho["album_id"], "cover": "present" if ho.get("cover_sha256") else "missing"}],
        "files": [], "publications": [], "cleanups": [], "cues": [],
    }
    pub_ids = _append_audio_report_entries(ho, ev_commit_rel, ev_rel, src_status, buckets)
    _append_non_audio_report_entries(item, ev_rel, pub_ids, stage, original_policy, buckets)
    return buckets


def _run_five_stage_cleanup(
    root: Path,
    cleanup_mod: Any,
    item: dict,
    cleanup_entries: list[dict],
    audit_refs: dict[str, Any],
    state_dirs: list[str] | None,
) -> dict:
    paths = item["paths"]
    aid = item["handoff"]["album_id"]
    manifest_path = paths.evidence_dir / "cleanup_manifest.json"

    def step(stage_name: str, expected_action: str) -> dict:
        for entry in cleanup_entries:
            entry["stage"] = stage_name
            if stage_name in ("audited", "remove-intent", "removed"):
                entry["audit"] = {"binding": _plan_binding(entry), **audit_refs}
        manifest = {"schema_version": 1, "original_policy": _POLICY_DELETE, "originals": [], "entries": cleanup_entries}
        ap._atomic_write_json(manifest_path, manifest, root=root)
        res = cleanup_mod.audit(root, manifest, state_dirs)
        if not res["ok"] or any(r["action"] != expected_action for r in res["entries"]):
            raise guard.GuardError("CLEANUP_AUDIT_FAILED", aid, f"cleanup-audit failed at {stage_name}: {res}")
        return manifest

    step("prepared", "QUARANTINE")
    for entry in cleanup_entries:
        _atomic_move_no_clobber(root, guard.source_path(root, entry["source"]["path"]), root.joinpath(*guard.parts(entry["quarantine"])))
    step("quarantined", "RECONCILE")
    step("audited", "RECORD_REMOVE_INTENT")
    step("remove-intent", "REMOVE_QUARANTINE")
    for entry in cleanup_entries:
        root.joinpath(*guard.parts(entry["quarantine"])).unlink()
    _rmdir_empty_tree(root, f"{paths.state_rel}/quarantine/{aid}")
    return step("removed", "COMPLETE")


def _verify_preserved_in_place(root: Path, handoff: dict) -> list[dict]:
    preserved: list[dict] = []
    for po in handoff.get("preserved_in_place_files") or []:
        actual = guard.fingerprint(guard.source_path(root, po["path"]))
        if actual != po["sha256"].lower():
            raise guard.GuardError("PRESERVED_HASH_MISMATCH", po["path"], "Preserved file SHA-256 changed.")
        preserved.append({"path": po["path"], "sha256": actual, "role": "source"})
    return preserved


def _process_album_sidecars(
    root: Path,
    item: dict,
    original_policy: str,
    state_dirs: list[str] | None,
) -> tuple[list[str], list[dict], int]:
    paths, sidecars = item["paths"], item["sidecars"]
    if sidecars and original_policy == _POLICY_DELETE:
        sc_plan = ap._read_regular_json_inside_root(root, paths.evidence_dir / "sidecar_plan.json")
        sc_res = guard.check_sidecars(root, sc_plan, state_dirs)
        if not sc_res["ok"]:
            raise guard.GuardError("SIDECAR_CHECK_FAILED", item["handoff"]["album_id"], str(sc_res["issues"]))
    removed: list[str] = []
    preserved: list[dict] = []
    cleaned_count = 0
    for sc in sidecars:
        sp = guard.source_path(root, sc["path"])
        sc_sha = sc["sha256"].lower()
        if guard.fingerprint(sp) != sc_sha:
            raise guard.GuardError("SIDECAR_HASH_MISMATCH", sc["path"], "Sidecar SHA-256 changed before cleanup.")
        if original_policy == _POLICY_DELETE and sc["action"] == "clean":
            sp.unlink()
            removed.append(sc["path"])
            cleaned_count += 1
        else:
            preserved.append({"path": sc["path"], "sha256": sc_sha, "role": "source"})
    preserved.extend(_verify_preserved_in_place(root, item["handoff"]))
    return removed, preserved, cleaned_count


def _collect_commit_expected(item: dict) -> list[dict]:
    ho = item["handoff"]
    src_expected = {oa["path"]: oa["sha256"].lower() for oa in _resolved_original_audio_files(ho)}
    for sc in item["sidecars"]:
        src_expected[sc["path"]] = sc["sha256"].lower()
    for po in ho.get("preserved_in_place_files") or []:
        src_expected[po["path"]] = po["sha256"].lower()
    return (
        [{"path": p, "sha256": sha, "role": "source"} for p, sha in sorted(src_expected.items())]
        + [{"path": tr["target"], "sha256": tr["staged_sha256"], "role": "output"} for tr in ho["tracks"]]
    )


def _finalize_single_album(
    root: Path,
    run_id: str,
    item: dict,
    mods: dict[str, Any],
    opts: PublishOptions,
) -> tuple[dict | None, dict, dict]:
    ho, paths = item["handoff"], item["paths"]
    aid = ho["album_id"]
    seq_commit, seq_final = ap._next_event_sequences(root, paths, aid, opts.state_dirs)
    ev_commit_rel = ap._write_immutable_event(
        root, paths,
        ap._EventSpec(
            run_id, aid, seq_commit, "COMMITTED", None, ho["match_status"],
            _collect_commit_expected(item), sorted(item["staged_removed"]),
            {"published_count": len(ho["tracks"]), "post_publish_readback_ok": True, "post_publish_equiv_ok": True},
        ),
    )
    pre_req = _build_report_request(root, item, ev_commit_rel, stage="pre_cleanup", original_policy=opts.original_policy)
    pre_res = mods["report"].audit(root, pre_req)
    if not pre_res["ok"]:
        raise guard.GuardError("REPORT_AUDIT_FAILED", aid, f"Pre-cleanup report-audit failed: {pre_res['issues']}")
    pre_out = paths.evidence_dir / "pre_cleanup_report.json"
    ap._atomic_write_json(pre_out, pre_res, root=root)

    cleanup_manifest = None
    removed_paths = list(item["staged_removed"])
    if opts.original_policy == _POLICY_DELETE:
        audit_refs = {
            "snapshot": {"path": ev_commit_rel, "sha256": guard.fingerprint(root / ev_commit_rel)},
            "report": {"path": pre_out.relative_to(root).as_posix(), "sha256": guard.fingerprint(pre_out)},
        }
        cleanup_manifest = _run_five_stage_cleanup(root, mods["cleanup"], item, item["cleanup_entries"], audit_refs, opts.state_dirs)
        removed_paths.extend(e["source"]["path"] for e in item["cleanup_entries"])

    sc_removed, preserved_expected, cleaned_sc = _process_album_sidecars(root, item, opts.original_policy, opts.state_dirs)
    removed_paths.extend(sc_removed)
    if opts.original_policy == "preserve":
        preserved_expected.extend({"path": oa["path"], "sha256": oa["sha256"].lower(), "role": "source"} for oa in _resolved_original_audio_files(ho))
    removed_dirs = _rmdir_empty_tree(root, item["unit"]["unit_root"]) if opts.original_policy == _POLICY_DELETE else []

    expected_final = [{"path": tr["target"], "sha256": tr["staged_sha256"], "role": "output"} for tr in ho["tracks"]] + preserved_expected
    ev_final_rel = ap._write_immutable_event(
        root, paths,
        ap._EventSpec(run_id, aid, seq_final, "FINALIZED", "COMPLETED", ho["match_status"], expected_final, sorted(removed_paths), {
            "original_policy": opts.original_policy, "generate_lrc": False, "lrc_created_count": 0,
            "online_metadata_verified": ho["online_metadata_verified"], "online_cover_verified": ho["online_cover_verified"],
            "cover_source": ho["cover_source"], "cover_sha256": ho["cover_sha256"],
            "published_count": len(ho["tracks"]), "cleaned_sidecar_count": cleaned_sc,
            "preserved_file_count": len(preserved_expected), "removed_empty_dirs": removed_dirs,
        }),
    )
    final_req = _build_report_request(root, item, ev_commit_rel, stage="final", original_policy=opts.original_policy)
    ap._atomic_write_json(paths.evidence_dir / "report_manifest.json", final_req, root=root)
    summary = {
        "album_id": aid, "unit_root": item["unit"]["unit_root"],
        "target_dir": Path(ho["tracks"][0]["target"]).parent.as_posix(),
        "tracks_published": len(ho["tracks"]), "cover_source": ho["cover_source"],
        "cleaned_sidecars": cleaned_sc, "preserved_files": len(preserved_expected),
        "events": [ev_commit_rel, ev_final_rel],
    }
    return cleanup_manifest, final_req, summary


def _publish_staged_files(root: Path, ready: list[dict]) -> list[dict]:
    """Atomically move staged tracks to canonical targets without overwriting (link + hash-verify + unlink)."""
    all_rb_items: list[dict] = []
    for item in ready:
        ho, paths = item["handoff"], item["paths"]
        for tr in ho["tracks"]:
            st = ap._resolve_staging_target(root, paths, tr["staged"])
            tgt = root.joinpath(*guard.parts(tr["target"]))
            ap._ensure_safe_target(tgt, root=root)
            os.link(st, tgt)
            if guard.fingerprint(tgt) != tr["staged_sha256"]:
                raise guard.GuardError("PUBLISHED_HASH_MISMATCH", tr["target"], "Published file hash mismatch.")
            os.unlink(st)
            rb_item = {
                "audio": tr["target"], "kind": tr.get("kind", "album"),
                "expected_tags": tr["tags"], "omissions": tr.get("omissions") or {},
                "require_cover": ho.get("cover_sha256") is not None,
            }
            if ho.get("cover_sha256") is not None:
                rb_item["expected_cover_sha256"] = ho["cover_sha256"]
            all_rb_items.append(rb_item)
    return all_rb_items


def _run_final_batch_audits(
    root: Path,
    run_dir: Path,
    state_rel: str,
    ready: list[dict],
    mods: dict[str, Any],
    manifests: dict[str, list[dict]],
    opts: PublishOptions,
) -> dict[str, Any]:
    _rmdir_empty_tree(root, f"{state_rel}/quarantine")
    cleanup_ok = None
    if manifests["cleanup"]:
        merged_ca = mods["cleanup"].merge_manifests(manifests["cleanup"])
        ca_res = mods["cleanup"].audit(root, merged_ca, opts.state_dirs)
        if not ca_res["ok"]:
            raise guard.GuardError("CLEANUP_AUDIT_FAILED", "", str(ca_res["issues"]))
        cleanup_ok = True
    merged_req = mods["report"].merge_requests(manifests["report"])
    rep_res = mods["report"].audit(root, merged_req)
    if not rep_res["ok"]:
        raise guard.GuardError("REPORT_AUDIT_FAILED", "", str(rep_res["issues"]))
    rep_json = run_dir / "evidence/final_report.json"
    rep_md = run_dir / "evidence/final_report.md"
    ap._atomic_write_json(rep_json, rep_res, root=root)
    _atomic_write_text(rep_md, mods["report"].format_markdown(rep_res), root=root)
    sa_res = guard.staging_audit(root, opts.state_dirs)
    if not sa_res["ok"]:
        raise guard.GuardError("STAGING_AUDIT_FAILED", "", str(sa_res["issues"]))
    hist = guard.history(root, opts.state_dirs)
    by_aid = {a["album_id"]: a for a in hist.get("albums") or []}
    for item in ready:
        aid = item["handoff"]["album_id"]
        a = by_aid.get(aid)
        if not a or not a["integrity_ok"] or a["latest"]["event"]["status"] != "COMPLETED":
            raise guard.GuardError("HISTORY_VERIFICATION_FAILED", aid, f"Final history check failed for {aid}: {a}")
    return {
        "cleanup_audit_ok": cleanup_ok,
        "report_audit_ok": True,
        "report_counts": rep_res["counts"],
        "report_json_path": rep_json.relative_to(root).as_posix(),
        "report_md_path": rep_md.relative_to(root).as_posix(),
        "staging_audit_ok": True,
        "history_albums_completed": len(ready),
    }


def _validate_publish_options(run_id: str, opts: PublishOptions) -> int:
    ap._validate_opaque_id(run_id, "run_id")
    if opts.original_policy not in (_POLICY_DELETE, "preserve"):
        raise guard.GuardError("INVALID_ORIGINAL_POLICY", opts.original_policy, "original_policy must be delete-after-verification or preserve.")
    workers = opts.jobs if opts.jobs is not None else min(8, max(2, (os.cpu_count() or 4) - 2))
    if isinstance(workers, bool) or not isinstance(workers, int) or workers < 1:
        raise guard.GuardError("INVALID_JOBS", "", "--jobs must be a positive integer.")
    return workers


def _prepare_publish_preflight(
    root: Path,
    run_id: str,
    run_dir: Path,
    partition_data: dict,
    opts: PublishOptions,
) -> tuple[list[dict], list[dict], dict]:
    units = [
        u for u in ap._select_partition_units(partition_data, opts.album_ids)
        if u.get("counts", {}).get("audio_candidate", 0) > 0
    ]
    if not units:
        raise guard.GuardError("NO_PUBLISHABLE_ALBUMS", "", "No audio albums selected for publish-batch.")
    ready = [_load_ready_album(root, run_id, u, opts.state_dirs) for u in units]
    cross_entries = [
        {"source": tr["source"], "source_sha256": tr["source_sha256"], "target": tr["target"], "operation": "create"}
        for item in ready for tr in item["handoff"]["tracks"]
    ]
    cross_plan = {"schema_version": 1, "entries": cross_entries}
    ap._atomic_write_json(run_dir / "evidence/cross_album_paths.json", cross_plan, root=root)
    return ready, cross_entries, guard.check_paths(root, cross_plan, opts.state_dirs)


def publish_batch(
    root: Path,
    run_id: str,
    partition_data: dict,
    *,
    options: PublishOptions | None = None,
) -> dict:
    """Dry-run cross-album preflight, or full atomic publish + verification + cleanup when confirm_publish=True."""
    opts = options or PublishOptions()
    workers = _validate_publish_options(run_id, opts)
    state_rel = ap._state_root_rel(opts.state_dirs)
    run_dir = ap._ensure_safe_dir(root, (*guard.parts(state_rel), "runs", run_id), create=True)
    ready, cross_entries, cp_res = _prepare_publish_preflight(root, run_id, run_dir, partition_data, opts)
    if not cp_res["ok"]:
        return {"schema_version": 1, "ok": False, "dry_run": not opts.confirm_publish, "stage": "cross_album_check_paths", "issues": cp_res["issues"]}
    if not opts.confirm_publish:
        return {
            "schema_version": 1, "ok": True, "dry_run": True, "scope": "batch_publish_preflight_only",
            "root": str(root), "run_id": run_id, "original_policy": opts.original_policy,
            "cross_album_paths_ok": True, "tracks_total": len(cross_entries),
            "albums_ready": [item["handoff"]["album_id"] for item in ready],
        }

    all_rb_items = _publish_staged_files(root, ready)
    rb_res = guard.check_readback_batch(root, {"items": all_rb_items}, state_dirs=opts.state_dirs, quiet_ok=True)
    if not rb_res["ok"]:
        raise guard.GuardError("POST_PUBLISH_READBACK_FAILED", "", str(rb_res))
    with ThreadPoolExecutor(max_workers=workers) as executor:
        for item in ready:
            item["cleanup_entries"] = _verify_album_equivalence(root, item, executor)
    _retire_all_staging_dirs(root, ready)

    mods = {"cleanup": ap._load_script_module("cleanup-audit.py"), "report": ap._load_script_module("report-audit.py")}
    cleanup_manifests, report_requests, summaries = [], [], []
    for item in ready:
        ca_m, rep_req, summary = _finalize_single_album(root, run_id, item, mods, opts)
        if ca_m is not None:
            cleanup_manifests.append(ca_m)
        report_requests.append(rep_req)
        summaries.append(summary)
    audits = _run_final_batch_audits(
        root, run_dir, state_rel, ready, mods,
        {"cleanup": cleanup_manifests, "report": report_requests}, opts,
    )
    return {
        "schema_version": 1, "ok": True, "dry_run": False, "scope": "batch_publish_completed",
        "root": str(root), "run_id": run_id, "original_policy": opts.original_policy,
        "tracks_published": len(cross_entries), "albums": summaries, **audits,
    }
