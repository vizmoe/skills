"""Pure music metadata/path checks, full image decoding, and read-only audio header/metadata inspection."""
from __future__ import annotations

import base64
from collections import namedtuple
from datetime import date
import hashlib
from io import BytesIO
import json
from pathlib import Path
import re
import struct
import unicodedata
import zlib


class RuleError(ValueError):
    def __init__(self, code: str, detail: str):
        super().__init__(detail)
        self.issue = {"code": code, "detail": detail}


Whitelist = namedtuple("Whitelist", ("allowed", "common_required", "album_required", "omittable"))
Vocabulary = namedtuple("Vocabulary", ("phases", "execution", "match", "disposition"))
StagingPolicy = namedtuple(
    "StagingPolicy",
    ("root_temp_suffixes", "root_temp_infixes", "staging_temp_suffixes", "state_staging_dirs", "bypass_dirs"),
)
SidecarRule = namedtuple("SidecarRule", ("category", "extensions", "when_online_verified", "when_online_incomplete"))


class SidecarPolicy(namedtuple("_SidecarPolicy", ("rules", "extension_index"))):
    __slots__ = ()

    def lookup(self, extension: str) -> SidecarRule | None:
        return self.extension_index.get(extension.lower())


POLICIES_PATH = Path(__file__).resolve().with_name("policies.json")
REQUIRED_SIDECAR_CATEGORIES = frozenset({"cue", "playlist", "scan_image", "companion_text", "video_disc_media"})
SIDECAR_ACTIONS = frozenset({"clean", "preserve"})
EXTENSION_PATTERN = re.compile(r"\.[a-z0-9]+", re.ASCII)
STATUS_VALUE_PATTERN = re.compile(r"[A-Z][A-Z_]*", re.ASCII)


_POLICY_CACHE: dict[tuple[Path, int, int], dict] = {}
_DERIVED_POLICY_CACHE: dict[tuple[str, Path, int, int], Any] = {}


def _policy_cache_key(path: Path | None) -> tuple[Path, int, int]:
    target = (path or POLICIES_PATH).resolve()
    try:
        st = target.stat()
    except OSError as error:
        raise RuleError("INVALID_POLICIES", f"Could not read policies JSON ({target}): {error}") from error
    return (target, st.st_mtime_ns, st.st_size)


def load_policies(path: Path | None = None) -> dict:
    """Load the single authoritative machine-readable Musagetes policy store (cached by file stat)."""
    key = _policy_cache_key(path)
    cached = _POLICY_CACHE.get(key)
    if cached is not None:
        return cached
    target = key[0]
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise RuleError("INVALID_POLICIES", f"Could not read policies JSON ({target}): {error}") from error
    if not isinstance(data, dict):
        raise RuleError("INVALID_POLICIES", "Policies file must contain a JSON object.")
    _POLICY_CACHE[key] = data
    return data


def _cached_policy_read(kind: str, path: Path | None, builder):
    target_key = _policy_cache_key(path)
    cache_key = (kind, *target_key)
    cached = _DERIVED_POLICY_CACHE.get(cache_key)
    if cached is not None:
        return cached
    value = builder(target_key[0])
    _DERIVED_POLICY_CACHE[cache_key] = value
    return value


def _parse_sidecar_rule(category: object, entry: object) -> tuple[str, SidecarRule]:
    if not isinstance(category, str) or not category.strip() or not isinstance(entry, dict):
        raise RuleError("INVALID_SIDECAR_POLICY", f"Malformed sidecar policy entry: {category}")
    raw_exts = entry.get("extensions")
    if not isinstance(raw_exts, list) or not raw_exts or any(not isinstance(item, str) for item in raw_exts):
        raise RuleError("INVALID_SIDECAR_POLICY", f"Invalid sidecar extensions for {category}")
    parts = [item.strip().lower() for item in raw_exts]
    if any(not EXTENSION_PATTERN.fullmatch(item) for item in parts) or len(parts) != len(set(parts)):
        raise RuleError("INVALID_SIDECAR_POLICY", f"Invalid or duplicate sidecar extensions for {category}")
    when_verified = entry.get("when_online_verified")
    when_incomplete = entry.get("when_online_incomplete")
    if when_verified not in SIDECAR_ACTIONS or when_incomplete not in SIDECAR_ACTIONS:
        raise RuleError("INVALID_SIDECAR_POLICY", f"Unsupported sidecar action for {category}")
    return category, SidecarRule(category, frozenset(parts), when_verified, when_incomplete)


def read_sidecar_policy(path: Path | None = None) -> SidecarPolicy:
    """Read conditional sidecar cleanup rules from policies.json."""
    def _build(target: Path) -> SidecarPolicy:
        raw = load_policies(target).get("sidecar_policy")
        if not isinstance(raw, dict):
            raise RuleError("INVALID_SIDECAR_POLICY", "Missing sidecar_policy object in policies.json.")
        rules_map: dict[str, SidecarRule] = {}
        ext_index: dict[str, SidecarRule] = {}
        for category, entry in raw.items():
            cat_name, rule = _parse_sidecar_rule(category, entry)
            for ext in rule.extensions:
                if ext in ext_index:
                    raise RuleError("INVALID_SIDECAR_POLICY", f"Overlapping sidecar extension: {ext}")
                ext_index[ext] = rule
            rules_map[cat_name] = rule
        missing = REQUIRED_SIDECAR_CATEGORIES - set(rules_map)
        if missing:
            raise RuleError("INVALID_SIDECAR_POLICY", f"Sidecar policy is missing categories: {', '.join(sorted(missing))}")
        return SidecarPolicy(rules_map, ext_index)
    return _cached_policy_read("sidecar", path, _build)


STAGING_KEYS = ("root_temp_suffixes", "root_temp_infixes", "staging_temp_suffixes", "state_staging_dirs", "bypass_dirs")


