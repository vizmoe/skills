from __future__ import annotations

import hashlib
import io
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
import wave
import zipfile

from mutagen import flac
from PIL import Image

ROOT = Path(__file__).resolve().parents[3]
SCRIPTS = ROOT / "skills/musagetes/scripts"
sys.path.insert(0, str(SCRIPTS))
import library_guard as guard
import music_rules as rules


def base_album_tags() -> dict[str, list[str]]:
    return {
        "TITLE": ["雨"],
        "ARTIST": ["麻枝准"],
        "DATE": ["2024-02-29"],
        "COUNTRY": ["Japan"],
        "GENRE": ["J-Pop"],
        "ALBUM": ["作品"],
        "ALBUMARTIST": ["麻枝准"],
        "TRACKNUMBER": ["01"],
        "TRACKTOTAL": ["02"],
        "DISCNUMBER": ["01"],
        "DISCTOTAL": ["01"],
    }


def make_flac_bytes(tags: dict[str, list[str]], cover_bytes: bytes | None = None) -> bytes:
    """Create a minimal valid FLAC file in memory via mutagen + minimal STREAMINFO."""
    # 42-byte minimal valid FLAC (fLaC + last STREAMINFO block for 1 sample @ 44100 Hz 16-bit mono)
    streaminfo = (
        bytes([0x80, 0x00, 0x00, 0x22])  # last metadata block, type 0 (STREAMINFO), length 34
        + b"\x10\x00\x10\x00"  # min/max blocksize 4096
        + b"\x00\x00\x00\x00\x00\x00"  # min/max framesize
        + b"\x0a\xc4\x40\xf0\x00\x00\x00\x01"  # 44100 Hz, 1ch, 16-bit, 1 sample
        + (b"\x00" * 16)  # md5
    )
    minimal_frame = b"\xff\xf8\x69\x08\x00\x00\xbf\x03\x69"
    with tempfile.NamedTemporaryFile(suffix=".flac", delete=False) as handle:
        path = Path(handle.name)
        handle.write(b"fLaC" + streaminfo + minimal_frame)
    try:
        audio = flac.FLAC(path)
        for key, values in tags.items():
            audio[key] = values
        if cover_bytes is not None:
            pic = flac.Picture()
            pic.type = 3
            pic.mime = "image/png"
            pic.data = cover_bytes
            audio.add_picture(pic)
        audio.save()
        return path.read_bytes()
    finally:
        path.unlink(missing_ok=True)


def make_png_bytes(size: int = 100) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (size, size), (40, 80, 120)).save(buf, format="PNG")
    return buf.getvalue()