def read_staging_policy(path: Path | None = None) -> StagingPolicy:
    """Read staging and temporary-residue rules from policies.json."""
    def _build(target: Path) -> StagingPolicy:
        raw = load_policies(target).get("staging_policy")
        if not isinstance(raw, dict) or set(raw) != set(STAGING_KEYS):
            raise RuleError("INVALID_STAGING_POLICY", "Staging policy is missing required rule categories.")
        buckets: dict[str, frozenset[str]] = {}
        for key in STAGING_KEYS:
            items = raw.get(key)
            if not isinstance(items, list) or not items or any(not isinstance(v, str) or not v.strip() for v in items):
                raise RuleError("INVALID_STAGING_POLICY", f"Staging policy bucket {key} must be a nonempty string list.")
            normalized = [unicodedata.normalize("NFC", v.strip()).casefold() for v in items]
            if len(normalized) != len(set(normalized)):
                raise RuleError("INVALID_STAGING_POLICY", f"Duplicate staging policy entry in {key}.")
            buckets[key] = frozenset(normalized)
        return StagingPolicy(**buckets)
    return _cached_policy_read("staging", path, _build)


# Values the helpers branch on. A policy rename must fail loudly, not silently disable a check.
BRANCHED_ON = {"phases": ("PLANNED", "FINALIZED"),
               "execution": ("COMPLETED", "SKIPPED", "REVIEW_REQUIRED"),
               "match": ("FULL", "PARTIAL_MATCH", "UNCONFIRMED")}


def _parse_status_dimension(raw: dict, dimension: str, seen_statuses: set[str]) -> frozenset[str]:
    items = raw.get(dimension)
    if not isinstance(items, list) or not items:
        raise RuleError("INVALID_STATUS_TABLE", f"Policy must declare status dimension: {dimension}")
    parsed: set[str] = set()
    for value in items:
        if not isinstance(value, str) or not STATUS_VALUE_PATTERN.fullmatch(value):
            raise RuleError("INVALID_STATUS_TABLE", f"Invalid status value: {value}")
        if value in seen_statuses:
            raise RuleError("INVALID_STATUS_TABLE", f"Duplicate status declaration: {value}")
        seen_statuses.add(value)
        parsed.add(value)
    return frozenset(parsed)


def read_vocabulary(path: Path | None = None) -> Vocabulary:
    """Read transaction phases and status values from policies.json."""
    def _build(target: Path) -> Vocabulary:
        raw = load_policies(target).get("vocabulary")
        if not isinstance(raw, dict):
            raise RuleError("INVALID_STATUS_TABLE", "Missing vocabulary object in policies.json.")
        raw_phases = raw.get("phases")
        if not isinstance(raw_phases, list) or not raw_phases or any(
            not isinstance(item, str) or not STATUS_VALUE_PATTERN.fullmatch(item) for item in raw_phases
        ):
            raise RuleError("INVALID_STATUS_TABLE", "Policy must declare valid transaction phases.")
        if len(raw_phases) != len(set(raw_phases)):
            raise RuleError("INVALID_STATUS_TABLE", "Transaction phases must be unique.")
        seen_statuses: set[str] = set()
        vocabulary = Vocabulary(
            tuple(raw_phases),
            _parse_status_dimension(raw, "execution", seen_statuses),
            _parse_status_dimension(raw, "match", seen_statuses),
            _parse_status_dimension(raw, "disposition", seen_statuses),
        )
        for name, expected in BRANCHED_ON.items():
            declared = getattr(vocabulary, name)
            if not declared or not set(expected) <= set(declared):
                raise RuleError("INVALID_STATUS_TABLE", f"Policy must declare {name}: {', '.join(expected)}")
        return vocabulary
    return _cached_policy_read("vocabulary", path, _build)


def _read_string_set(raw: dict, key: str, code: str) -> frozenset[str]:
    values = raw.get(key)
    if not isinstance(values, list) or not values or any(not isinstance(v, str) or not v.strip() for v in values):
        raise RuleError(code, f"Policy field {key} must be a nonempty list of strings.")
    if len(values) != len(set(values)):
        raise RuleError(code, f"Duplicate field declaration in {key}.")
    return frozenset(values)


def read_whitelist(path: Path | None = None) -> Whitelist:
    def _build(target: Path) -> Whitelist:
        raw = load_policies(target).get("whitelist")
        if not isinstance(raw, dict):
            raise RuleError("INVALID_WHITELIST", "Missing whitelist object in policies.json.")
        common = _read_string_set(raw, "common_required", "INVALID_WHITELIST")
        album = _read_string_set(raw, "album_required", "INVALID_WHITELIST")
        optional = _read_string_set(raw, "optional", "INVALID_WHITELIST")
        raw_omittable = raw.get("omittable", [])
        if not isinstance(raw_omittable, list) or any(not isinstance(v, str) or not v.strip() for v in raw_omittable):
            raise RuleError("INVALID_WHITELIST", "omittable must be a list of strings.")
        omittable = frozenset(raw_omittable)
        if (common & album) or (common & optional) or (album & optional):
            raise RuleError("INVALID_WHITELIST", "Duplicate field declaration across whitelist scopes.")
        if not omittable <= common:
            raise RuleError("INVALID_WHITELIST", "Omittable fields must belong to common_required.")
        return Whitelist(common | album | optional, common, album, omittable)
    return _cached_policy_read("whitelist", path, _build)


def read_allowed_genres(path: Path | None = None) -> frozenset[str]:
    def _build(target: Path) -> frozenset[str]:
        raw = load_policies(target).get("allowed_genres")
        if not isinstance(raw, list) or not raw or any(not isinstance(v, str) or not v.strip() for v in raw):
            raise RuleError("INVALID_GENRE_LIST", "allowed_genres must be a nonempty list of strings.")
        return frozenset(raw)
    return _cached_policy_read("genres", path, _build)


def read_report_categories(path: Path | None = None) -> tuple[str, ...]:
    def _build(target: Path) -> tuple[str, ...]:
        raw = load_policies(target).get("report_categories")
        if not isinstance(raw, list) or not raw or any(not isinstance(v, str) or not v.strip() for v in raw):
            raise RuleError("INVALID_REPORT_CATEGORIES", "report_categories must be a nonempty list of strings.")
        if len(raw) != len(set(raw)):
            raise RuleError("INVALID_REPORT_CATEGORIES", "Duplicate report category.")
        return tuple(raw)
    return _cached_policy_read("report_categories", path, _build)


# Path rendering reads these as one value each; schema CLI documents the value rules.
SINGLE_VALUED = ("TITLE", "DATE", "ALBUM", "LYRICS", "ORIGINALRELEASEDATE")
NUMBER_PAIRS = (("TRACKNUMBER", "TRACKTOTAL"), ("DISCNUMBER", "DISCTOTAL"), ("MOVEMENT", "MOVEMENTTOTAL"))
DATE_PATTERN = re.compile(r"\d{4}(?:-\d{2}(?:-\d{2})?)?", re.ASCII)
POSITIVE_INT_PATTERN = re.compile(r"\d+", re.ASCII)
FEATURING_PATTERN = re.compile(r"(?i)(?:^|[\s(（])(?:feat\.|ft\.|featuring\b|feat\s|ft\s)")
CV_PATTERN = re.compile(r"\(CV:\s*([^()\s][^()]*)\)")
CJK_INTERNAL_SPACE_PATTERN = re.compile(r"[\u4e00-\u9fff\u3040-\u30ff]\s+[\u4e00-\u9fff\u3040-\u30ff]")
PERSON_NAME_FIELDS = ("ARTIST", "ALBUMARTIST", "COMPOSER", "LYRICIST", "ARRANGER", "CONDUCTOR")
PERFORMANCE_PERSONNEL_ROLES = frozenset({"vocals", "featured artist", "voice synthesizer", "orchestra"})


def _has_apple_release_suffix(value: str) -> bool:
    head, sep, tail = value.rpartition("-")
    return bool(
        sep
        and head
        and head[-1].isspace()
        and tail
        and tail[0].isspace()
        and tail.lstrip() in ("Single", "EP")
    )


def _parse_performer_entry(value: str) -> tuple[str, str] | None:
    text = value.strip()
    if not text.endswith(")"):
        return None
    open_idx = text.rfind("(")
    if open_idx <= 0:
        return None
    role = text[open_idx + 1:-1]
    if not role or "(" in role or ")" in role:
        return None
    name = text[:open_idx].strip()
    return (name, role.strip()) if name else None


def _parse_personnel_entry(value: str) -> tuple[str, str] | None:
    text = value.strip()
    for idx, ch in enumerate(text):
        if ch == "-" and 0 < idx < len(text) - 1 and text[idx - 1].isspace() and text[idx + 1].isspace():
            name = text[:idx].strip()
            role = text[idx + 1:].strip()
            if name and role:
                return name, role
    return None


def valid_date(value: str) -> bool:
    if not DATE_PATTERN.fullmatch(value):
        return False
    components = [int(v) for v in value.split("-")]
    try:
        date(*(components + [1] * (3 - len(components))))
    except ValueError:
        return False
    return True


def _has_usable_values(tags: dict, key: str) -> bool:
    values = tags.get(key)
    return isinstance(values, list) and bool(values) and all(isinstance(v, str) and v.strip() for v in values)


def _number_pair_issues(tags: dict, pair: tuple[str, str]) -> list[dict]:
    issues = []
    numbers = {}
    for key in pair:
        if not _has_usable_values(tags, key):
            continue
        values = tags[key]
        if len(values) != 1 or not POSITIVE_INT_PATTERN.fullmatch(values[0]) or int(values[0]) < 1:
            issues.append({"code": "INVALID_NUMBER", "field": key})
        else:
            numbers[key] = int(values[0])
    current, total = pair
    if current in numbers and total in numbers and numbers[current] > numbers[total]:
        issues.append({"code": "NUMBER_EXCEEDS_TOTAL", "field": current})
    return issues


def _collect_credit_entries(
    tags: dict,
    field: str,
    parser,
    invalid_code: str,
    issues: list[dict],
) -> set[tuple[str, str]]:
    parsed: set[tuple[str, str]] = set()
    if not _has_usable_values(tags, field):
        return parsed
    for value in tags[field]:
        pair = parser(value)
        if pair is None:
            issues.append({"code": invalid_code, "field": field, "value": value})
            continue
        parsed.add((pair[0], pair[1].casefold()))
    return parsed


def _check_cv_credits(tags: dict, performers: set[tuple[str, str]], personnel: set[tuple[str, str]]) -> list[dict]:
    if not _has_usable_values(tags, "ARTIST"):
        return []
    issues: list[dict] = []
    for artist in tags["ARTIST"]:
        for cv_match in CV_PATTERN.finditer(artist):
            actor = cv_match.group(1).strip()
            if (actor, "vocals") not in performers or (actor, "vocals") not in personnel:
                issues.append({"code": "UNPAIRED_CV_CREDIT", "field": "ARTIST", "value": artist, "actor": actor})
    return issues


def _credit_pair_issues(tags: dict) -> list[dict]:
    issues: list[dict] = []
    performers = _collect_credit_entries(tags, "PERFORMER", _parse_performer_entry, "INVALID_PERFORMER_FORMAT", issues)
    personnel = _collect_credit_entries(tags, "PERSONNEL", _parse_personnel_entry, "INVALID_PERSONNEL_FORMAT", issues)
    for name, role in sorted(performers):
        if (name, role) not in personnel:
            issues.append({"code": "UNPAIRED_PERFORMER", "field": "PERFORMER", "value": f"{name} ({role})"})
    for name, role in sorted(personnel):
        if role in PERFORMANCE_PERSONNEL_ROLES and (name, role) not in performers:
            issues.append({"code": "UNPAIRED_PERFORMANCE_PERSONNEL", "field": "PERSONNEL", "value": f"{name} - {role}"})
    issues.extend(_check_cv_credits(tags, performers, personnel))
    return issues


def _cjk_name_space_issues(tags: dict) -> list[dict]:
    issues: list[dict] = []
    for key in PERSON_NAME_FIELDS:
        if _has_usable_values(tags, key):
            issues.extend(
                {"code": "CJK_NAME_INTERNAL_SPACE", "field": key, "value": value}
                for value in tags[key]
                if CJK_INTERNAL_SPACE_PATTERN.search(value)
            )
    for key, parser in (("PERFORMER", _parse_performer_entry), ("PERSONNEL", _parse_personnel_entry)):
        if not _has_usable_values(tags, key):
            continue
        for value in tags[key]:
            pair = parser(value)
            if pair is not None and CJK_INTERNAL_SPACE_PATTERN.search(pair[0]):
                issues.append({"code": "CJK_NAME_INTERNAL_SPACE", "field": key, "value": value})
    return issues