class MechanicalTagChecksTests(unittest.TestCase):
    def test_singleton_kind_mismatch_caught_by_check_tags(self):
        checked = rules.check_tags(base_album_tags(), kind="singleton")
        self.assertFalse(checked["ok"])
        self.assertIn("KIND_MISMATCH", {i["code"] for i in checked["issues"]})

    def test_lyrics_and_originalreleasedate_rules(self):
        bad_lyrics = rules.check_tags(base_album_tags() | {"LYRICS": ["a", "b"]})
        self.assertIn({"code": "MULTIPLE_VALUES", "field": "LYRICS"}, bad_lyrics["issues"])
        bad_orig_date = rules.check_tags(base_album_tags() | {"ORIGINALRELEASEDATE": ["2023-02-29"]})
        self.assertIn({"code": "INVALID_DATE", "field": "ORIGINALRELEASEDATE"}, bad_orig_date["issues"])
        good = rules.check_tags(base_album_tags() | {"LYRICS": ["line1\nline2"], "ORIGINALRELEASEDATE": ["2020-05-01"]})
        self.assertTrue(good["ok"], good)

    def test_movement_pair_validation(self):
        bad = rules.check_tags(base_album_tags() | {"MOVEMENT": ["4"], "MOVEMENTTOTAL": ["3"]})
        self.assertIn({"code": "NUMBER_EXCEEDS_TOTAL", "field": "MOVEMENT"}, bad["issues"])
        good = rules.check_tags(base_album_tags() | {"MOVEMENT": ["2"], "MOVEMENTTOTAL": ["3"]})
        self.assertTrue(good["ok"], good)

    def test_performer_personnel_and_cv_pairing(self):
        unpaired_perf = rules.check_tags(base_album_tags() | {"PERFORMER": ["早見沙織 (vocals)"]})
        self.assertIn("UNPAIRED_PERFORMER", {i["code"] for i in unpaired_perf["issues"]})

        unpaired_cv = rules.check_tags(base_album_tags() | {"ARTIST": ["月見ヤチヨ (CV: 早見沙織)"]})
        self.assertIn("UNPAIRED_CV_CREDIT", {i["code"] for i in unpaired_cv["issues"]})

        non_perf_personnel = rules.check_tags(base_album_tags() | {"PERSONNEL": ["麻枝准 - Producer"]})
        self.assertTrue(non_perf_personnel["ok"], non_perf_personnel)

        valid_cv = rules.check_tags(base_album_tags() | {
            "ARTIST": ["月見ヤチヨ (CV: 早見沙織)"],
            "PERFORMER": ["早見沙織 (vocals)"],
            "PERSONNEL": ["早見沙織 - Vocals", "麻枝准 - Producer"],
        })
        self.assertTrue(valid_cv["ok"], valid_cv)

    def test_featuring_in_artist_apple_suffix_and_genre_control(self):
        feat_bad = rules.check_tags(base_album_tags() | {"ARTIST": ["Artist feat. Guest"]})
        self.assertIn("FEATURING_IN_ARTIST", {i["code"] for i in feat_bad["issues"]})

        suffix_bad = rules.check_tags(base_album_tags() | {"ALBUM": ["Track - Single"]})
        self.assertIn("APPLE_RELEASE_SUFFIX", {i["code"] for i in suffix_bad["issues"]})

        genre_bad = rules.check_tags(base_album_tags() | {"GENRE": ["NotARealAppleGenre"]})
        self.assertIn("INVALID_GENRE", {i["code"] for i in genre_bad["issues"]})

        vocaloid_ok = rules.check_tags(base_album_tags() | {"GENRE": ["J-Pop", "Vocaloid"]})
        self.assertTrue(vocaloid_ok["ok"], vocaloid_ok)

    def test_cjk_name_internal_space_caught_and_allowed_forms_pass(self):
        for field, bad_val in (
            ("ARTIST", ["麻枝 准"]),
            ("ALBUMARTIST", ["麻枝\u3000准"]),
            ("COMPOSER", ["澤野\u00a0弘之"]),
            ("ARTIST", ["月見ヤチヨ (CV: 早見 沙織)"]),
        ):
            with self.subTest(field=field, bad_val=bad_val):
                res = rules.check_tags(base_album_tags() | {field: bad_val})
                self.assertIn("CJK_NAME_INTERNAL_SPACE", {i["code"] for i in res["issues"]})

        bad_credit = rules.check_tags(base_album_tags() | {
            "PERFORMER": ["早見 沙織 (vocals)"],
            "PERSONNEL": ["早見 沙織 - Vocals"],
        })
        cjk_fields = {i["field"] for i in bad_credit["issues"] if i["code"] == "CJK_NAME_INTERNAL_SPACE"}
        self.assertEqual(cjk_fields, {"PERFORMER", "PERSONNEL"})

        for good_tags in (
            base_album_tags() | {"ARTIST": ["麻枝准", "熊木杏里"], "ALBUMARTIST": ["麻枝准"]},
            base_album_tags() | {"ARTIST": ["John Williams"], "ALBUMARTIST": ["Simon & Garfunkel"]},
            base_album_tags() | {"ARTIST": ["NHK 交響楽団"]},
            base_album_tags() | {
                "ARTIST": ["月見ヤチヨ (CV: 早見沙織)"],
                "PERFORMER": ["早見沙織 (vocals)"],
                "PERSONNEL": ["早見沙織 - Vocals"],
            },
        ):
            res = rules.check_tags(good_tags)
            self.assertTrue(res["ok"], res)

    def test_inspect_audio_emits_policy_action(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            wav_path = root / "track.wav"
            with wave.open(str(wav_path), "wb") as wf:
                wf.setnchannels(1)
                wf.setsampwidth(2)
                wf.setframerate(44100)
                wf.writeframes(b"\x00\x00" * 16)
            self.assertEqual(rules.inspect_audio(wav_path)["policy_action"], "convert_to_flac")
            flac_path = root / "track.flac"
            flac_path.write_bytes(make_flac_bytes(base_album_tags()))
            self.assertEqual(rules.inspect_audio(flac_path)["policy_action"], "reencode_flac")


class GuardNewSubcommandsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()

    def test_check_cue_catches_escape_and_accepts_valid_cue(self):
        (self.root / "album").mkdir()
        (self.root / "album/disc.flac").write_bytes(b"audio")
        good = self.root / "album/good.cue"
        good.write_text('FILE "disc.flac" WAVE\n  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n', encoding="utf-8")
        res_good = guard.check_cue(self.root, "album/good.cue")
        self.assertTrue(res_good["ok"], res_good)

        evil = self.root / "album/evil.cue"
        evil.write_text('FILE "../../outside.wav" WAVE\n  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n', encoding="utf-8")
        res_evil = guard.check_cue(self.root, "album/evil.cue")
        self.assertFalse(res_evil["ok"])
        self.assertIn("CUE_PATH_ESCAPE", {i["code"] for i in res_evil["issues"]})

    def test_check_archive_catches_traversal_and_classifies_video_bonus(self):
        safe_zip = self.root / "safe.zip"
        with zipfile.ZipFile(safe_zip, "w") as zf:
            zf.writestr("CD1/01.flac", b"audio")
            zf.writestr("DVD/VIDEO_TS/VTS_01_1.VOB", b"video")
            zf.writestr("CD1/booklet.jpg", b"scan")
        res_safe = guard.check_archive(self.root, "safe.zip")
        self.assertTrue(res_safe["ok"], res_safe)
        self.assertEqual(res_safe["categories"]["audio"], ["CD1/01.flac"])
        self.assertEqual(res_safe["categories"]["video_bonus"], ["DVD/VIDEO_TS/VTS_01_1.VOB"])
        self.assertEqual(res_safe["categories"]["sidecar"], ["CD1/booklet.jpg"])

        evil_zip = self.root / "evil.zip"
        with zipfile.ZipFile(evil_zip, "w") as zf:
            zf.writestr("../escape.flac", b"evil")
        res_evil = guard.check_archive(self.root, "evil.zip")
        self.assertFalse(res_evil["ok"])
        self.assertIn("ARCHIVE_PATH_ESCAPE", {i["code"] for i in res_evil["issues"]})

    def test_check_readback_verifies_real_tags_and_cover(self):
        cover = make_png_bytes()
        cover_sha = hashlib.sha256(cover).hexdigest()
        tags = base_album_tags()
        track = self.root / "track.flac"
        track.write_bytes(make_flac_bytes(tags, cover))
        ok_res = guard.check_readback(self.root, {
            "audio": "track.flac",
            "kind": "album",
            "expected_tags": tags,
            "require_cover": True,
            "expected_cover_sha256": cover_sha,
        })
        self.assertTrue(ok_res["ok"], ok_res)

        dirty = self.root / "dirty.flac"
        dirty.write_bytes(make_flac_bytes(tags | {"ROONALBUMTAG": ["junk"]}))
        bad_res = guard.check_readback(self.root, {
            "audio": "dirty.flac",
            "kind": "album",
            "expected_tags": tags,
            "require_cover": True,
        })
        self.assertFalse(bad_res["ok"])
        codes = {i["code"] for i in bad_res["issues"]}
        self.assertIn("READBACK_UNEXPECTED_TAG", codes)
        self.assertIn("READBACK_MISSING_COVER", codes)

    def test_render_paths_rejects_video_bonus_counted_in_disctotal(self):
        cd1 = self.root / "Album_OST/CD1/01.flac"
        cd2 = self.root / "Album_OST/CD2/01.flac"
        dvd = self.root / "Album_OST/DVD_Bonus/VIDEO_TS/VTS_01_1.VOB"
        cd1.parent.mkdir(parents=True)
        cd2.parent.mkdir(parents=True)
        dvd.parent.mkdir(parents=True)
        cd1.write_bytes(b"cd1")
        cd2.write_bytes(b"cd2")
        dvd.write_bytes(b"vob")
        sha1 = hashlib.sha256(b"cd1").hexdigest()
        sha2 = hashlib.sha256(b"cd2").hexdigest()

        def make_req(disc_total: str) -> dict:
            return {
                "tracks": [
                    {
                        "source": "Album_OST/CD1/01.flac",
                        "source_sha256": sha1,
                        "kind": "album",
                        "extension": ".flac",
                        "operation": "create",
                        "tags": base_album_tags() | {"DISCNUMBER": ["1"], "DISCTOTAL": [disc_total]},
                    },
                    {
                        "source": "Album_OST/CD2/01.flac",
                        "source_sha256": sha2,
                        "kind": "album",
                        "extension": ".flac",
                        "operation": "create",
                        "tags": base_album_tags() | {"DISCNUMBER": ["2"], "DISCTOTAL": [disc_total]},
                    },
                ]
            }

        req_with_video = make_req("3")
        with self.assertRaises(guard.GuardError) as ctx:
            guard.render_paths(self.root, req_with_video)
        self.assertEqual(ctx.exception.issue["code"], "VIDEO_BONUS_COUNTED_IN_DISCTOTAL")

        fixed = guard.render_paths(self.root, make_req("2"))
        self.assertEqual(
            [e["target"] for e in fixed["entries"]],
            [
                "[麻枝准][作品][2024]/0101 - 雨 - 麻枝准.flac",
                "[麻枝准][作品][2024]/0201 - 雨 - 麻枝准.flac",
            ],
        )

        # Without VIDEO_TS/BDMV, missing disc 3 (DISCTOTAL=3) must not false-positive.
        shutil.rmtree(self.root / "Album_OST/DVD_Bonus")
        no_dvd = guard.render_paths(self.root, make_req("3"))
        self.assertEqual(len(no_dvd["entries"]), 2)


class CliSchemaAndParityTests(unittest.TestCase):
    def test_all_scripts_support_schema_and_dual_source_enforcement(self):
        out = subprocess.run([sys.executable, "-B", str(SCRIPTS / "library_guard.py"), "schema"],
                             text=True, capture_output=True, check=True)
        parsed = json.loads(out.stdout)
        self.assertTrue(parsed["ok"])
        subparsers = next(a for a in guard._build_parser()._actions if isinstance(a.choices, dict))
        self.assertEqual(set(parsed["commands"]), set(subparsers.choices))

        for name in ("source-throttle.py", "search-ledger.py", "cleanup-audit.py", "report-audit.py"):
            with self.subTest(script=name):
                res = subprocess.run([sys.executable, "-B", str(SCRIPTS / name), "--schema"],
                                     text=True, capture_output=True, check=True)
                data = json.loads(res.stdout)
                self.assertEqual(data["script"], name)

        single_source = {
            "routes": [{
                "id": "mb-1",
                "source": "musicbrainz-release",
                "required": True,
                "attempts": [{
                    "query": "release:Test",
                    "syntax_valid": True,
                    "response_valid": True,
                    "http_status": 200,
                    "result_count": 1,
                    "pages_complete": True,
                }],
            }]
        }
        res_missing = subprocess.run(
            [sys.executable, "-B", str(SCRIPTS / "search-ledger.py"), "--input", "-", "--require-dual-source"],
            input=json.dumps(single_source), text=True, capture_output=True,
        )
        self.assertEqual(res_missing.returncode, 1)
        payload = json.loads(res_missing.stdout)
        self.assertFalse(payload["coverage_complete"])
        self.assertEqual(payload["missing_sources"], ["apple"])

    def test_guard_schema_matches_validators_and_suppresses_pycache(self):
        cp = guard.guard_schema("check-paths")["schema"]["input_schema"]
        self.assertEqual(cp["schema_version"], 1)
        self.assertEqual(cp["entries"][0]["operation"], "create|keep")
        rp = guard.guard_schema("render-paths")["schema"]["input_schema"]
        self.assertEqual(rp["tracks"][0]["operation"], "create|keep")
        cs = guard.guard_schema("check-sidecars")["schema"]["input_schema"]
        self.assertEqual(cs["schema_version"], 1)
        self.assertEqual(set(cs["cover_source"].split("|")), set(guard.COVER_SOURCES))
        self.assertIn("sha256", cs["entries"][0])

        with tempfile.TemporaryDirectory() as tmp:
            scripts_copy = Path(tmp) / "scripts"
            shutil.copytree(SCRIPTS, scripts_copy, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
            for cmd in (
                [sys.executable, str(scripts_copy / "library_guard.py"), "schema"],
                [sys.executable, str(scripts_copy / "report-audit.py"), "--schema"],
                [sys.executable, str(scripts_copy / "cleanup-audit.py"), "--schema"],
            ):
                res = subprocess.run(cmd, text=True, capture_output=True, check=True)
                self.assertTrue(json.loads(res.stdout))
            self.assertEqual(list(scripts_copy.rglob("__pycache__")), [])

    def test_documented_library_guard_subcommands_exist_in_cli(self):
        subparsers = next(a for a in guard._build_parser()._actions if isinstance(a.choices, dict))
        cli_cmds = set(subparsers.choices)
        skill_dir = SCRIPTS.parent
        for md in sorted(skill_dir.rglob("*.md")):
            text = md.read_text(encoding="utf-8")
            for cmd in re.findall(r'library_guard\.py["\']?\s+([a-z][a-z0-9-]+)', text):
                self.assertIn(cmd, cli_cmds, f"{md.name} references nonexistent library_guard subcommand: {cmd}")


if __name__ == "__main__":
    unittest.main()