def _release_and_genre_issues(tags: dict, allowed_genres: frozenset[str] | None) -> list[dict]:
    issues: list[dict] = []
    if _has_usable_values(tags, "ARTIST"):
        issues.extend(
            {"code": "FEATURING_IN_ARTIST", "field": "ARTIST", "value": value}
            for value in tags["ARTIST"]
            if FEATURING_PATTERN.search(value)
        )
    if _has_usable_values(tags, "ALBUM"):
        issues.extend(
            {"code": "APPLE_RELEASE_SUFFIX", "field": "ALBUM", "value": value}
            for value in tags["ALBUM"]
            if _has_apple_release_suffix(value)
        )
    if allowed_genres is not None and _has_usable_values(tags, "GENRE"):
        issues.extend(
            {"code": "INVALID_GENRE", "field": "GENRE", "value": value}
            for value in tags["GENRE"]
            if value not in allowed_genres
        )
    return issues


def value_issues(tags: dict, allowed_genres: frozenset[str] | None = None) -> list[dict]:
    """Value rules shared by check-tags and render-paths, so a passing check always renders."""
    issues = [
        {"code": "MULTIPLE_VALUES", "field": key}
        for key in SINGLE_VALUED
        if _has_usable_values(tags, key) and len(tags[key]) != 1
    ]
    issues.extend(
        {"code": "INVALID_DATE", "field": key}
        for key in ("DATE", "ORIGINALRELEASEDATE")
        if _has_usable_values(tags, key) and len(tags[key]) == 1 and not valid_date(tags[key][0])
    )
    for pair in NUMBER_PAIRS:
        issues.extend(_number_pair_issues(tags, pair))
    issues.extend(_cjk_name_space_issues(tags))
    issues.extend(_release_and_genre_issues(tags, allowed_genres))
    issues.extend(_credit_pair_issues(tags))
    return issues


def _check_omissions(tags: dict, omissions: dict, whitelist: Whitelist) -> tuple[list[dict], dict]:
    issues = []
    accepted: dict = {}
    for key, reason in omissions.items():
        if key not in whitelist.omittable:
            issues.append({"code": "OMISSION_NOT_ALLOWED", "field": key})
        elif key in tags:
            issues.append({"code": "OMITTED_TAG_PRESENT", "field": key})
        elif not isinstance(reason, str) or not reason.strip():
            issues.append({"code": "MISSING_OMISSION_REASON", "field": key})
        else:
            accepted[key] = reason
    return issues, accepted


def _invalid_tag_values(values: object) -> bool:
    return not isinstance(values, list) or not values or any(not isinstance(v, str) or not v.strip() for v in values)


def _check_tag_entries(tags: dict, required: frozenset[str], accepted_omissions: dict, whitelist: Whitelist) -> list[dict]:
    issues = []
    for key in tags:
        if key not in whitelist.allowed:
            issues.append({"code": "UNKNOWN_TAG", "field": key})
    for key, values in tags.items():
        if _invalid_tag_values(values):
            issues.append({"code": "INVALID_TAG_VALUES", "field": key})
    for key in sorted(required):
        if key not in tags and key not in accepted_omissions:
            issues.append({"code": "MISSING_REQUIRED_TAG", "field": key})
    return issues


def check_tags(tags: dict, kind: str = "album", whitelist: Whitelist | None = None, *,
               omissions: dict | None = None, allowed_genres: frozenset[str] | None = None) -> dict:
    whitelist = whitelist or read_whitelist()
    genres = read_allowed_genres() if allowed_genres is None else allowed_genres
    if kind not in ("album", "singleton") or not isinstance(tags, dict):
        raise RuleError("INVALID_TAG_INPUT", "Use kind album/singleton and a canonical tag dictionary.")
    omissions = {} if omissions is None else omissions
    if not isinstance(omissions, dict):
        raise RuleError("INVALID_OMISSIONS", "omissions must map permitted missing fields to documented reasons.")
    issues, accepted_omissions = _check_omissions(tags, omissions, whitelist)
    required = whitelist.common_required | (whitelist.album_required if kind == "album" else frozenset())
    issues.extend(_check_tag_entries(tags, required, accepted_omissions, whitelist))
    if kind == "singleton":
        for key in sorted(whitelist.album_required):
            if key in tags:
                issues.append({"code": "KIND_MISMATCH", "field": key})
    issues.extend(value_issues(tags, genres))
    return {"ok": not issues, "scope": "canonical_fields_and_values_only", "issues": issues, "omissions": accepted_omissions}


def sanitize_component(value: str) -> str:
    if not isinstance(value, str):
        raise RuleError("INVALID_PATH_VALUE", "Path components must be strings.")
    value = value.replace(":", "：")
    value = "".join(" " if c in '\\/<>"|?*' or unicodedata.category(c) == "Cc" else c for c in value)
    value = re.sub(r"\s+", " ", value).strip().rstrip(" .")
    if not value:
        raise RuleError("EMPTY_PATH_COMPONENT", "Path component is empty after normalization.")
    if re.fullmatch(r"(?i)(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])", value.split(".", 1)[0].rstrip()):
        value = "_" + value
    return value


def scalar(tags: dict, key: str) -> str:
    values = tags.get(key)
    if not isinstance(values, list) or len(values) != 1 or not isinstance(values[0], str) or not values[0].strip():
        raise RuleError("INVALID_SCALAR_TAG", f"{key} needs one nonempty value to render a path.")
    return values[0]


def positive_number(tags: dict, key: str) -> int:
    value = scalar(tags, key)
    if not POSITIVE_INT_PATTERN.fullmatch(value) or int(value) < 1:
        raise RuleError("INVALID_NUMBER_TAG", f"{key} must be a positive integer without a slash.")
    return int(value)


def render_path(tags: dict, extension: str, kind: str = "album", whitelist: Whitelist | None = None, *, omissions: dict | None = None) -> str:
    checked = check_tags(tags, kind, whitelist, omissions=omissions)
    if not checked["ok"]:
        if any(issue["code"] == "KIND_MISMATCH" for issue in checked["issues"]):
            raise RuleError("KIND_MISMATCH", "A singleton has no album/track/disc fields.")
        raise RuleError("INVALID_TAGS", str(checked["issues"]))
    if not isinstance(extension, str) or not re.fullmatch(r"\.[a-z0-9]+", extension):
        raise RuleError("INVALID_EXTENSION", "Supply the actual planned audio extension in lowercase, including its dot.")
    title = scalar(tags, "TITLE")
    artist = " & ".join(tags["ARTIST"])
    release_date = scalar(tags, "DATE")
    if kind == "singleton":
        if any(k in tags for k in (whitelist or read_whitelist()).album_required):
            raise RuleError("KIND_MISMATCH", "A singleton has no album/track/disc fields.")
        return sanitize_component(f"[{artist}][{title}]") + extension
    album = scalar(tags, "ALBUM")
    album_artist = " & ".join(tags["ALBUMARTIST"])
    disc, disc_total = positive_number(tags, "DISCNUMBER"), positive_number(tags, "DISCTOTAL")
    track, _ = positive_number(tags, "TRACKNUMBER"), positive_number(tags, "TRACKTOTAL")
    prefix = f"{disc:02d}{track:02d}" if disc_total > 1 else f"{track:02d}"
    directory = sanitize_component(f"[{album_artist}][{album}][{release_date[:4]}]")
    filename = sanitize_component(f"{prefix} - {title} - {artist}") + extension
    return f"{directory}/{filename}"


def _validate_crop_box(crop: tuple[int, int, int, int], width: int, height: int) -> tuple[int, int, int, int]:
    if not isinstance(crop, (tuple, list)) or len(crop) != 4 or any(type(v) is not int for v in crop):
        raise RuleError("INVALID_CROP_BOX", "Crop box must contain four integers: (left, top, right, bottom).")
    left, top, right, bottom = crop
    if left < 0 or top < 0 or right > width or bottom > height or left >= right or top >= bottom:
        raise RuleError(
            "INVALID_CROP_BOX",
            f"Crop box {(left, top, right, bottom)} is outside EXIF-oriented dimensions {width}x{height} or empty.",
        )
    return left, top, right, bottom


def decode_image(source: Path | bytes, crop: tuple[int, int, int, int] | None = None) -> dict:
    """Decode raster pixels via Pillow and verify dimensions, optional crop box, and cover aspect ratio."""
    from PIL import Image, ImageOps

    try:
        stream = BytesIO(source) if isinstance(source, bytes) else source.open("rb")
        with stream, Image.open(stream) as raw:
            image_format = raw.format or "UNKNOWN"
            orientation = raw.getexif().get(274, 1)
            if orientation == 1:
                raw.load()
                src_width, src_height = raw.size
                mode = raw.mode
            else:
                transposed = ImageOps.exif_transpose(raw)
                try:
                    transposed.load()
                    src_width, src_height = transposed.size
                    mode = transposed.mode
                finally:
                    if transposed is not raw:
                        transposed.close()
    except (Image.DecompressionBombError, OSError, SyntaxError,
            ValueError, EOFError, struct.error, zlib.error) as error:
        raise RuleError("INVALID_IMAGE", f"Cannot decode image: {error}") from error
    if min(src_width, src_height) <= 0:
        raise RuleError("INVALID_IMAGE_DIMENSIONS", "Image dimensions must be positive.")
    width, height = src_width, src_height
    crop_meta: dict = {}
    if crop is not None:
        left, top, right, bottom = _validate_crop_box(crop, src_width, src_height)
        width, height = right - left, bottom - top
        crop_meta = {"source_width": src_width, "source_height": src_height, "crop_box": [left, top, right, bottom]}
    ok = max(width, height) * 5 <= min(width, height) * 7
    return {
        "ok": ok,
        "format": image_format,
        "mode": mode,
        **crop_meta,
        "width": width,
        "height": height,
        "ratio": max(width, height) / min(width, height),
        "pixels": width * height,
        "scope": "decoded_image",
        "full_decode_verified": True,
        "issues": [] if ok else [{"code": "COVER_RATIO_EXCEEDED"}],
    }


def inspect_cover(path: Path, crop: tuple[int, int, int, int] | None = None) -> dict:
    """Full image decode and cover geometry (or crop rectangle) check; does not prove release identity."""
    return decode_image(path, crop=crop)


CONTAINER_EXTENSIONS: dict[str, frozenset[str]] = {
    "flac": frozenset({".flac"}),
    "wav": frozenset({".wav"}),
    "aiff": frozenset({".aif", ".aiff", ".aifc"}),
    "mp3": frozenset({".mp3"}),
    "aac": frozenset({".aac"}),
    "ac3": frozenset({".ac3"}),
    "mp4": frozenset({".m4a", ".mp4", ".m4b", ".alac"}),
    "ogg": frozenset({".ogg", ".oga", ".opus", ".spx"}),
    "ape": frozenset({".ape"}),
    "wavpack": frozenset({".wv"}),
    "mpc": frozenset({".mpc", ".mp+", ".mpp"}),
    "tta": frozenset({".tta"}),
    "tak": frozenset({".tak"}),
    "ofr": frozenset({".ofr", ".ofs"}),
    "dsf": frozenset({".dsf"}),
    "dsdiff": frozenset({".dff", ".dsdiff"}),
    "asf": frozenset({".wma", ".asf"}),
}

FIXED_AUDIO_TYPES: dict[str, tuple[str, str, bool | None, bool]] = {
    "FLAC": ("flac", "flac", True, False),
    "OggFLAC": ("ogg", "flac", True, False),
    "OggVorbis": ("ogg", "vorbis", False, False),
    "OggOpus": ("ogg", "opus", False, False),
    "OggSpeex": ("ogg", "speex", False, False),
    "MP3": ("mp3", "mp3", False, False),
    "AAC": ("aac", "aac", False, False),
    "AC3": ("ac3", "ac3", False, False),
    "Musepack": ("mpc", "musepack", False, False),
    "MonkeysAudio": ("ape", "ape", True, False),
    "WavPack": ("wavpack", "wavpack", True, False),
    "TrueAudio": ("tta", "tta", True, False),
    "TAK": ("tak", "tak", True, False),
    "OptimFROG": ("ofr", "optimfrog", True, False),
    "DSF": ("dsf", "dsd", True, True),
    "DSDIFF": ("dsdiff", "dsd", True, True),
}


def _find_chunk(stream: BinaryIO, target_id: bytes, max_bytes: int, endian: str) -> bytes | None:
    while True:
        chunk_hdr = stream.read(8)
        if len(chunk_hdr) < 8:
            return None
        chunk_id, chunk_size = chunk_hdr[:4], struct.unpack(f"{endian}I", chunk_hdr[4:8])[0]
        if chunk_id == target_id:
            return stream.read(min(chunk_size, max_bytes))
        stream.seek(chunk_size + (chunk_size & 1), 1)


def _wav_extensible_codec(stream: BinaryIO) -> tuple[str, bool | None]:
    stream.seek(0)
    header = stream.read(12)
    if len(header) != 12 or header[:4] not in {b"RIFF", b"RF64"} or header[8:12] != b"WAVE":
        return "wav_extensible", None
    fmt_data = _find_chunk(stream, b"fmt ", 40, "<")
    if fmt_data is None or len(fmt_data) < 40:
        return "wav_extensible", None
    subfmt = struct.unpack("<I", fmt_data[24:28])[0]
    if subfmt == 1:
        return "pcm", True
    if subfmt == 3:
        return "pcm_float", True
    return f"wav_extensible_0x{subfmt:04x}", None


def _wav_codec(info: object, stream: BinaryIO) -> tuple[str, bool | None]:
    fmt = getattr(info, "audio_format", None)
    if fmt == 1:
        return "pcm", True
    if fmt == 3:
        return "pcm_float", True
    if fmt == 0xFFFE:
        return _wav_extensible_codec(stream)
    if isinstance(fmt, int):
        return f"wav_format_0x{fmt:04x}", False
    return "unknown", None


def _aifc_compression_codec(comp: bytes) -> tuple[str, bool | None]:
    if comp in {b"NONE", b"twos", b"sowt", b"in24", b"in32"}:
        return "pcm", True
    if comp in {b"fl32", b"FL32", b"fl64", b"FL64"}:
        return "pcm_float", True
    if comp == b"alac":
        return "alac", True
    label = comp.decode("latin1", errors="replace").strip().lower() or "unknown"
    return f"aifc_{label}", False


def _aiff_codec(stream: BinaryIO) -> tuple[str, bool | None]:
    stream.seek(0)
    header = stream.read(12)
    if len(header) != 12 or header[:4] != b"FORM" or header[8:12] != b"AIFC":
        return "pcm", True
    comm = _find_chunk(stream, b"COMM", 22, ">")
    if comm is None or len(comm) < 22:
        return "pcm", True
    return _aifc_compression_codec(comm[18:22])


def _mp4_codec(info: object) -> tuple[str, bool | None]:
    raw = (getattr(info, "codec", None) or "").strip()
    if not raw:
        raise RuleError("UNSUPPORTED_AUDIO_CONTAINER", "MP4 container has no recognized audio stream.")
    lowered = raw.lower()
    if lowered == "alac":
        return "alac", True
    if lowered == "flac":
        return "flac", True
    if lowered == "mp4a" or lowered.startswith("mp4a."):
        return "aac", False
    if lowered == "opus":
        return "opus", False
    if lowered == "ac-3":
        return "ac3", False
    if lowered == "ec-3":
        return "eac3", False
    return lowered, None


def _describe_picture(index: int, data: bytes, pic_type: int, mime: str | None,
                      description: str, issues: list[dict],
                      cover_cache: dict[str, dict] | None = None) -> dict:
    from mutagen import id3

    label = str(id3.PictureType(int(pic_type)))
    type_name = label.removeprefix("PictureType.").lower() if label.startswith("PictureType.") else "other"
    digest = hashlib.sha256(data).hexdigest()
    entry: dict = {
        "index": index,
        "type": int(pic_type),
        "type_name": type_name,
        "mime": mime or None,
        "description": description or "",
        "byte_length": len(data),
        "sha256": digest,
    }
    cached = cover_cache.get(digest) if cover_cache is not None else None
    if cached is not None:
        if cached["decoded"]:
            entry.update(cached["fields"])
        else:
            entry.update(decoded=False, full_decode_verified=False)
            issues.append({"code": "INVALID_EMBEDDED_IMAGE", "index": index, "detail": cached["detail"]})
        return entry
    try:
        decoded = decode_image(data)
        fields = {
            "decoded": True,
            "format": decoded["format"],
            "mode": decoded["mode"],
            "width": decoded["width"],
            "height": decoded["height"],
            "ratio": decoded["ratio"],
            "pixels": decoded["pixels"],
            "ratio_ok": decoded["ok"],
            "full_decode_verified": True,
        }
        entry.update(fields)
        if cover_cache is not None:
            cover_cache[digest] = {"decoded": True, "fields": fields}
    except RuleError as error:
        entry.update(decoded=False, full_decode_verified=False)
        detail = error.issue["detail"]
        issues.append({"code": "INVALID_EMBEDDED_IMAGE", "index": index, "detail": detail})
        if cover_cache is not None:
            cover_cache[digest] = {"decoded": False, "detail": detail}
    return entry


def _text_cue_entry(field: str, text: str, *, include_text: bool = True) -> dict:
    track_count = len(re.findall(r"(?im)^\s*TRACK\s+\d+\s+AUDIO\b", text))
    entry = {
        "kind": "tag_text",
        "field": field,
        "track_count": track_count,
        "sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
    }
    if include_text:
        entry["text"] = text
    return entry


def _extract_flac_cuesheet(audio: Any, embedded_cue: list[dict]) -> None:
    cuesheet = getattr(audio, "cuesheet", None)
    if cuesheet is None:
        return
    audio_tracks = [t for t in cuesheet.tracks if t.track_number not in (170, 255)]
    embedded_cue.append({
        "kind": "flac_cuesheet_block",
        "compact_disc": bool(cuesheet.compact_disc),
        "catalog_number": cuesheet.media_catalog_number.decode("ascii", errors="replace") or None,
        "track_count": len(audio_tracks),
        "tracks": [
            {
                "track_number": t.track_number,
                "start_offset_samples": t.start_offset,
                "isrc": t.isrc.decode("ascii", errors="replace") or None,
                "indexes": [{"number": idx.index_number, "offset_samples": idx.index_offset} for idx in t.indexes],
            }
            for t in audio_tracks
        ],
    })


def _append_text_cues(field: str, values: list[str], embedded_cue: list[dict], *, include_text: bool = True) -> None:
    for text_val in values:
        if text_val.strip():
            embedded_cue.append(_text_cue_entry(field, text_val, include_text=include_text))


def _decode_vorbis_picture(text_val: str, pictures: list[dict], issues: list[dict],
                           cover_cache: dict[str, dict] | None = None) -> None:
    import mutagen
    from mutagen import flac

    try:
        pic = flac.Picture(base64.b64decode(text_val, validate=True))
    except (mutagen.MutagenError, ValueError) as error:
        idx = len(pictures)
        pictures.append({"index": idx, "decoded": False, "full_decode_verified": False})
        issues.append({"code": "INVALID_EMBEDDED_IMAGE", "index": idx, "detail": str(error)})
    else:
        pictures.append(_describe_picture(len(pictures), pic.data, int(pic.type), pic.mime, pic.desc, issues, cover_cache))


def _extract_vorbis_tags(raw_tags, tags: dict[str, list[str]], embedded_cue: list[dict],
                         pictures: list[dict], issues: list[dict],
                         cover_cache: dict[str, dict] | None = None, *, include_cue_text: bool = True) -> None:
    for raw_key, raw_val in raw_tags:
        norm_key = str(raw_key).upper()
        text_val = str(raw_val)
        if norm_key == "METADATA_BLOCK_PICTURE":
            _decode_vorbis_picture(text_val, pictures, issues, cover_cache)
            continue
        tags.setdefault(norm_key, []).append(text_val)
        if norm_key == "CUESHEET" and text_val.strip():
            embedded_cue.append(_text_cue_entry(str(raw_key), text_val, include_text=include_cue_text))


def _extract_id3_text_frame(frame, tags: dict[str, list[str]], embedded_cue: list[dict], *, include_cue_text: bool = True) -> None:
    from mutagen import id3

    values = [str(v) for v in frame.text if str(v) != ""]
    if values:
        tags.setdefault(frame.HashKey, []).extend(values)
    if isinstance(frame, id3.TXXX) and frame.desc.strip().upper() == "CUESHEET":
        _append_text_cues(frame.HashKey, values, embedded_cue, include_text=include_cue_text)


def _extract_id3_tags(raw_tags: Any, tags: dict[str, list[str]], embedded_cue: list[dict],
                      pictures: list[dict], issues: list[dict],
                      cover_cache: dict[str, dict] | None = None, *, include_cue_text: bool = True) -> None:
    from mutagen import id3

    for frame in raw_tags.values():
        if isinstance(frame, id3.APIC):
            pictures.append(_describe_picture(len(pictures), frame.data, int(frame.type), frame.mime, frame.desc, issues, cover_cache))
        elif hasattr(frame, "text") and isinstance(frame.text, list):
            _extract_id3_text_frame(frame, tags, embedded_cue, include_cue_text=include_cue_text)
        elif isinstance(frame, id3.USLT) and frame.text:
            tags.setdefault(frame.HashKey, []).append(str(frame.text))


def _render_mp4_item(item) -> str:
    if isinstance(item, (bytes, bytearray)):
        return bytes(item).decode("utf-8", errors="replace")
    if isinstance(item, tuple) and len(item) == 2:
        return f"{item[0]}/{item[1]}" if item[1] else str(item[0])
    return str(item)


def _render_mp4_values(values) -> list[str]:
    if isinstance(values, bool):
        return ["1" if values else "0"]
    return [_render_mp4_item(item) for item in values]


def _extract_mp4_covers(values, pictures: list[dict], issues: list[dict],
                        cover_cache: dict[str, dict] | None = None) -> None:
    from mutagen import mp4

    mimes = {
        mp4.MP4Cover.FORMAT_PNG: "image/png",
        mp4.MP4Cover.FORMAT_JPEG: "image/jpeg",
    }
    for cover in values:
        mime = mimes.get(getattr(cover, "imageformat", None))
        pictures.append(_describe_picture(len(pictures), bytes(cover), 3, mime, "", issues, cover_cache))


def _extract_mp4_tags(raw_tags: Any, tags: dict[str, list[str]], embedded_cue: list[dict],
                      pictures: list[dict], issues: list[dict],
                      cover_cache: dict[str, dict] | None = None, *, include_cue_text: bool = True) -> None:
    for key, values in raw_tags.items():
        if key == "covr":
            _extract_mp4_covers(values, pictures, issues, cover_cache)
            continue
        rendered = _render_mp4_values(values)
        if rendered:
            tags[str(key)] = rendered
        if str(key).lower().endswith(":cuesheet"):
            _append_text_cues(str(key), rendered, embedded_cue, include_text=include_cue_text)


def _ape_picture_type(key_lower: str) -> int:
    if "front" in key_lower:
        return 3
    if "back" in key_lower:
        return 4
    return 0


def _handle_apev2_binary(key_str: str, item, pictures: list[dict], issues: list[dict],
                         cover_cache: dict[str, dict] | None = None) -> None:
    key_lower = key_str.lower()
    if not key_lower.startswith("cover art"):
        return
    raw_bytes = bytes(item.value)
    desc_bytes, sep, img_bytes = raw_bytes.partition(b"\x00")
    payload = img_bytes if sep else raw_bytes
    desc = desc_bytes.decode("utf-8", errors="replace") if sep else ""
    pic_type = _ape_picture_type(key_lower)
    pictures.append(_describe_picture(len(pictures), payload, pic_type, None, desc, issues, cover_cache))


def _extract_apev2_tags(raw_tags: Any, tags: dict[str, list[str]], embedded_cue: list[dict],
                        pictures: list[dict], issues: list[dict],
                        cover_cache: dict[str, dict] | None = None, *, include_cue_text: bool = True) -> None:
    from mutagen import apev2

    for key, item in raw_tags.items():
        key_str = str(key)
        if item.kind == apev2.BINARY:
            _handle_apev2_binary(key_str, item, pictures, issues, cover_cache)
            continue
        rendered = [str(v) for v in item if str(v) != ""]
        if rendered:
            tags[key_str] = rendered
        if key_str.strip().upper() == "CUESHEET":
            _append_text_cues(key_str, rendered, embedded_cue, include_text=include_cue_text)


def _extract_generic_tags(raw_tags, tags: dict[str, list[str]]) -> None:
    for key, values in raw_tags.items():
        items = values if isinstance(values, (list, tuple)) else [values]
        rendered = [str(v) for v in items if v is not None and str(v) != ""]
        if rendered:
            tags[str(key)] = rendered


def _extract_metadata(audio: Any, issues: list[dict],
                      cover_cache: dict[str, dict] | None = None,
                      *, include_cue_text: bool = True) -> tuple[str | None, dict[str, list[str]], list[dict], list[dict]]:
    from mutagen import apev2, id3, mp4

    tags: dict[str, list[str]] = {}
    embedded_cue: list[dict] = []
    pictures: list[dict] = []
    _extract_flac_cuesheet(audio, embedded_cue)
    for pic in getattr(audio, "pictures", None) or ():
        pictures.append(_describe_picture(len(pictures), pic.data, int(pic.type), pic.mime, pic.desc, issues, cover_cache))
    raw_tags = audio.tags
    if raw_tags is None:
        return None, tags, embedded_cue, pictures
    if hasattr(raw_tags, "vendor"):
        _extract_vorbis_tags(raw_tags, tags, embedded_cue, pictures, issues, cover_cache, include_cue_text=include_cue_text)
        return "vorbis", tags, embedded_cue, pictures
    if isinstance(raw_tags, id3.ID3):
        _extract_id3_tags(raw_tags, tags, embedded_cue, pictures, issues, cover_cache, include_cue_text=include_cue_text)
        return "id3", tags, embedded_cue, pictures
    if isinstance(raw_tags, mp4.MP4Tags):
        _extract_mp4_tags(raw_tags, tags, embedded_cue, pictures, issues, cover_cache, include_cue_text=include_cue_text)
        return "mp4", tags, embedded_cue, pictures
    if isinstance(raw_tags, apev2.APEv2):
        _extract_apev2_tags(raw_tags, tags, embedded_cue, pictures, issues, cover_cache, include_cue_text=include_cue_text)
        return "apev2", tags, embedded_cue, pictures
    _extract_generic_tags(raw_tags, tags)
    return type(raw_tags).__name__.lower(), tags, embedded_cue, pictures


def _detect_audio_format(audio: Any, stream: BinaryIO) -> tuple[str, str, bool | None, bool]:
    kind_name = type(audio).__name__
    if kind_name in {"ID3FileType", "APEv2File", "SMF", "OggTheora"}:
        raise RuleError("UNRECOGNIZED_AUDIO", f"Unsupported or non-audio stream type: {kind_name}")
    if kind_name in FIXED_AUDIO_TYPES:
        return FIXED_AUDIO_TYPES[kind_name]
    info = audio.info
    if kind_name == "WAVE":
        codec, lossless = _wav_codec(info, stream)
        return "wav", codec, lossless, False
    if kind_name == "AIFF":
        codec, lossless = _aiff_codec(stream)
        return "aiff", codec, lossless, False
    if kind_name == "MP4":
        codec, lossless = _mp4_codec(info)
        return "mp4", codec, lossless, False
    if kind_name == "ASF":
        codec_name = str(getattr(info, "codec_name", "") or getattr(info, "codec_type", ""))
        lossless = "lossless" in codec_name.lower()
        return "asf", ("wma_lossless" if lossless else "wma"), lossless, False
    raise RuleError("UNRECOGNIZED_AUDIO", f"Unsupported audio container type: {kind_name}")


def _positive_int(value: object) -> int | None:
    return int(value) if isinstance(value, int) and value > 0 else None


def _stream_summary(info: object) -> dict:
    length = getattr(info, "length", None)
    bitrate = getattr(info, "bitrate", None)
    total_samples = getattr(info, "total_samples", None)
    md5_raw = getattr(info, "md5_signature", None)
    return {
        "duration_seconds": float(length) if isinstance(length, (int, float)) else None,
        "sample_rate": _positive_int(getattr(info, "sample_rate", None)),
        "channels": _positive_int(getattr(info, "channels", None)),
        "bits_per_sample": _positive_int(getattr(info, "bits_per_sample", None)),
        "bitrate": int(bitrate) if isinstance(bitrate, (int, float)) and bitrate > 0 else None,
        "total_samples": int(total_samples) if isinstance(total_samples, int) and total_samples >= 0 else None,
        "md5_signature": f"{md5_raw:032x}" if isinstance(md5_raw, int) and md5_raw > 0 else None,
    }


def _audio_policy_action(container: str, codec: str, lossless: bool | None, dsd: bool) -> str:
    if dsd:
        return "keep_dsd"
    if lossless is False:
        return "keep_lossy"
    if lossless is True:
        return "reencode_flac" if container == "flac" and codec == "flac" else "convert_to_flac"
    return "review_required"


def inspect_audio(path: Path, *, cover_cache: dict[str, dict] | None = None,
                  include_cue_text: bool = True) -> dict:
    """Read-only audio container, codec, stream header, native tags, embedded CUE, and artwork inspection."""
    import mutagen

    try:
        with path.open("rb") as stream:
            audio = mutagen.File(stream)
            if audio is None:
                raise RuleError("UNRECOGNIZED_AUDIO", "Unrecognized audio container or stream header.")
            container, codec, lossless, dsd = _detect_audio_format(audio, stream)
            issues: list[dict] = []
            extension = path.suffix.lower()
            expected_exts = CONTAINER_EXTENSIONS.get(container, frozenset())
            extension_matches = bool(extension and extension in expected_exts)
            if not extension_matches:
                issues.append({"code": "CONTAINER_EXTENSION_MISMATCH", "extension": extension, "container": container})
            tag_format, tags, embedded_cue, pictures = _extract_metadata(
                audio, issues, cover_cache, include_cue_text=include_cue_text,
            )
            return {
                "ok": not issues,
                "container": container,
                "codec": codec,
                "lossless": lossless,
                "dsd": dsd,
                "policy_action": _audio_policy_action(container, codec, lossless, dsd),
                "extension": extension,
                "extension_matches_container": extension_matches,
                "stream": _stream_summary(audio.info),
                "tag_format": tag_format,
                "tags": tags,
                "embedded_cue": embedded_cue,
                "pictures": pictures,
                "scope": "header_and_metadata_only",
                "full_audio_decode_verified": False,
                "issues": issues,
            }
    except RuleError:
        raise
    except (mutagen.MutagenError, OSError, EOFError, struct.error, ValueError) as error:
        raise RuleError("INVALID_AUDIO", f"Cannot parse audio container or metadata: {error}") from error
