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
from unittest import mock
import urllib.error
import warnings
import wave
import zipfile

from mutagen import flac
from PIL import Image

ROOT = Path(__file__).resolve().parents[3]
SCRIPTS = ROOT / "skills/musagetes/scripts"
sys.path.insert(0, str(SCRIPTS))
import album_pipeline as pipeline
import library_guard as guard


def _make_image(fmt: str = "PNG", width: int = 200, height: int = 200) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (width, height), (30, 80, 140)).save(buf, format=fmt)
    return buf.getvalue()


def _make_wav(path: Path, *, frames: int = 4410, sample_rate: int = 44100, channels: int = 2, sampwidth: int = 2) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    # Deterministic non-silent waveform so FLAC MD5 signature is non-zero.
    sample = (b"\x10\x00\xf0\xff" * (channels // 2 or 1)) if sampwidth == 2 else (b"\x10\x20\x00" * channels)
    with wave.open(str(path), "wb") as writer:
        writer.setnchannels(channels)
        writer.setsampwidth(sampwidth)
        writer.setframerate(sample_rate)
        writer.writeframes(sample * frames)


def _make_minimal_flac(tags: dict[str, list[str]] | None = None, cover: bytes | None = None) -> bytes:
    # Minimal valid FLAC container with deterministic non-zero STREAMINFO MD5.
    md5_bytes = bytes.fromhex("0123456789abcdef0123456789abcdef")
    streaminfo = (
        bytes([0x80, 0x00, 0x00, 0x22])
        + b"\x10\x00\x10\x00"
        + b"\x00\x00\x00\x00\x00\x00"
        + b"\x0a\xc4\x40\xf0\x00\x00\x00\x01"
        + md5_bytes
    )
    frame = b"\xff\xf8\x69\x08\x00\x00\xbf\x03\x69"
    with tempfile.NamedTemporaryFile(suffix=".flac", delete=False) as handle:
        path = Path(handle.name)
        handle.write(b"fLaC" + streaminfo + frame)
    try:
        audio = flac.FLAC(path)
        for key, vals in (tags or {}).items():
            audio[key] = vals
        if cover is not None:
            pic = flac.Picture()
            pic.type = 3
            pic.mime = "image/png"
            pic.data = cover
            audio.add_picture(pic)
        audio.save()
        return path.read_bytes()
    finally:
        path.unlink(missing_ok=True)


def _valid_tags(track: int = 1, total: int = 2, *, title: str | None = None) -> dict[str, list[str]]:
    return {
        "TITLE": [title or f"Song {track}"],
        "ARTIST": ["麻枝准"],
        "DATE": ["2025-04-01"],
        "COUNTRY": ["Japan"],
        "GENRE": ["Soundtrack"],
        "ALBUM": ["Test Suite OST"],
        "ALBUMARTIST": ["麻枝准"],
        "TRACKNUMBER": [f"{track:02d}"],
        "TRACKTOTAL": [f"{total:02d}"],
        "DISCNUMBER": ["01"],
        "DISCTOTAL": ["01"],
    }


class AlbumPipelineSchemaAndHygieneTests(unittest.TestCase):
    def test_schema_matches_parser_docs_and_lazy_imports(self):
        res = subprocess.run(
            [sys.executable, "-B", str(SCRIPTS / "album_pipeline.py"), "schema"],
            text=True, capture_output=True, check=True,
        )
        parsed = json.loads(res.stdout)
        self.assertTrue(parsed["ok"])
        subparsers = next(a for a in pipeline._build_parser()._actions if isinstance(a.choices, dict))
        self.assertEqual(set(parsed["commands"]), set(subparsers.choices))

        single = subprocess.run(
            [sys.executable, "-B", str(SCRIPTS / "album_pipeline.py"), "schema", "stage-album"],
            text=True, capture_output=True, check=True,
        )
        self.assertEqual(json.loads(single.stdout)["command"], "stage-album")

        bad_cmd = subprocess.run(
            [sys.executable, "-B", str(SCRIPTS / "album_pipeline.py"), "schema", "nonexistent"],
            text=True, capture_output=True,
        )
        self.assertEqual(bad_cmd.returncode, 2)
        self.assertEqual(json.loads(bad_cmd.stdout)["error"], "UNKNOWN_COMMAND")

        # Every documented album_pipeline.py subcommand in SKILL.md/references exists in CLI.
        cli_cmds = set(subparsers.choices)
        for md in sorted(SCRIPTS.parent.rglob("*.md")):
            for cmd in re.findall(r'album_pipeline\.py["\']?\s+([a-z][a-z0-9-]+)', md.read_text(encoding="utf-8")):
                self.assertIn(cmd, cli_cmds, f"{md.name} mentions unknown album_pipeline subcommand: {cmd}")

        # Lazy import check: schema loads zero heavy packages (and defers pipeline_publish).
        probe = (
            "import sys; sys.path.insert(0, %r); "
            "import album_pipeline; album_pipeline.pipeline_schema(); "
            "heavy = [m for m in ('mutagen', 'PIL', 'yaml', 'zipfile', 'tarfile', 'pipeline_publish') if m in sys.modules]; "
            "print(','.join(heavy))"
        ) % str(SCRIPTS)
        lazy = subprocess.run([sys.executable, "-B", "-c", probe], text=True, capture_output=True, check=True)
        self.assertEqual(lazy.stdout.strip(), "", f"Unexpected eager imports: {lazy.stdout.strip()}")

        # Running without -B leaves zero __pycache__ in scripts directory.
        with tempfile.TemporaryDirectory() as tmp:
            scripts_copy = Path(tmp) / "scripts"
            shutil.copytree(SCRIPTS, scripts_copy, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
            out = subprocess.run(
                [sys.executable, str(scripts_copy / "album_pipeline.py"), "--schema"],
                text=True, capture_output=True, check=True,
            )
            self.assertEqual(json.loads(out.stdout)["script"], "album_pipeline.py")
            self.assertEqual(list(scripts_copy.rglob("__pycache__")), [])


class PrepareAudioTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()

    def test_prepare_audio_portable_branches_and_cleanup(self):
        # Album 1: FLAC (reencode_flac), WAV (convert_to_flac), MP3 (keep_lossy)
        (self.root / "Alb1").mkdir()
        src_flac = self.root / "Alb1/01.flac"
        src_flac.write_bytes(_make_minimal_flac(_valid_tags(1, 3)))
        src_wav = self.root / "Alb1/02.wav"
        _make_wav(src_wav, frames=400)
        src_mp3 = self.root / "Alb1/03.mp3"
        # Two valid 128 kbps 44.1 kHz MPEG1 Layer3 frames (417 bytes each) so mutagen parses cleanly.
        src_mp3.write_bytes((b"\xff\xfb\x90\x00" + b"\x00" * 413) * 2)
        # Non-audio folder & blocked trap folder should be skipped cleanly.
        (self.root / "OnlyScans").mkdir()
        (self.root / "OnlyScans/front.jpg").write_bytes(_make_image("JPEG"))
        (self.root / "Trap").mkdir()
        (self.root / "Trap/bad.cue").write_bytes(b'FILE "../../escape.wav" WAVE\n  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n')

        part = guard.partition(self.root, run_id="run-prep")

        def fake_flac_or_pipe(cmd, *args, **kwargs):
            # Emulate flac -t and flac -8 writing a valid minimal FLAC.
            if cmd[0] == "flac" and "-t" in cmd:
                return subprocess.CompletedProcess(cmd, 0, "", "")
            if cmd[0] == "flac" and "-o" in cmd:
                out_path = Path(cmd[cmd.index("-o") + 1])
                out_path.write_bytes(_make_minimal_flac(_valid_tags(1, 3)))
                return subprocess.CompletedProcess(cmd, 0, "", "")
            raise AssertionError(f"Unexpected subprocess.run: {cmd}")

        def fake_pipe(src_p: Path, dst_p: Path):
            dst_p.write_bytes(_make_minimal_flac(_valid_tags(2, 3)))

        with (
            mock.patch.object(pipeline, "_require_binary", return_value=None),
            mock.patch.object(pipeline.subprocess, "run", side_effect=fake_flac_or_pipe),
            mock.patch.object(pipeline, "_pipe_lossless_to_flac", side_effect=fake_pipe),
            mock.patch.object(pipeline, "_stream_pcm_sha256", return_value=("a" * 64, 4096, "ffmpeg -v error ...")),
        ):
            res = pipeline.prepare_audio(self.root, "run-prep", part, jobs=2)

        self.assertTrue(res["ok"], res)
        self.assertEqual(len(res["albums"]), 1)
        self.assertEqual(res["albums"][0]["staged_count"], 3)
        skip_reasons = {s["reason"] for s in res["skipped"]}
        self.assertEqual(skip_reasons, {"no_audio_candidates", "not_parallel_safe"})
        prep_json = json.loads((self.root / res["albums"][0]["audio_prep_path"]).read_text(encoding="utf-8"))
        actions = {t["policy_action"] for t in prep_json["tracks"]}
        self.assertEqual(actions, {"reencode_flac", "convert_to_flac", "keep_lossy"})
        # Originals must stay completely untouched.
        self.assertTrue(src_flac.is_file() and src_wav.is_file() and src_mp3.is_file())

    def test_prepare_audio_cue_pregap_review_and_split_mock(self):
        # Disc with Track 01 non-zero INDEX 01 must return CUE_TRACK01_PREGAP_REVIEW without splitting.
        (self.root / "PregapAlbum").mkdir()
        _make_wav(self.root / "PregapAlbum/disc.wav", frames=2000)
        (self.root / "PregapAlbum/disc.cue").write_text(
            'FILE "disc.wav" WAVE\n'
            "  TRACK 01 AUDIO\n"
            "    INDEX 00 00:00:00\n"
            "    INDEX 01 00:00:32\n"
            "  TRACK 02 AUDIO\n"
            "    INDEX 01 00:01:00\n",
            encoding="utf-8",
        )
        # Normal UTF-8 BOM CUE image.
        (self.root / "NormalCue").mkdir()
        _make_wav(self.root / "NormalCue/disc.wav", frames=2000)
        (self.root / "NormalCue/disc.cue").write_bytes(
            b"\xef\xbb\xbf"
            + (
                'FILE "disc.wav" WAVE\n'
                "  TRACK 01 AUDIO\n"
                "    INDEX 01 00:00:00\n"
                "  TRACK 02 AUDIO\n"
                "    INDEX 01 00:00:30\n"
            ).encode("utf-8")
        )
        part = guard.partition(self.root, run_id="run-cue")

        def fake_run(cmd, *args, **kwargs):
            if cmd[0] == "shnsplit":
                out_dir = Path(cmd[cmd.index("-d") + 1])
                for i in (1, 2):
                    (out_dir / f"{i:02d}.flac").write_bytes(_make_minimal_flac())
                return subprocess.CompletedProcess(cmd, 0, "", "")
            if cmd[0] == "flac" and "-t" in cmd:
                return subprocess.CompletedProcess(cmd, 0, "", "")
            raise AssertionError(f"Unexpected cmd: {cmd}")

        with (
            mock.patch.object(pipeline, "_require_binary", return_value=None),
            mock.patch.object(pipeline.subprocess, "run", side_effect=fake_run),
            mock.patch.object(pipeline, "_stream_pcm_sha256", return_value=("b" * 64, 8000, "ffmpeg ...")),
        ):
            res = pipeline.prepare_audio(self.root, "run-cue", part, jobs=2)

        self.assertFalse(res["ok"])
        by_root = {a["unit_root"]: a for a in res["albums"]}
        self.assertEqual(by_root["PregapAlbum"]["issues"][0]["code"], "CUE_TRACK01_PREGAP_REVIEW")
        self.assertTrue(by_root["NormalCue"]["ok"])
        self.assertEqual(by_root["NormalCue"]["staged_count"], 2)
        self.assertTrue(by_root["NormalCue"]["split_from_images"])
        # Transient .split_disc_01.cue cleaned up.
        normal_aid = by_root["NormalCue"]["album_id"]
        ev_dir = self.root / ".musagetes/runs/run-cue/albums" / normal_aid / "evidence"
        self.assertFalse((ev_dir / ".split_disc_01.cue").exists())

    def test_prepare_audio_rejects_invalid_jobs_and_missing_album(self):
        part = {"units": []}
        with self.assertRaises(guard.GuardError) as ctx:
            pipeline.prepare_audio(self.root, "run-1", part, jobs=0)
        self.assertEqual(ctx.exception.issue["code"], "INVALID_JOBS")
        with self.assertRaises(guard.GuardError) as ctx2:
            pipeline.prepare_audio(self.root, "run-1", part, album_ids=["missing"])
        self.assertEqual(ctx2.exception.issue["code"], "UNKNOWN_ALBUM_ID")

    def test_prepare_audio_ignores_verified_stale_sidecar_cue(self):
        (self.root / "StaleAlbum").mkdir()
        (self.root / "StaleAlbum/01.flac").write_bytes(_make_minimal_flac(_valid_tags(1, 2)))
        (self.root / "StaleAlbum/02.flac").write_bytes(_make_minimal_flac(_valid_tags(2, 2)))
        (self.root / "StaleAlbum/album.cue").write_text(
            'FILE "01.wav" WAVE\n  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n'
            'FILE "02.wav" WAVE\n  TRACK 02 AUDIO\n    INDEX 01 00:00:00\n',
            encoding="utf-8",
        )
        part = guard.partition(self.root, run_id="run-stale-prep")
        self.assertEqual(part["units"][0]["stale_sidecar_cues"], ["StaleAlbum/album.cue"])

        def fake_flac(cmd, *args, **kwargs):
            if "-t" in cmd:
                return subprocess.CompletedProcess(cmd, 0, "", "")
            Path(cmd[cmd.index("-o") + 1]).write_bytes(_make_minimal_flac(_valid_tags(1, 2)))
            return subprocess.CompletedProcess(cmd, 0, "", "")

        with (
            mock.patch.object(pipeline, "_require_binary", return_value=None),
            mock.patch.object(pipeline.subprocess, "run", side_effect=fake_flac),
            mock.patch.object(pipeline, "_stream_pcm_sha256", return_value=("f" * 64, 2048, "ffmpeg ...")),
        ):
            res = pipeline.prepare_audio(self.root, "run-stale-prep", part, jobs=2)
        self.assertTrue(res["ok"], res)
        self.assertFalse(res["albums"][0]["split_from_images"])
        self.assertEqual(res["albums"][0]["staged_count"], 2)

    def test_prepare_audio_surfaces_inspect_errors_on_corrupt_audio(self):
        (self.root / "CorruptAlb").mkdir()
        (self.root / "CorruptAlb/bad.mp3").write_bytes(b"not-an-mpeg-stream")
        part = guard.partition(self.root, run_id="run-corrupt")
        res = pipeline.prepare_audio(self.root, "run-corrupt", part, jobs=1)
        self.assertFalse(res["ok"])
        self.assertEqual(res["albums"][0]["issues"][0]["code"], "INSPECT_ERROR")

    @unittest.skipUnless(shutil.which("flac") and shutil.which("ffmpeg"), "flac and ffmpeg required for real encode test")
    def test_prepare_audio_real_wav_and_flac_end_to_end(self):
        (self.root / "RealAlb").mkdir()
        wav_path = self.root / "RealAlb/01.wav"
        _make_wav(wav_path, frames=4410)
        # Create a real FLAC from a second WAV so flac -t & flac -8 & ffmpeg PCM run for real.
        tmp_wav = self.root / "tmp_src.wav"
        _make_wav(tmp_wav, frames=4410)
        flac_path = self.root / "RealAlb/02.flac"
        subprocess.run(["flac", "-5", "-s", "-o", str(flac_path), str(tmp_wav)], check=True)
        tmp_wav.unlink()

        part = guard.partition(self.root, run_id="run-real")
        res = pipeline.prepare_audio(self.root, "run-real", part, jobs=2)
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["albums"][0]["staged_count"], 2)
        prep = json.loads((self.root / res["albums"][0]["audio_prep_path"]).read_text(encoding="utf-8"))
        for tr in prep["tracks"]:
            self.assertEqual(len(tr["pcm_sha256"]), 64)
            self.assertGreater(tr["pcm_bytes"], 0)
            self.assertNotEqual(tr["stream"]["md5_signature"], pipeline.ZERO_MD5)
            self.assertTrue((self.root / tr["staged"]).is_file())

    @unittest.skipUnless(
        shutil.which("shnsplit") and shutil.which("flac") and shutil.which("ffmpeg"),
        "shnsplit, flac, and ffmpeg required for real CUE split test",
    )
    def test_prepare_audio_real_cue_split_end_to_end(self):
        (self.root / "CueReal").mkdir()
        # 2 seconds of 44.1 kHz 16-bit stereo PCM (150 CD frames = exact sector boundary).
        _make_wav(self.root / "CueReal/disc.wav", frames=44100 * 2)
        (self.root / "CueReal/disc.cue").write_text(
            'FILE "disc.wav" WAVE\n'
            "  TRACK 01 AUDIO\n"
            "    INDEX 01 00:00:00\n"
            "  TRACK 02 AUDIO\n"
            "    INDEX 01 00:01:00\n",
            encoding="utf-8",
        )
        part = guard.partition(self.root, run_id="run-cuereal")
        res = pipeline.prepare_audio(self.root, "run-cuereal", part, jobs=2)
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["albums"][0]["staged_count"], 2)
        self.assertTrue(res["albums"][0]["split_from_images"])
        prep = json.loads((self.root / res["albums"][0]["audio_prep_path"]).read_text(encoding="utf-8"))
        self.assertEqual(len(prep["cue_images"][0]["tracks"]), 2)
        self.assertEqual(len(prep["cue_images"][0]["pcm_sha256"]), 64)

    def test_prepare_audio_error_paths_cleanup_and_helpers(self):
        with mock.patch.object(pipeline.shutil, "which", return_value=None):
            with self.assertRaises(RuntimeError):
                pipeline._require_binary("missing-bin")
        with self.assertRaises(ValueError):
            pipeline._pcm_format_for_bits(8)
        self.assertEqual(pipeline._pcm_format_for_bits(24), "s24le")

        # _run_track_job review_required and unknown action return structured issues.
        rev = pipeline._run_track_job(self.root, {"audio": "x.flac", "ok": False, "policy_action": "review_required"}, self.root / "out.flac")
        self.assertEqual(rev["issue"]["code"], "AUDIO_REVIEW_REQUIRED")
        unk = pipeline._run_track_job(self.root, {"audio": "x.flac", "ok": True, "policy_action": "mystery"}, self.root / "out.flac")
        self.assertEqual(unk["issue"]["code"], "UNSUPPORTED_POLICY_ACTION")

        # Failed flac -8 cleans up partial output cleanly.
        (self.root / "FailAlb").mkdir()
        (self.root / "FailAlb/01.flac").write_bytes(_make_minimal_flac())
        dst = self.root / ".musagetes/runs/run-f/albums/a1/staging/001.flac"

        def fail_enc(cmd, *args, **kwargs):
            if "-t" in cmd:
                return subprocess.CompletedProcess(cmd, 0, "", "")
            dst.write_bytes(b"partial")
            return subprocess.CompletedProcess(cmd, 1, "", "encode error")

        with (
            mock.patch.object(pipeline, "_require_binary", return_value=None),
            mock.patch.object(pipeline.subprocess, "run", side_effect=fail_enc),
        ):
            with self.assertRaises(RuntimeError):
                pipeline._prepare_single_flac(self.root, "FailAlb/01.flac", dst)
        self.assertFalse(dst.exists())

        # Failed shnsplit cleans up partial tracks and transient clean CUE.
        _make_wav(self.root / "FailAlb/disc.wav", frames=1000)
        (self.root / "FailAlb/disc.cue").write_bytes(
            b'\xef\xbb\xbfFILE "disc.wav" WAVE\n  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    INDEX 01 00:00:10\n'
        )
        paths = pipeline._album_paths(self.root, "run-f", "a1")
        cue_entry = guard.check_cue(self.root, "FailAlb/disc.cue")

        def fail_shnsplit(cmd, *args, **kwargs):
            (paths.staging_dir / "01.flac").write_bytes(b"partial")
            return subprocess.CompletedProcess(cmd, 1, "", "split error")

        with (
            mock.patch.object(pipeline, "_require_binary", return_value=None),
            mock.patch.object(pipeline.subprocess, "run", side_effect=fail_shnsplit),
        ):
            with self.assertRaises(RuntimeError):
                pipeline._prepare_cue_image(self.root, cue_entry, 1, False, paths)
        self.assertFalse((paths.staging_dir / "01.flac").exists())
        self.assertFalse((paths.evidence_dir / ".split_disc_01.cue").exists())


class PrefetchOnlineTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()

    def _make_album(self, folder: str, extra_tags: dict[str, list[str]]) -> None:
        (self.root / folder).mkdir(parents=True, exist_ok=True)
        tags = _valid_tags(1, 1) | extra_tags
        (self.root / folder / "01.flac").write_bytes(_make_minimal_flac(tags, _make_image("PNG", 100, 100)))

    def test_prefetch_dual_source_apple_upc_and_consolidated_mb_with_caa(self):
        self._make_album("AlbUPC", {"BARCODE": ["4547366550011"], "CATALOGNUMBER": ["SRCL-12345"]})
        self._make_album("AlbISRC", {"ISRC": ["JPXX02400001"], "ALBUM": ["ISRC Single"]})
        self._make_album("AlbTitle", {"ALBUM": ['Album "Quoted"'], "ALBUMARTIST": ["Artist A"]})
        part = guard.partition(self.root, run_id="run-net")

        calls: list[str] = []

        def fake_http(req, timeout):
            url = req.full_url
            calls.append(url)
            if "itunes.apple.com/lookup?upc=" in url:
                body = json.dumps({"results": [
                    {"wrapperType": "collection", "collectionId": 111, "collectionName": "UPC Album", "artistName": "麻枝准", "releaseDate": "2025-04-01T00:00:00Z", "trackCount": 1, "primaryGenreName": "Soundtrack", "artworkUrl100": "https://example/100x100.jpg"},
                    {"wrapperType": "track", "trackName": "Song 1"},
                ]}).encode()
                return 200, {}, body
            if "itunes.apple.com/search?" in url:
                return 200, {}, json.dumps({"results": [{"collectionId": 222, "trackCount": 1}]}).encode()
            if "itunes.apple.com/lookup?id=222" in url:
                return 200, {}, json.dumps({"results": [{"wrapperType": "collection", "collectionId": 222, "collectionName": "Matched", "artistName": "Artist A", "trackCount": 1}, {"wrapperType": "track"}]}).encode()
            if "musicbrainz.org/ws/2/release/?" in url:
                return 200, {}, json.dumps({"releases": [{"id": "mb-rel-1", "title": "UPC Album", "date": "2025-04-01", "country": "JP", "barcode": "4547366550011", "track-count": 1}]}).encode()
            if "musicbrainz.org/ws/2/recording/?" in url:
                return 200, {}, json.dumps({"recordings": [{"releases": [{"id": "mb-rel-2", "title": "ISRC Single"}]}]}).encode()
            if "musicbrainz.org/ws/2/release/mb-rel-" in url:
                return 200, {}, json.dumps({"id": "mb-rel-1", "media": []}).encode()
            if "coverartarchive.org/release/mb-rel-1" in url:
                return 200, {}, json.dumps({"images": [{"front": True, "approved": True, "image": "https://caa/front.jpg"}]}).encode()
            if "coverartarchive.org/release/mb-rel-2" in url:
                return 404, {}, b"Not Found"
            return 404, {}, b"{}"

        res = pipeline.prefetch_online(
            self.root, "run-net", part,
            options=pipeline.PrefetchOptions(
                max_mb_queries=2, mb_batch_size=1, fetch_covers=False,
                http_opener=fake_http, sleep_fn=lambda _: None,
            ),
        )
        self.assertTrue(res["ok"])
        self.assertEqual(res["blocked_hosts"], [])
        self.assertEqual(len(res["albums"]), 3)
        self.assertTrue(all(a["dual_source_complete"] for a in res["albums"]))
        # Consolidated MB query: quoted barcode OR catno combined in ONE request!
        mb_barcode_calls = [u for u in calls if "barcode%3A%224547366550011%22" in u and "catno" in u]
        self.assertEqual(len(mb_barcode_calls), 1)
        self.assertTrue(any("isrc%3AJPXX02400001" in u for u in calls))
        # CAA 404 does NOT falsely mark coverartarchive.org as blocked.
        self.assertNotIn("coverartarchive.org", res["blocked_hosts"])
        # HTTP artifact saved_path in .meta.json is root-relative POSIX.
        upc_aid = next(u["album_id"] for u in part["units"] if u["unit_root"] == "AlbUPC")
        meta = json.loads((self.root / f".musagetes/runs/run-net/albums/{upc_aid}/evidence/http/mb_primary_search.meta.json").read_text(encoding="utf-8"))
        self.assertTrue(meta["saved_path"].startswith(".musagetes/runs/run-net/"))
        self.assertFalse(Path(meta["saved_path"]).is_absolute())

    def test_prefetch_batched_mb_or_smart_hints_storefront_fallback_and_cover_matrix(self):
        # 1. Mora Hi-Res single: product UUID barcode + ISRC UUID + noisy title "(EP) [96/24]"
        self._make_album("MoraSingle", {
            "ALBUM": ["Hakujitsu [96/24] (EP)"],
            "ALBUMARTIST": ["King Gnu"],
            "ARTIST": ["King Gnu"],
            pipeline.MORA_PRODUCT_UUID: ["4547366402698_FLAC9624"],
            pipeline.MORA_ISRC_UUID: ["JPBV0-19-00101"],
        })
        # 2. Stale EAC multi-file CUE album with CATALOG barcode + per-track ISRC + local scan
        (self.root / "CueCatalog").mkdir()
        (self.root / "CueCatalog/01.flac").write_bytes(_make_minimal_flac(_valid_tags(1, 2) | {"ALBUM": ["[2025] Star Album [FLAC]"], "ALBUMARTIST": ["Star Group"]}))
        (self.root / "CueCatalog/02.flac").write_bytes(_make_minimal_flac(_valid_tags(2, 2) | {"ALBUM": ["[2025] Star Album [FLAC]"], "ALBUMARTIST": ["Star Group"]}))
        (self.root / "CueCatalog/front.jpg").write_bytes(_make_image("JPEG", 300, 300))
        (self.root / "CueCatalog/album.cue").write_text(
            'CATALOG 4988005123456\n'
            'FILE "01.wav" WAVE\n  TRACK 01 AUDIO\n    ISRC JPAB02500001\n    INDEX 01 00:00:00\n'
            'FILE "02.wav" WAVE\n  TRACK 02 AUDIO\n    ISRC JPAB02500002\n    INDEX 01 00:00:00\n',
            encoding="utf-8",
        )
        # 3. Storefront fallback: JP Apple returns wrong artist, US Apple returns matching artist.
        self._make_album("StorefrontFallback", {"ALBUM": ["200 km/h"], "ALBUMARTIST": ["t.A.T.u."], "ARTIST": ["t.A.T.u."]})

        part = guard.partition(self.root, run_id="run-batch")
        calls: list[str] = []
        apple_img = _make_image("JPEG", 600, 600)
        caa_img = _make_image("PNG", 500, 500)

        def fake_http(req, timeout):
            url = req.full_url
            calls.append(url)
            if "itunes.apple.com/lookup?upc=4547366402698" in url:
                return 200, {}, json.dumps({"results": [
                    {"wrapperType": "collection", "collectionId": 301, "collectionName": "Hakujitsu", "artistName": "King Gnu",
                     "releaseDate": "2019-02-22T00:00:00Z", "trackCount": 1, "artworkUrl100": "https://cdn.apple.test/art/100x100bb.jpg"},
                    {"wrapperType": "track"},
                ]}).encode()
            if "itunes.apple.com/lookup?upc=4988005123456" in url:
                return 200, {}, json.dumps({"results": [
                    {"wrapperType": "collection", "collectionId": 302, "collectionName": "Star Album", "artistName": "Star Group",
                     "releaseDate": "2025-01-10T00:00:00Z", "trackCount": 2, "artworkUrl100": "https://cdn.apple.test/star/100x100bb.jpg"},
                    {"wrapperType": "track"}, {"wrapperType": "track"},
                ]}).encode()
            if "itunes.apple.com/search?" in url and "country=jp" in url:
                return 200, {}, json.dumps({"results": [{"collectionId": 999, "artistName": "Wrong Artist", "trackCount": 1}]}).encode()
            if "itunes.apple.com/search?" in url and "country=us" in url:
                return 200, {}, json.dumps({"results": [{"collectionId": 303, "artistName": "t.A.T.u.", "trackCount": 1}]}).encode()
            if "itunes.apple.com/lookup?id=303" in url:
                return 200, {}, json.dumps({"results": [
                    {"wrapperType": "collection", "collectionId": 303, "collectionName": "200 km/h", "artistName": "t.A.T.u.",
                     "releaseDate": "2002-12-10T00:00:00Z", "trackCount": 1, "artworkUrl100": "https://cdn.apple.test/tatu/100x100bb.jpg"},
                    {"wrapperType": "track"},
                ]}).encode()
            if "musicbrainz.org/ws/2/release/?" in url:
                return 200, {}, json.dumps({"releases": [
                    {"id": "mb-mora", "title": "白日", "date": "2019-02-22", "country": "JP", "barcode": "4547366402698", "track-count": 1, "label-info": [{"catalog-number": "BVCL-999", "label": {"name": "Ariola Japan"}}]},
                    {"id": "mb-cue", "title": "Star Album", "date": "2025-01-10", "country": "JP", "barcode": "4988005123456", "track-count": 2},
                    {"id": "mb-tatu", "title": "200 km/h in the Wrong Lane", "date": "2002-12-10", "country": "US", "track-count": 1, "artist-credit": [{"name": "t.A.T.u."}]},
                ]}).encode()
            if "coverartarchive.org/release/mb-mora" in url:
                return 200, {}, json.dumps({"images": [{"front": True, "approved": True, "image": "https://caa.test/mora.png"}]}).encode()
            if "coverartarchive.org/release/" in url:
                return 404, {}, b""
            if "cdn.apple.test/art/3000x3000bb.jpg" in url:
                return 404, {}, b""
            if "cdn.apple.test/" in url and ("1400x1400bb.jpg" in url or "3000x3000bb.jpg" in url):
                return 200, {}, apple_img
            if url == "https://caa.test/mora.png":
                return 200, {}, caa_img
            return 404, {}, b"{}"

        res = pipeline.prefetch_online(
            self.root, "run-batch", part,
            options=pipeline.PrefetchOptions(http_opener=fake_http, sleep_fn=lambda _: None),
        )
        self.assertTrue(res["ok"])
        self.assertTrue(all(a["dual_source_complete"] for a in res["albums"]))
        # All 3 albums combined into ONE MB release OR query and ZERO mb_release_full inc= calls!
        mb_search_calls = [u for u in calls if "musicbrainz.org/ws/2/release/?" in u]
        mb_full_calls = [u for u in calls if "musicbrainz.org/ws/2/release/mb-" in u]
        self.assertEqual(len(mb_search_calls), 1)
        self.assertEqual(len(mb_full_calls), 0)

        by_root = {
            json.loads((self.root / a["summary_path"]).read_text(encoding="utf-8"))["unit_root"]:
            json.loads((self.root / a["summary_path"]).read_text(encoding="utf-8"))
            for a in res["albums"]
        }
        # Mora hints + cleaned search title + both apple_online (1400 fallback) and caa_online covers downloaded!
        mora = by_root["MoraSingle"]
        self.assertEqual(mora["hints"]["upc"], "4547366402698")
        self.assertEqual(mora["hints"]["first_isrc"], "JPBV01900101")
        self.assertEqual(mora["hints"]["search_album"], "Hakujitsu")
        mora_kinds = {c["kind"] for c in mora["cover_candidates"]}
        self.assertEqual(mora_kinds, {"embedded", "apple_online", "caa_online"})
        for cov in mora["cover_candidates"]:
            if cov.get("path"):
                self.assertTrue((self.root / cov["path"]).is_file())

        # CUE CATALOG + per-track ISRC + cleaned search title + local_sidecar in cover matrix.
        cue = by_root["CueCatalog"]
        self.assertEqual(cue["hints"]["upc"], "4988005123456")
        self.assertEqual(cue["hints"]["cue_isrcs"], {"1": "JPAB02500001", "2": "JPAB02500002"})
        self.assertEqual(cue["hints"]["search_album"], "Star Album")
        self.assertIn("local_sidecar", {c["kind"] for c in cue["cover_candidates"]})

        # Storefront fallback resolved to US t.A.T.u.
        tatu = by_root["StorefrontFallback"]
        self.assertEqual(tatu["apple_candidates"][0]["country"], "us")
        self.assertEqual(tatu["musicbrainz_candidates"][0]["id"], "mb-tatu")

        # Invalid mb_batch_size rejected.
        with self.assertRaises(guard.GuardError) as ctx_bs:
            pipeline.prefetch_online(self.root, "run-badbs", {"units": []}, options=pipeline.PrefetchOptions(mb_batch_size=0))
        self.assertEqual(ctx_bs.exception.issue["code"], "INVALID_MB_BATCH_SIZE")

    def test_extract_album_hints_handles_cue_track_count_and_dotted_folder_names(self):
        (self.root / "Album v1.0").mkdir()
        _make_wav(self.root / "Album v1.0/disc.wav", frames=2000)
        (self.root / "Album v1.0/disc.cue").write_text(
            'FILE "disc.wav" WAVE\n'
            "  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n"
            "  TRACK 02 AUDIO\n    INDEX 01 00:00:15\n"
            "  TRACK 03 AUDIO\n    INDEX 01 00:00:30\n",
            encoding="utf-8",
        )
        inspected = guard.inspect_album(self.root, album_dir="Album v1.0")
        hints = pipeline._extract_album_hints(inspected, "Album v1.0", is_single_file=False)
        self.assertEqual(hints["track_count"], 3)
        self.assertEqual(hints["album"], "Album v1.0")

    def test_prefetch_blocked_host_short_circuit_skip_host_and_nonblocking_defer(self):
        self._make_album("A1", {"ALBUM": ["One"]})
        self._make_album("A2", {"ALBUM": ["Two"]})
        part = guard.partition(self.root, run_id="run-blk")

        mb_hits = 0

        def fake_http(req, timeout):
            nonlocal mb_hits
            url = req.full_url
            if "musicbrainz.org" in url:
                mb_hits += 1
                return 403, {}, b"Forbidden"
            if "itunes.apple.com" in url:
                return 200, {}, json.dumps({"results": []}).encode()
            return 404, {}, b""

        res = pipeline.prefetch_online(
            self.root, "run-blk", part,
            options=pipeline.PrefetchOptions(mb_batch_size=1, fetch_covers=False, http_opener=fake_http, sleep_fn=lambda _: None),
        )
        # 403 on album 1 blocks musicbrainz.org run-wide; album 2 never hits it!
        self.assertEqual(mb_hits, 1)
        self.assertEqual(res["blocked_hosts"], ["musicbrainz.org"])
        self.assertTrue(all(not a["dual_source_complete"] for a in res["albums"]))
        self.assertTrue(any(n["reason"] == "host_blocked" for n in res["albums"][1]["scheduling_notes"]))

        # Test non-blocking defer when throttle-state is already in 300s cooldown + --skip-host.
        self._make_album("A3", {"ALBUM": ["Three"]})
        part2 = guard.partition(self.root, run_id="run-def")
        t_state = self.root / ".musagetes/runs/run-def/throttle-state.json"
        t_state.parent.mkdir(parents=True, exist_ok=True)
        now_ts = 9999999999.0
        t_state.write_text(json.dumps({
            "schema_version": 1,
            "sources": {
                "musicbrainz.org": {
                    "minimum_interval": 1.1, "interval": 60.0, "successes": 0, "failures": 3,
                    "not_before": now_ts + 300.0, "updated_at": now_ts, "blocked": False,
                }
            },
        }), encoding="utf-8")
        slept = []
        res_def = pipeline.prefetch_online(
            self.root, "run-def", part2,
            options=pipeline.PrefetchOptions(
                album_ids=[u["album_id"] for u in part2["units"] if u["unit_root"] == "A3"],
                skip_hosts=("itunes.apple.com",),
                http_opener=lambda r, t: (500, {}, b""),
                sleep_fn=lambda s: slept.append(s),
            ),
        )
        self.assertEqual(slept, [])
        notes = res_def["albums"][0]["scheduling_notes"]
        self.assertTrue(any(n["status"] == "skipped" and n["reason"] == "host_skipped" for n in notes))
        self.assertTrue(any(n["status"] == "defer" and n["host"] == "musicbrainz.org" for n in notes))

    def test_classify_transport_error_variants_and_invalid_max_mb(self):
        self.assertEqual(pipeline._classify_transport_error(TimeoutError("timed out")), "timeout")
        self.assertEqual(pipeline._classify_transport_error(RuntimeError("SSL certificate verify failed")), "tls")
        self.assertEqual(pipeline._classify_transport_error(urllib.error.URLError("refused")), "connection")
        self.assertEqual(pipeline._classify_transport_error(ValueError("weird")), "unknown")
        with self.assertRaises(guard.GuardError) as ctx:
            pipeline.prefetch_online(self.root, "run-bad", {"units": []}, options=pipeline.PrefetchOptions(max_mb_queries=0))
        self.assertEqual(ctx.exception.issue["code"], "INVALID_MAX_MB_QUERIES")

        # Cover _default_http_open happy path and HTTPError branch via mock urlopen.
        class _FakeResp:
            status = 200
            headers = {"Content-Type": "application/json"}
            def read(self): return b'{"ok":true}'
            def __enter__(self): return self
            def __exit__(self, *a): return False

        req = pipeline.urllib.request.Request("https://example.test/api")
        with mock.patch.object(pipeline.urllib.request, "urlopen", return_value=_FakeResp()):
            st, hdrs, body = pipeline._default_http_open(req, 5)
        self.assertEqual((st, hdrs["content-type"], body), (200, "application/json", b'{"ok":true}'))
        err_fp = io.BytesIO(b"denied")
        http_err = urllib.error.HTTPError("https://example.test/api", 403, "Forbidden", {"X-Test": "1"}, err_fp)
        with mock.patch.object(pipeline.urllib.request, "urlopen", side_effect=http_err):
            st2, hdrs2, body2 = pipeline._default_http_open(req, 5)
        self.assertEqual((st2, hdrs2["x-test"], body2), (403, "1", b"denied"))


class StageAlbumTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()

    def _setup_staged_album(self, run_id: str = "run-stage", album_id: str = "alb-001", count: int = 2) -> tuple[list[dict], str, str]:
        src_dir = self.root / "Raw_Album"
        src_dir.mkdir(parents=True, exist_ok=True)
        staging_dir = self.root / ".musagetes/runs" / run_id / "albums" / album_id / "staging"
        staging_dir.mkdir(parents=True, exist_ok=True)
        ev_dir = self.root / ".musagetes/runs" / run_id / "albums" / album_id / "evidence"
        ev_dir.mkdir(parents=True, exist_ok=True)

        cover_bytes = _make_image("JPEG", 400, 400)
        cover_rel = f".musagetes/runs/{run_id}/albums/{album_id}/evidence/cover.jpg"
        (self.root / cover_rel).write_bytes(cover_bytes)

        sidecar_path = src_dir / "rip.log"
        sidecar_path.write_text("Exact Audio Copy log", encoding="utf-8")
        sidecar_sha = hashlib.sha256(sidecar_path.read_bytes()).hexdigest()

        tracks = []
        prep_tracks = []
        for idx in range(1, count + 1):
            raw = _make_minimal_flac({"TITLE": [f"Old {idx}"]})
            src_rel = f"Raw_Album/{idx:02d}.flac"
            staged_rel = f".musagetes/runs/{run_id}/albums/{album_id}/staging/{idx:02d}.flac"
            (self.root / src_rel).write_bytes(raw)
            (self.root / staged_rel).write_bytes(raw)
            tracks.append({"source": src_rel, "staged": staged_rel, "kind": "album", "tags": _valid_tags(idx, count), "omissions": {}})
            prep_tracks.append({"source": src_rel, "staged": staged_rel, "pcm_sha256": "c" * 64, "pcm_bytes": 1024})
        (ev_dir / "audio_prep.json").write_text(json.dumps({"tracks": prep_tracks}), encoding="utf-8")
        return tracks, cover_rel, sidecar_sha

    def test_stage_album_happy_path_events_history_and_staging_audit(self):
        tracks, cover_rel, sidecar_sha = self._setup_staged_album()
        plan = {
            "schema_version": 1,
            "unit_root": "Raw_Album",
            "match_status": "FULL",
            "online_metadata_verified": True,
            "online_cover_verified": True,
            "cover_source": "online",
            "cover_path": cover_rel,
            "tracks": tracks,
            "sidecars": [{"path": "Raw_Album/rip.log", "sha256": sidecar_sha, "action": "clean"}],
            "preserved_in_place_files": [],
            "blockers": [],
        }
        res = pipeline.stage_album(self.root, "run-stage", "alb-001", plan)
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["status"], "VERIFIED")
        self.assertEqual(res["tracks_staged"], 2)
        self.assertTrue(res["check_paths_ok"])
        self.assertTrue(res["check_sidecars_ok"])
        self.assertEqual(len(res["events"]), 2)

        # Immutable events pass library_guard.history() and staging_audit() cleanly!
        hist = guard.history(self.root)
        self.assertTrue(hist["ok"], hist)
        self.assertEqual(hist["albums"][0]["latest"]["event"]["phase"], "VERIFIED")
        sa = guard.staging_audit(self.root)
        self.assertTrue(sa["ok"], sa)

        handoff = json.loads((self.root / res["handoff_path"]).read_text(encoding="utf-8"))
        self.assertEqual(handoff["tracks"][0]["pcm_sha256"], "c" * 64)
        self.assertEqual(handoff["tracks"][0]["target"], "[麻枝准][Test Suite OST][2025]/01 - Song 1 - 麻枝准.flac")

        # Direct overwrite of existing immutable event 000001.json is refused with EVENT_EXISTS.
        paths = pipeline._album_paths(self.root, "run-stage", "alb-001")
        with self.assertRaises(guard.GuardError) as ctx:
            pipeline._write_immutable_event(
                self.root, paths,
                pipeline._EventSpec("run-stage", "alb-001", 1, "PLANNED", None, "FULL", [], [], {}),
            )
        self.assertEqual(ctx.exception.issue["code"], "EVENT_EXISTS")

        # Cross-run re-staging of the SAME album_id increments sequence monotonically (000003/000004)
        # so library_guard.history() and staging_audit() remain green across runs!
        shutil.rmtree(paths.staging_dir)
        tracks2, cover_rel2, sidecar_sha2 = self._setup_staged_album(run_id="run-stage-2", album_id="alb-001", count=2)
        plan2 = {
            **plan,
            "cover_path": cover_rel2,
            "tracks": tracks2,
            "sidecars": [{"path": "Raw_Album/rip.log", "sha256": sidecar_sha2, "action": "clean"}],
        }
        res2 = pipeline.stage_album(self.root, "run-stage-2", "alb-001", plan2)
        self.assertTrue(res2["ok"], res2)
        self.assertEqual(
            [Path(ev).name for ev in res2["events"]],
            ["000003.json", "000004.json"],
        )
        hist2 = guard.history(self.root)
        self.assertTrue(hist2["ok"], hist2)
        self.assertEqual(hist2["albums"][0]["latest"]["event"]["sequence"], 4)
        self.assertTrue(guard.staging_audit(self.root)["ok"])

    def test_stage_album_guards_bite_on_bad_tags_oversized_cover_escape_and_long_filename(self):
        tracks, cover_rel, _ = self._setup_staged_album(run_id="run-guards", album_id="alb-g1", count=1)

        # 1. Invalid tag (CJK internal space) fails fast without mutating staged file.
        staged_file = self.root / tracks[0]["staged"]
        before_sha = guard.fingerprint(staged_file)
        bad_tags_plan = {
            "schema_version": 1, "unit_root": "Raw_Album", "match_status": "FULL",
            "online_metadata_verified": True, "online_cover_verified": True,
            "cover_source": "online", "cover_path": cover_rel,
            "tracks": [{**tracks[0], "tags": _valid_tags(1, 1) | {"ARTIST": ["麻枝 准"]}}],
        }
        res_bad = pipeline.stage_album(self.root, "run-guards", "alb-g1", bad_tags_plan)
        self.assertFalse(res_bad["ok"])
        self.assertEqual(res_bad["stage"], "check_tags")
        self.assertEqual(guard.fingerprint(staged_file), before_sha)

        # 2. Cover exceeding FLAC 16 MiB limit is rejected before write.
        oversized_plan = {**bad_tags_plan, "tracks": tracks}
        with mock.patch.object(pipeline, "MAX_FLAC_PICTURE_BLOCK_BYTES", 100):
            with self.assertRaises(guard.GuardError) as ctx:
                pipeline.stage_album(self.root, "run-guards", "alb-g1", oversized_plan)
            self.assertEqual(ctx.exception.issue["code"], "COVER_EXCEEDS_FLAC_LIMIT")

        # 2b. Non-square cover aspect ratio and corrupt image bytes rejected with INVALID_COVER.
        wide_rel = ".musagetes/runs/run-guards/albums/alb-g1/evidence/wide.jpg"
        (self.root / wide_rel).write_bytes(_make_image("JPEG", 400, 100))
        with self.assertRaises(guard.GuardError) as ctx_r:
            pipeline.stage_album(self.root, "run-guards", "alb-g1", {**oversized_plan, "cover_path": wide_rel})
        self.assertEqual(ctx_r.exception.issue["code"], "INVALID_COVER")
        corrupt_rel = ".musagetes/runs/run-guards/albums/alb-g1/evidence/corrupt.jpg"
        (self.root / corrupt_rel).write_bytes(b"not-an-image")
        with self.assertRaises(guard.GuardError) as ctx_c:
            pipeline.stage_album(self.root, "run-guards", "alb-g1", {**oversized_plan, "cover_path": corrupt_rel})
        self.assertEqual(ctx_c.exception.issue["code"], "INVALID_COVER")

        # 3. Unsupported cover format (WEBP) rejected.
        webp_rel = ".musagetes/runs/run-guards/albums/alb-g1/evidence/cover.webp"
        (self.root / webp_rel).write_bytes(_make_image("WEBP", 200, 200))
        with self.assertRaises(guard.GuardError) as ctx_w:
            pipeline.stage_album(self.root, "run-guards", "alb-g1", {**oversized_plan, "cover_path": webp_rel})
        self.assertEqual(ctx_w.exception.issue["code"], "UNSUPPORTED_COVER_FORMAT")

        # 4. Staging path escape rejected.
        escaped_tracks = [{**tracks[0], "staged": "Raw_Album/01.flac"}]
        with self.assertRaises(guard.GuardError) as ctx_e:
            pipeline.stage_album(self.root, "run-guards", "alb-g1", {**oversized_plan, "tracks": escaped_tracks})
        self.assertEqual(ctx_e.exception.issue["code"], "STAGING_PATH_ESCAPE")

        # 5. Missing cover_path when cover_source != missing rejected.
        with self.assertRaises(guard.GuardError) as ctx_m:
            pipeline.stage_album(self.root, "run-guards", "alb-g1", {**oversized_plan, "cover_path": None})
        self.assertEqual(ctx_m.exception.issue["code"], "MISSING_COVER_PATH")

        # 6. >255 UTF-8 byte filename records blocker and emits REVIEW_REQUIRED event 2 cleanly.
        long_title = "舞" * 100
        long_plan = {
            "schema_version": 1, "unit_root": "Raw_Album", "match_status": "FULL",
            "online_metadata_verified": True, "online_cover_verified": True,
            "cover_source": "online", "cover_path": cover_rel,
            "tracks": [{**tracks[0], "tags": _valid_tags(1, 1, title=long_title)}],
        }
        res_long = pipeline.stage_album(self.root, "run-guards", "alb-g1", long_plan)
        self.assertFalse(res_long["ok"])
        self.assertEqual(res_long["status"], "REVIEW_REQUIRED")
        self.assertIn("NAME_TOO_LONG", {b["code"] for b in res_long["blockers"]})
        self.assertTrue(guard.history(self.root)["ok"])

        # 7. Coverless FLAC automatically emits COVER_MISSING -> REVIEW_REQUIRED.
        tracks2, _, _ = self._setup_staged_album(run_id="run-nocov", album_id="alb-nc", count=1)
        nocov_plan = {
            "schema_version": 1, "unit_root": "Raw_Album", "match_status": "UNCONFIRMED",
            "online_metadata_verified": False, "online_cover_verified": False,
            "cover_source": "missing", "cover_path": None, "tracks": tracks2,
        }
        res_nc = pipeline.stage_album(self.root, "run-nocov", "alb-nc", nocov_plan)
        self.assertFalse(res_nc["ok"])
        self.assertEqual(res_nc["status"], "REVIEW_REQUIRED")
        self.assertIn("COVER_MISSING", {b["code"] for b in res_nc["blockers"]})

    def test_stage_album_cli_output_and_compact_flags(self):
        tracks, cover_rel, _ = self._setup_staged_album(run_id="run-cli", album_id="alb-cli", count=1)
        plan_file = self.root / "plan.json"
        plan_file.write_text(json.dumps({
            "schema_version": 1, "unit_root": "Raw_Album", "match_status": "FULL",
            "online_metadata_verified": True, "online_cover_verified": True,
            "cover_source": "online", "cover_path": cover_rel, "tracks": tracks,
        }), encoding="utf-8")
        out_file = self.root / "stage-out.json"
        proc = subprocess.run(
            [sys.executable, "-B", str(SCRIPTS / "album_pipeline.py"), "stage-album",
             "--root", str(self.root), "--run-id", "run-cli", "--album-id", "alb-cli",
             "--plan", str(plan_file), "--compact", "--output", str(out_file)],
            text=True, capture_output=True, check=True,
        )
        summary = json.loads(proc.stdout)
        self.assertTrue(summary["ok"])
        self.assertEqual(summary["output"], str(out_file))
        self.assertEqual(json.loads(out_file.read_text(encoding="utf-8"))["status"], "VERIFIED")

    def test_stage_album_extra_edges_and_inprocess_cli_main(self):
        tracks, cover_rel, sidecar_sha = self._setup_staged_album(run_id="run-edge", album_id="alb-edge", count=1)
        ev_dir = self.root / ".musagetes/runs/run-edge/albums/alb-edge/evidence"
        # Include cue_images in audio_prep.json and a completed search-ledger.json.
        (ev_dir / "audio_prep.json").write_text(json.dumps({
            "cue_images": [{"source": tracks[0]["source"], "pcm_sha256": "d" * 64, "pcm_bytes": 2048, "tracks": [{"staged": tracks[0]["staged"], "pcm_sha256": "e" * 64, "pcm_bytes": 2048}]}],
            "tracks": [],
        }), encoding="utf-8")
        (ev_dir / "search-ledger.json").write_text(json.dumps({"routes": [
            {"id": "a1", "source": "apple-music", "required": True, "attempts": [{"query": "q", "syntax_valid": True, "response_valid": True, "http_status": 200, "transport_error": None, "result_count": 1, "pages_complete": True}]},
            {"id": "m1", "source": "musicbrainz-release", "required": True, "attempts": [{"query": "q", "syntax_valid": True, "response_valid": True, "http_status": 200, "transport_error": None, "result_count": 1, "pages_complete": True}]},
        ]}), encoding="utf-8")

        # Invalid stage plan headers, duplicate staged paths, and preserved hash mismatch rejected.
        with self.assertRaises(guard.GuardError) as ctx_p:
            pipeline.stage_album(self.root, "run-edge", "alb-edge", {"schema_version": 2})
        self.assertEqual(ctx_p.exception.issue["code"], "INVALID_STAGE_PLAN")
        base_valid = {
            "schema_version": 1, "unit_root": "Raw_Album", "match_status": "FULL",
            "online_metadata_verified": True, "online_cover_verified": True,
            "cover_source": "online", "cover_path": cover_rel, "tracks": tracks,
        }
        with self.assertRaises(guard.GuardError) as ctx_ms:
            pipeline.stage_album(self.root, "run-edge", "alb-edge", {**base_valid, "match_status": "BOGUS"})
        self.assertEqual(ctx_ms.exception.issue["code"], "INVALID_STAGE_PLAN")
        with self.assertRaises(guard.GuardError) as ctx_cs:
            pipeline.stage_album(self.root, "run-edge", "alb-edge", {**base_valid, "cover_source": "bogus"})
        self.assertEqual(ctx_cs.exception.issue["code"], "INVALID_STAGE_PLAN")
        with self.assertRaises(guard.GuardError) as ctx_dup:
            pipeline.stage_album(self.root, "run-edge", "alb-edge", {**base_valid, "tracks": [tracks[0], tracks[0]]})
        self.assertEqual(ctx_dup.exception.issue["code"], "DUPLICATE_STAGED_TRACK")
        (self.root / "Raw_Album/booklet.pdf").write_bytes(b"%PDF-1.4")
        with self.assertRaises(guard.GuardError) as ctx_ph:
            pipeline.stage_album(
                self.root, "run-edge", "alb-edge",
                {**base_valid, "preserved_in_place_files": [{"path": "Raw_Album/booklet.pdf", "sha256": "0" * 64}]},
            )
        self.assertEqual(ctx_ph.exception.issue["code"], "PRESERVED_HASH_MISMATCH")

        # Symlink inside staging rejected.
        sym_rel = ".musagetes/runs/run-edge/albums/alb-edge/staging/link.flac"
        (self.root / sym_rel).symlink_to(self.root / tracks[0]["staged"])
        with self.assertRaises(guard.GuardError) as ctx_s:
            pipeline._resolve_staging_target(self.root, pipeline._album_paths(self.root, "run-edge", "alb-edge"), sym_rel)
        self.assertEqual(ctx_s.exception.issue["code"], "SYMLINK")
        (self.root / sym_rel).unlink()

        # Non-FLAC without skip_tag_write rejected by _write_staged_vorbis_audio.
        mp3_staged = self.root / ".musagetes/runs/run-edge/albums/alb-edge/staging/01.mp3"
        mp3_staged.write_bytes(b"mp3")
        with self.assertRaises(guard.GuardError) as ctx_u:
            pipeline._write_staged_vorbis_audio(mp3_staged, _valid_tags(1, 1), None)
        self.assertEqual(ctx_u.exception.issue["code"], "UNSUPPORTED_TAG_WRITER")
        mp3_staged.unlink()

        # Pre-tagged FLAC with skip_tag_write=True + sidecar cleanup policy violation -> REVIEW_REQUIRED.
        cover_bytes = (self.root / cover_rel).read_bytes()
        (self.root / tracks[0]["staged"]).write_bytes(_make_minimal_flac(_valid_tags(1, 1), cover_bytes))
        plan_file = self.root / "edge_plan.json"
        plan_file.write_text(json.dumps({
            "schema_version": 1, "unit_root": "Raw_Album", "match_status": "PARTIAL_MATCH",
            "online_metadata_verified": True, "online_cover_verified": False,
            "cover_source": "embedded", "cover_path": cover_rel,
            "tracks": [{**tracks[0], "skip_tag_write": True}],
            "sidecars": [{"path": "Raw_Album/rip.log", "sha256": sidecar_sha, "action": "clean"}],
        }), encoding="utf-8")

        # Exercise main() in-process for --schema, schema, stage-album (rc=1 due to sidecar blocker), and error rc=2.
        buf = io.StringIO()
        with mock.patch.object(sys, "stdout", buf):
            self.assertEqual(pipeline.main(["--schema"]), 0)
            self.assertEqual(pipeline.main(["schema", "prepare-audio"]), 0)
            self.assertEqual(pipeline.main(["schema", "bad"]), 2)
            rc = pipeline.main([
                "stage-album", "--root", str(self.root), "--run-id", "run-edge",
                "--album-id", "alb-edge", "--plan", str(plan_file), "--compact",
            ])
        self.assertEqual(rc, 1)
        handoff = json.loads((ev_dir / "worker_handoff.json").read_text(encoding="utf-8"))
        self.assertTrue(handoff["search_ledger_ok"])
        self.assertFalse(handoff["check_sidecars_ok"])
        self.assertEqual(handoff["tracks"][0]["pcm_sha256"], "e" * 64)

        # Exercise prepare-audio and prefetch-online via main() in-process on an empty partition.
        part_file = self.root / "empty_part.json"
        part_file.write_text(json.dumps({"units": []}), encoding="utf-8")
        out_p = self.root / "out_p.json"
        with mock.patch.object(sys, "stdout", io.StringIO()):
            self.assertEqual(pipeline.main(["prepare-audio", "--root", str(self.root), "--run-id", "run-m", "--partition", str(part_file), "--output", str(out_p)]), 0)
            self.assertEqual(pipeline.main(["prefetch-online", "--root", str(self.root), "--run-id", "run-m", "--partition", str(part_file), "--compact"]), 0)
        self.assertTrue(json.loads(out_p.read_text(encoding="utf-8"))["ok"])

        # RuleError code fidelity in main() (malformed tags object raises RuleError INVALID_TAG_INPUT).
        bad_rule_plan = self.root / "bad_rule_plan.json"
        bad_rule_plan.write_text(json.dumps({
            **base_valid, "tracks": [{**tracks[0], "tags": "not-a-dict"}],
        }), encoding="utf-8")
        err_buf = io.StringIO()
        with mock.patch.object(sys, "stdout", err_buf):
            rc_err = pipeline.main([
                "stage-album", "--root", str(self.root), "--run-id", "run-rule",
                "--album-id", "alb-rule", "--plan", str(bad_rule_plan),
            ])
        self.assertEqual(rc_err, 2)
        self.assertEqual(json.loads(err_buf.getvalue())["error"], "INVALID_TAG_INPUT")

    def test_symlinked_state_dir_is_rejected_and_archive_errors_propagate(self):
        with tempfile.TemporaryDirectory() as external_dir:
            ext = Path(external_dir).resolve()
            (self.root / ".musagetes").symlink_to(ext)
            (self.root / "SymAlb").mkdir()
            (self.root / "SymAlb/01.flac").write_bytes(_make_minimal_flac(_valid_tags(1, 1)))
            fake_part = {
                "units": [{
                    "album_id": "alb-sym",
                    "unit_root": "SymAlb",
                    "parallel_safe": True,
                    "counts": {"audio_candidate": 1},
                    "files": ["SymAlb/01.flac"],
                }]
            }
            with self.assertRaises(guard.GuardError) as c1:
                pipeline.prepare_audio(self.root, "run-sym", fake_part, jobs=1)
            self.assertEqual(c1.exception.issue["code"], "SYMLINK")
            with self.assertRaises(guard.GuardError) as c2:
                pipeline.prefetch_online(self.root, "run-sym", fake_part, options=pipeline.PrefetchOptions(http_opener=lambda r, t: (200, {}, b"{}"), sleep_fn=lambda _: None))
            self.assertEqual(c2.exception.issue["code"], "SYMLINK")
            with self.assertRaises(guard.GuardError) as c3:
                pipeline.stage_album(self.root, "run-sym", "alb-sym", {
                    "schema_version": 1, "unit_root": "SymAlb", "match_status": "FULL",
                    "online_metadata_verified": True, "online_cover_verified": False,
                    "cover_source": "missing", "tracks": [{"source": "SymAlb/01.flac", "staged": ".musagetes/runs/run-sym/albums/alb-sym/staging/01.flac", "tags": _valid_tags(1, 1)}],
                })
            self.assertEqual(c3.exception.issue["code"], "SYMLINK")
            # Zero files written through symlink into external_dir!
            self.assertEqual(list(ext.iterdir()), [])
            (self.root / ".musagetes").unlink()

        # Archive check failure inside an album propagates into audio_prep.json ok=False.
        (self.root / "BadArc").mkdir()
        (self.root / "BadArc/01.flac").write_bytes(_make_minimal_flac(_valid_tags(1, 1)))
        with zipfile.ZipFile(self.root / "BadArc/trap.zip", "w") as zf:
            zf.writestr("../escape.txt", "boom")
        part_arc = guard.partition(self.root, run_id="run-arc")
        arc_unit = next(u for u in part_arc["units"] if u["unit_root"] == "BadArc")
        with (
            mock.patch.object(pipeline, "_require_binary", return_value=None),
            mock.patch.object(pipeline.subprocess, "run", return_value=subprocess.CompletedProcess(["flac"], 0, "", "")),
            mock.patch.object(pipeline, "_prepare_single_flac", return_value={"ok": True, "source": "BadArc/01.flac", "staged": ".musagetes/runs/run-arc/albums/x/staging/001.flac"}),
        ):
            res_arc = pipeline.prepare_audio(self.root, "run-arc", part_arc, album_ids=[arc_unit["album_id"]], jobs=1)
        self.assertFalse(res_arc["ok"])
        self.assertTrue(res_arc["albums"][0]["issues"])

        # Real audio tools emit zero ResourceWarnings when run under warning capture.
        if shutil.which("flac") and shutil.which("ffmpeg"):
            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter("always", ResourceWarning)
                wav_p = self.root / "rw.wav"
                _make_wav(wav_p, frames=4410)
                pcm_sha, pcm_bytes, _ = pipeline._stream_pcm_sha256([wav_p], 16)
                self.assertEqual(len(pcm_sha), 64)
                self.assertGreater(pcm_bytes, 0)
            res_warns = [w for w in caught if issubclass(w.category, ResourceWarning)]
            self.assertEqual(res_warns, [], f"Unexpected ResourceWarnings: {res_warns}")


class DraftPlanAndPublishBatchTests(unittest.TestCase):
    def setUp(self):
        import pipeline_publish as pub_mod

        self.pub_mod = pub_mod
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()

    def _stage_ready_album(
        self,
        *,
        run_id: str,
        album_id: str,
        folder: str,
        album_title: str,
        artist: str = "麻枝准",
        count: int = 2,
        sidecars: list[tuple[str, bytes, str]] | None = None,
        preserved: list[tuple[str, bytes]] | None = None,
        split_from_images: bool = False,
        state_dirs: list[str] | None = None,
    ) -> dict:
        state_rel = state_dirs[0] if state_dirs else ".musagetes"
        src_dir = self.root / folder
        src_dir.mkdir(parents=True, exist_ok=True)
        staging_dir = self.root / state_rel / "runs" / run_id / "albums" / album_id / "staging"
        ev_dir = self.root / state_rel / "runs" / run_id / "albums" / album_id / "evidence"
        staging_dir.mkdir(parents=True, exist_ok=True)
        ev_dir.mkdir(parents=True, exist_ok=True)

        cover_rel = f"{state_rel}/runs/{run_id}/albums/{album_id}/evidence/cover.jpg"
        (self.root / cover_rel).write_bytes(_make_image("JPEG", 400, 400))

        tracks = []
        prep_tracks = []
        orig_audio_files = []
        if split_from_images:
            img_rel = f"{folder}/disc.flac"
            img_bytes = _make_minimal_flac({"ALBUM": [album_title]})
            (self.root / img_rel).write_bytes(img_bytes)
            img_sha = hashlib.sha256(img_bytes).hexdigest()
            orig_audio_files.append({"disc_number": 1, "path": img_rel, "sha256": img_sha, "pcm_sha256": "a" * 64, "pcm_bytes": 4096})
            ci_tracks = []
            for idx in range(1, count + 1):
                st_rel = f"{state_rel}/runs/{run_id}/albums/{album_id}/staging/{idx:02d}.flac"
                (self.root / st_rel).write_bytes(_make_minimal_flac())
                tracks.append({"source": img_rel, "staged": st_rel, "kind": "album", "tags": _valid_tags(idx, count) | {"ALBUM": [album_title], "ARTIST": [artist], "ALBUMARTIST": [artist]}, "omissions": {}})
                ci_tracks.append({"track_number": idx, "source": img_rel, "staged": st_rel})
            (ev_dir / "audio_prep.json").write_text(json.dumps({"split_from_images": True, "cue_images": [{"ok": True, "disc_number": 1, "source": img_rel, "source_sha256": img_sha, "pcm_sha256": "a" * 64, "pcm_bytes": 4096, "tracks": ci_tracks}], "tracks": []}), encoding="utf-8")
        else:
            for idx in range(1, count + 1):
                raw = _make_minimal_flac({"TITLE": [f"Old {idx}"]})
                src_rel = f"{folder}/{idx:02d}.flac"
                st_rel = f"{state_rel}/runs/{run_id}/albums/{album_id}/staging/{idx:02d}.flac"
                (self.root / src_rel).write_bytes(raw)
                (self.root / st_rel).write_bytes(raw)
                tracks.append({"source": src_rel, "staged": st_rel, "kind": "album", "tags": _valid_tags(idx, count) | {"ALBUM": [album_title], "ARTIST": [artist], "ALBUMARTIST": [artist]}, "omissions": {}})
                prep_tracks.append({"ok": True, "source": src_rel, "staged": st_rel, "pcm_sha256": f"{idx:064x}", "pcm_bytes": 2048})
            (ev_dir / "audio_prep.json").write_text(json.dumps({"split_from_images": False, "tracks": prep_tracks, "cue_images": []}), encoding="utf-8")

        sc_entries = []
        for rel_name, data, action in (sidecars or []):
            p = src_dir / rel_name
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(data)
            sc_entries.append({"path": f"{folder}/{rel_name}", "sha256": hashlib.sha256(data).hexdigest(), "action": action})
        pres_entries = []
        for rel_name, data in (preserved or []):
            p = src_dir / rel_name
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(data)
            pres_entries.append({"path": f"{folder}/{rel_name}", "sha256": hashlib.sha256(data).hexdigest()})

        plan = {
            "schema_version": 1, "unit_root": folder, "match_status": "FULL",
            "online_metadata_verified": True, "online_cover_verified": True,
            "cover_source": "online", "cover_path": cover_rel,
            "split_from_images": split_from_images, "original_audio_files": orig_audio_files,
            "tracks": tracks, "sidecars": sc_entries, "preserved_in_place_files": pres_entries, "blockers": [],
        }
        res = pipeline.stage_album(self.root, run_id, album_id, plan, state_dirs=state_dirs)
        self.assertTrue(res["ok"], res)
        return res

    def test_draft_plan_standalone_singleton_and_cue_split(self):
        # 1. Standalone album with Mora UUID ISRC, noisy Apple - EP suffix, non-whitelist tags, alias, sidecar.
        (self.root / "DraftAlb").mkdir()
        raw_tags = {
            "TITLE": ["Opening"], "ARTIST": ["麻枝准"], "ALBUM": ["Demo Suite - EP"],
            "YEAR": ["2024"], "COMMENT": ["ripper note"], "COPYRIGHT": ["(P) 2024"],
            "TRACKNUMBER": ["1/2"], pipeline.MORA_ISRC_UUID: ["JPXX02400111"],
        }
        (self.root / "DraftAlb/01.flac").write_bytes(_make_minimal_flac(raw_tags))
        (self.root / "DraftAlb/02.flac").write_bytes(_make_minimal_flac({"TITLE": ["Ending"], "ARTIST": ["麻枝准"], "ALBUM": ["Demo Suite - EP"], "TRACKNUMBER": ["2"]}))
        (self.root / "DraftAlb/rip.log").write_text("log", encoding="utf-8")
        # 2. Loose singleton without ALBUM tag.
        (self.root / "Loose.flac").write_bytes(_make_minimal_flac({"TITLE": ["Solo"], "ARTIST": ["麻枝准"], "GENRE": ["J-Pop"], "DATE": ["2024-01-01"], "COUNTRY": ["Japan"]}))
        # 3. CUE-split album.
        (self.root / "CueAlb").mkdir()
        (self.root / "CueAlb/disc.flac").write_bytes(_make_minimal_flac({"ALBUM": ["Disc Album"], "ARTIST": ["麻枝准"]}))
        (self.root / "CueAlb/disc.cue").write_text('FILE "disc.flac" WAVE\n  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    INDEX 01 00:01:00\n', encoding="utf-8")

        part = guard.partition(self.root, run_id="run-draft")
        by_root = {u["unit_root"]: u for u in part["units"]}

        # Missing audio_prep.json fails cleanly with MISSING_AUDIO_PREP.
        with self.assertRaises(guard.GuardError) as ctx_miss:
            self.pub_mod.draft_plan(self.root, "run-draft", part, album_ids=[by_root["DraftAlb"]["album_id"]])
        self.assertEqual(ctx_miss.exception.issue["code"], "MISSING_AUDIO_PREP")

        # Seed audio_prep.json and prefetch_summary.json for all 3 units.
        for unit in part["units"]:
            aid = unit["album_id"]
            paths = pipeline._album_paths(self.root, "run-draft", aid)
            paths.evidence_dir.mkdir(parents=True, exist_ok=True)
            if unit["unit_root"] == "CueAlb":
                (paths.evidence_dir / "audio_prep.json").write_text(json.dumps({
                    "split_from_images": True,
                    "cue_images": [{"ok": True, "disc_number": 1, "source": "CueAlb/disc.flac", "source_sha256": "1" * 64, "pcm_sha256": "2" * 64, "pcm_bytes": 100,
                                    "tracks": [{"track_number": 1, "source": "CueAlb/disc.flac", "staged": f".musagetes/runs/run-draft/albums/{aid}/staging/01.flac"},
                                               {"track_number": 2, "source": "CueAlb/disc.flac", "staged": f".musagetes/runs/run-draft/albums/{aid}/staging/02.flac"}]}],
                    "tracks": [],
                }), encoding="utf-8")
            else:
                audio_files = [f for f in unit["files"] if f.endswith(".flac")]
                (paths.evidence_dir / "audio_prep.json").write_text(json.dumps({
                    "split_from_images": False,
                    "tracks": [{"ok": True, "source": f, "staged": f".musagetes/runs/run-draft/albums/{aid}/staging/{i:02d}.flac"} for i, f in enumerate(audio_files, 1)],
                    "cue_images": [],
                }), encoding="utf-8")
            if unit["unit_root"] == "DraftAlb":
                cov_rel = f".musagetes/runs/run-draft/albums/{aid}/evidence/apple_cover.jpg"
                (self.root / cov_rel).write_bytes(_make_image("JPEG", 600, 600))
                (paths.evidence_dir / "prefetch_summary.json").write_text(json.dumps({
                    "dual_source_complete": True,
                    "hints": {"upc": "4547366000001", "cue_isrcs": {"2": "JPXX02400222"}},
                    "apple_candidates": [{"releaseDate": "2024-03-15T00:00:00Z"}],
                    "musicbrainz_candidates": [{"date": "2024-03-15", "country": "JP", "barcode": "4547366000001", "label_info": [{"catalog-number": "SRCL-777", "label": {"name": "Sony"}}]}],
                    "cover_candidates": [{"kind": "apple_online", "path": cov_rel, "width": 600, "height": 600, "bytes": 5000}],
                }), encoding="utf-8")

        part_file = self.root / "part_draft.json"
        part_file.write_text(json.dumps(part), encoding="utf-8")
        out_buf = io.StringIO()
        with mock.patch.object(sys, "stdout", out_buf):
            rc = pipeline.main(["draft-plan", "--root", str(self.root), "--run-id", "run-draft", "--partition", str(part_file)])
        self.assertEqual(rc, 0)
        res = json.loads(out_buf.getvalue())
        self.assertTrue(res["ok"])
        albums_by_root = {a["unit_root"]: a for a in res["albums"]}

        # Inspect DraftAlb draft_plan.json & worker_brief.json
        draft_alb = json.loads((self.root / albums_by_root["DraftAlb"]["draft_plan_path"]).read_text(encoding="utf-8"))
        brief_alb = json.loads((self.root / albums_by_root["DraftAlb"]["worker_brief_path"]).read_text(encoding="utf-8"))
        t1_tags = draft_alb["tracks"][0]["tags"]
        t2_tags = draft_alb["tracks"][1]["tags"]
        self.assertEqual(t1_tags["ALBUM"], ["Demo Suite"])
        self.assertEqual(t1_tags["ALBUMARTIST"], ["麻枝准"])
        self.assertEqual(t1_tags["ISRC"], ["JPXX02400111"])
        self.assertEqual(t2_tags["ISRC"], ["JPXX02400222"])
        self.assertEqual(t1_tags["COUNTRY"], ["Japan"])
        self.assertEqual(t1_tags["CATALOGNUMBER"], ["SRCL-777"])
        self.assertEqual(t1_tags["LABEL"], ["Sony"])
        self.assertEqual(t1_tags["UPC"], ["4547366000001"])
        self.assertEqual((t1_tags["TRACKNUMBER"], t1_tags["TRACKTOTAL"]), (["01"], ["02"]))
        self.assertNotIn("COMMENT", t1_tags)
        self.assertNotIn("COPYRIGHT", t1_tags)
        self.assertEqual(draft_alb["cover_source"], "online")
        self.assertEqual(len(draft_alb["sidecars"]), 1)
        self.assertIn("stage-album", brief_alb["stage_command"])
        self.assertEqual(len(brief_alb["allowed_tags"]), 47)
        # Missing GENRE triggers pre-computed draft_tag_issues so worker sees exact gap immediately.
        self.assertGreater(brief_alb["draft_tag_issue_count"], 0)

        # Inspect Loose singleton & CueAlb split
        draft_loose = json.loads((self.root / albums_by_root["Loose.flac"]["draft_plan_path"]).read_text(encoding="utf-8"))
        self.assertEqual(draft_loose["tracks"][0]["kind"], "singleton")
        self.assertNotIn("ALBUM", draft_loose["tracks"][0]["tags"])
        draft_cue = json.loads((self.root / albums_by_root["CueAlb"]["draft_plan_path"]).read_text(encoding="utf-8"))
        self.assertTrue(draft_cue["split_from_images"])
        self.assertEqual(len(draft_cue["original_audio_files"]), 1)
        self.assertEqual(len(draft_cue["tracks"]), 2)

    def test_publish_batch_dry_run_confirm_publish_and_preserve_policy(self):
        state_dirs = ["custom/state"]
        # Seed two folders so partition assigns deterministic album_ids, then stage both.
        (self.root / "SrcA").mkdir()
        (self.root / "SrcA/01.flac").write_bytes(_make_minimal_flac())
        (self.root / "SrcA/02.flac").write_bytes(_make_minimal_flac())
        (self.root / "SrcB").mkdir()
        (self.root / "SrcB/disc.flac").write_bytes(_make_minimal_flac())
        part = guard.partition(self.root, run_id="run-pub", state_dirs=state_dirs)
        by_root = {u["unit_root"]: u for u in part["units"]}
        aid_a, aid_b = by_root["SrcA"]["album_id"], by_root["SrcB"]["album_id"]

        self._stage_ready_album(
            run_id="run-pub", album_id=aid_a, folder="SrcA", album_title="Album Alpha",
            count=2, sidecars=[("rip.log", b"eac log", "clean")],
            preserved=[("notes.txt", b"keep me")], state_dirs=state_dirs,
        )
        # Drop an extra stray temp file in SrcA's staging dir to prove _retire_staging_dir cleans it cleanly.
        (self.root / f"custom/state/runs/run-pub/albums/{aid_a}/staging/temp.tmp").write_bytes(b"tmp")
        self._stage_ready_album(
            run_id="run-pub", album_id=aid_b, folder="SrcB", album_title="Album Beta",
            count=2, sidecars=[("booklet.jpg", _make_image("JPEG", 200, 200), "preserve")],
            split_from_images=True, state_dirs=state_dirs,
        )

        # 1. Default dry-run: zero mutations outside state_dir!
        dry = self.pub_mod.publish_batch(self.root, "run-pub", part, options=self.pub_mod.PublishOptions(state_dirs=state_dirs))
        self.assertTrue(dry["ok"], dry)
        self.assertTrue(dry["dry_run"])
        self.assertTrue(dry["cross_album_paths_ok"])
        self.assertEqual(dry["tracks_total"], 4)
        self.assertFalse((self.root / "[麻枝准][Album Alpha][2025]").exists())

        # 2. Explicit --confirm-publish with delete-after-verification.
        def fake_pcm(paths, bits):
            if len(paths) == 2:
                return "a" * 64, 4096, "ffmpeg ..."
            idx = 1 if "01 - " in paths[0].name else 2
            return f"{idx:064x}", 2048, "ffmpeg ..."

        with (
            mock.patch.object(pipeline, "_verify_flac_integrity", return_value=None),
            mock.patch.object(pipeline, "_stream_pcm_sha256", side_effect=fake_pcm),
        ):
            pub = self.pub_mod.publish_batch(
                self.root, "run-pub", part,
                options=self.pub_mod.PublishOptions(confirm_publish=True, jobs=2, state_dirs=state_dirs),
            )
        self.assertTrue(pub["ok"], pub)
        self.assertFalse(pub["dry_run"])
        self.assertTrue(pub["cleanup_audit_ok"])
        self.assertTrue(pub["report_audit_ok"])
        self.assertTrue(pub["staging_audit_ok"])
        self.assertEqual(pub["history_albums_completed"], 2)
        self.assertEqual(pub["tracks_published"], 4)
        self.assertTrue((self.root / pub["report_md_path"]).is_file())
        # Targets published; originals & cleanable rip.log deleted; preserved files kept!
        self.assertTrue((self.root / "[麻枝准][Album Alpha][2025]/01 - Song 1 - 麻枝准.flac").is_file())
        self.assertTrue((self.root / "[麻枝准][Album Beta][2025]/02 - Song 2 - 麻枝准.flac").is_file())
        self.assertFalse((self.root / "SrcA/01.flac").exists())
        self.assertFalse((self.root / "SrcA/rip.log").exists())
        self.assertTrue((self.root / "SrcA/notes.txt").is_file())
        self.assertFalse((self.root / "SrcB/disc.flac").exists())
        self.assertTrue((self.root / "SrcB/booklet.jpg").is_file())
        self.assertTrue(guard.staging_audit(self.root, state_dirs)["ok"])
        self.assertTrue(guard.history(self.root, state_dirs)["ok"])

        # 3. --confirm-publish with --original-policy preserve keeps originals & sidecars untouched in place.
        with tempfile.TemporaryDirectory() as tmp2:
            root2 = Path(tmp2).resolve()
            orig_root = self.root
            self.root = root2
            try:
                (root2 / "KeepAlb").mkdir()
                (root2 / "KeepAlb/01.flac").write_bytes(_make_minimal_flac())
                part2 = guard.partition(root2, run_id="run-keep")
                aid_k = part2["units"][0]["album_id"]
                self._stage_ready_album(
                    run_id="run-keep", album_id=aid_k, folder="KeepAlb", album_title="Preserve Me",
                    count=1, sidecars=[("rip.log", b"keep log", "clean")],
                )
                with (
                    mock.patch.object(pipeline, "_verify_flac_integrity", return_value=None),
                    mock.patch.object(pipeline, "_stream_pcm_sha256", return_value=(f"{1:064x}", 2048, "ffmpeg ...")),
                ):
                    res_k = self.pub_mod.publish_batch(
                        root2, "run-keep", part2,
                        options=self.pub_mod.PublishOptions(confirm_publish=True, original_policy="preserve", jobs=1),
                    )
                self.assertTrue(res_k["ok"], res_k)
                self.assertIsNone(res_k["cleanup_audit_ok"])
                self.assertTrue(res_k["staging_audit_ok"])
                self.assertTrue((root2 / "KeepAlb/01.flac").is_file())
                self.assertTrue((root2 / "KeepAlb/rip.log").is_file())
                self.assertTrue((root2 / "[麻枝准][Preserve Me][2025]/01 - Song 1 - 麻枝准.flac").is_file())
            finally:
                self.root = orig_root

    def test_publish_batch_guards_bite_and_cli_exit_codes(self):
        # Invalid options rejected.
        with self.assertRaises(guard.GuardError) as c_pol:
            self.pub_mod.publish_batch(self.root, "run-g", {"units": []}, options=self.pub_mod.PublishOptions(original_policy="wipe-all"))
        self.assertEqual(c_pol.exception.issue["code"], "INVALID_ORIGINAL_POLICY")
        with self.assertRaises(guard.GuardError) as c_jobs:
            self.pub_mod.publish_batch(self.root, "run-g", {"units": []}, options=self.pub_mod.PublishOptions(jobs=0))
        self.assertEqual(c_jobs.exception.issue["code"], "INVALID_JOBS")
        with self.assertRaises(guard.GuardError) as c_empty:
            self.pub_mod.publish_batch(self.root, "run-g", {"units": []})
        self.assertEqual(c_empty.exception.issue["code"], "NO_PUBLISHABLE_ALBUMS")

        # Missing handoff rejected.
        (self.root / "Alb1").mkdir()
        (self.root / "Alb1/01.flac").write_bytes(_make_minimal_flac())
        (self.root / "Alb2").mkdir()
        (self.root / "Alb2/01.flac").write_bytes(_make_minimal_flac())
        part = guard.partition(self.root, run_id="run-g")
        by_root = {u["unit_root"]: u for u in part["units"]}
        aid1, aid2 = by_root["Alb1"]["album_id"], by_root["Alb2"]["album_id"]
        with self.assertRaises(guard.GuardError) as c_mh:
            self.pub_mod.publish_batch(self.root, "run-g", part, options=self.pub_mod.PublishOptions(album_ids=[aid1]))
        self.assertEqual(c_mh.exception.issue["code"], "MISSING_HANDOFF")

        # Cross-album collision (two albums rendering the SAME target path) caught before any publish!
        self._stage_ready_album(run_id="run-g", album_id=aid1, folder="Alb1", album_title="Same Title", count=1)
        self._stage_ready_album(run_id="run-g", album_id=aid2, folder="Alb2", album_title="Same Title", count=1)
        part_file = self.root / "part_g.json"
        part_file.write_text(json.dumps(part), encoding="utf-8")
        buf_col = io.StringIO()
        with mock.patch.object(sys, "stdout", buf_col):
            rc_col = pipeline.main(["publish-batch", "--root", str(self.root), "--run-id", "run-g", "--partition", str(part_file), "--confirm-publish"])
        self.assertEqual(rc_col, 1)
        self.assertEqual(json.loads(buf_col.getvalue())["stage"], "cross_album_check_paths")
        self.assertFalse((self.root / "[麻枝准][Same Title][2025]").exists())

        # PCM mismatch during --confirm-publish aborts BEFORE cleanup or COMMITTED events!
        with (
            mock.patch.object(pipeline, "_verify_flac_integrity", return_value=None),
            mock.patch.object(pipeline, "_stream_pcm_sha256", return_value=("0" * 64, 2048, "ffmpeg ...")),
        ):
            with self.assertRaises(guard.GuardError) as c_pcm:
                self.pub_mod.publish_batch(self.root, "run-g", part, options=self.pub_mod.PublishOptions(album_ids=[aid1], confirm_publish=True, jobs=1))
        self.assertEqual(c_pcm.exception.issue["code"], "PCM_MISMATCH")
        # Original audio is untouched and no COMMITTED/FINALIZED event was emitted after failed PCM check!
        self.assertTrue((self.root / "Alb1/01.flac").is_file())
        self.assertFalse((self.root / f".musagetes/runs/run-g/albums/{aid1}/events/000003.json").exists())

        # TARGET_EXISTS refusal (target was published before PCM failed; re-create staged file to reach TARGET_EXISTS check).
        (self.root / f".musagetes/runs/run-g/albums/{aid1}/staging/01.flac").write_bytes(
            (self.root / "[麻枝准][Same Title][2025]/01 - Song 1 - 麻枝准.flac").read_bytes()
        )
        with self.assertRaises(guard.GuardError) as c_ex:
            self.pub_mod.publish_batch(self.root, "run-g", part, options=self.pub_mod.PublishOptions(album_ids=[aid1]))
        self.assertEqual(c_ex.exception.issue["code"], "TARGET_EXISTS")

        # STAGED_HASH_MISMATCH refusal.
        shutil.rmtree(self.root / "[麻枝准][Same Title][2025]")
        (self.root / f".musagetes/runs/run-g/albums/{aid2}/staging/01.flac").write_bytes(b"tampered")
        with self.assertRaises(guard.GuardError) as c_hm:
            self.pub_mod.publish_batch(self.root, "run-g", part, options=self.pub_mod.PublishOptions(album_ids=[aid2]))
        self.assertEqual(c_hm.exception.issue["code"], "STAGED_HASH_MISMATCH")

        # ALBUM_NOT_READY when handoff has blockers.
        ho_p = self.root / f".musagetes/runs/run-g/albums/{aid2}/evidence/worker_handoff.json"
        ho_data = json.loads(ho_p.read_text(encoding="utf-8"))
        ho_data["blockers"] = [{"code": "COVER_MISSING"}]
        ho_p.write_text(json.dumps(ho_data), encoding="utf-8")
        with self.assertRaises(guard.GuardError) as c_nr:
            self.pub_mod.publish_batch(self.root, "run-g", part, options=self.pub_mod.PublishOptions(album_ids=[aid2]))
        self.assertEqual(c_nr.exception.issue["code"], "ALBUM_NOT_READY")

    @unittest.skipUnless(shutil.which("flac") and shutil.which("ffmpeg"), "flac and ffmpeg required for real full-pipeline test")
    def test_full_v012_pipeline_real_audio_end_to_end(self):
        (self.root / "RawReal").mkdir()
        _make_wav(self.root / "RawReal/01.wav", frames=4410)
        (self.root / "RawReal/rip.log").write_text("log", encoding="utf-8")
        part = guard.partition(self.root, run_id="run-e2e")
        aid = part["units"][0]["album_id"]

        # 1. prepare-audio (real WAV -> FLAC -8 + PCM SHA-256)
        prep = pipeline.prepare_audio(self.root, "run-e2e", part, jobs=1)
        self.assertTrue(prep["ok"], prep)
        # 2. draft-plan
        drafts = self.pub_mod.draft_plan(self.root, "run-e2e", part)
        self.assertTrue(drafts["ok"], drafts)
        draft = json.loads((self.root / drafts["albums"][0]["draft_plan_path"]).read_text(encoding="utf-8"))
        # 3. Worker fills semantic tags & cover and runs stage-album
        cov_rel = f".musagetes/runs/run-e2e/albums/{aid}/evidence/front.jpg"
        (self.root / cov_rel).write_bytes(_make_image("JPEG", 400, 400))
        draft.update({
            "match_status": "FULL", "online_metadata_verified": True,
            "online_cover_verified": True, "cover_source": "online", "cover_path": cov_rel,
        })
        draft["tracks"][0]["tags"] = _valid_tags(1, 1) | {"ALBUM": ["Real Pipeline OST"]}
        draft["sidecars"][0]["action"] = "clean"
        staged = pipeline.stage_album(self.root, "run-e2e", aid, draft)
        self.assertTrue(staged["ok"], staged)
        # 4. publish-batch --confirm-publish (real flac -t + ffmpeg PCM + 5-stage cleanup + report + history + staging-audit!)
        pub = self.pub_mod.publish_batch(self.root, "run-e2e", part, options=self.pub_mod.PublishOptions(confirm_publish=True, jobs=1))
        self.assertTrue(pub["ok"], pub)
        self.assertTrue((self.root / "[麻枝准][Real Pipeline OST][2025]/01 - Song 1 - 麻枝准.flac").is_file())
        self.assertFalse((self.root / "RawReal").exists())
        self.assertTrue(guard.staging_audit(self.root)["ok"])
        self.assertTrue(guard.history(self.root)["ok"])

    def test_publish_batch_bytes_and_packets_equivalence_modes(self):
        # 1. Byte-identical non-PCM track (source_sha256 == staged_sha256, no pcm_sha256) uses method="bytes" with no evidence key in cleanup-audit.
        (self.root / "BytesAlb").mkdir()
        cov_bytes = _make_image("PNG", 200, 200)
        identical_flac = _make_minimal_flac(_valid_tags(1, 1) | {"ALBUM": ["Byte Identical"]}, cov_bytes)
        (self.root / "BytesAlb/01.flac").write_bytes(identical_flac)
        part = guard.partition(self.root, run_id="run-eq")
        aid_b = part["units"][0]["album_id"]
        paths_b = pipeline._album_paths(self.root, "run-eq", aid_b)
        paths_b.staging_dir.mkdir(parents=True, exist_ok=True)
        paths_b.evidence_dir.mkdir(parents=True, exist_ok=True)
        st_b = f".musagetes/runs/run-eq/albums/{aid_b}/staging/01.flac"
        cov_b = f".musagetes/runs/run-eq/albums/{aid_b}/evidence/cover.png"
        (self.root / st_b).write_bytes(identical_flac)
        (self.root / cov_b).write_bytes(cov_bytes)
        # No audio_prep.json -> pcm_sha256 is None -> triggers bytes equivalence!
        st_res = pipeline.stage_album(self.root, "run-eq", aid_b, {
            "schema_version": 1, "unit_root": "BytesAlb", "match_status": "FULL",
            "online_metadata_verified": True, "online_cover_verified": True,
            "cover_source": "online", "cover_path": cov_b,
            "tracks": [{"source": "BytesAlb/01.flac", "staged": st_b, "kind": "album", "tags": _valid_tags(1, 1) | {"ALBUM": ["Byte Identical"]}, "skip_tag_write": True}],
        })
        self.assertTrue(st_res["ok"], st_res)
        pub_b = self.pub_mod.publish_batch(self.root, "run-eq", part, options=self.pub_mod.PublishOptions(confirm_publish=True, jobs=1))
        self.assertTrue(pub_b["ok"], pub_b)
        ca_b = json.loads((paths_b.evidence_dir / "cleanup_manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(ca_b["entries"][0]["equivalence"], {"method": "bytes"})

        # 2. Tag-changed non-PCM track (source_sha256 != staged_sha256, no pcm_sha256) uses method="packets" via ffmpeg -c copy -f hash.
        (self.root / "PktAlb").mkdir()
        (self.root / "PktAlb/01.flac").write_bytes(_make_minimal_flac({"TITLE": ["Old"]}))
        part_p = guard.partition(self.root, run_id="run-pkt")
        aid_p = next(u["album_id"] for u in part_p["units"] if u["unit_root"] == "PktAlb")
        paths_p = pipeline._album_paths(self.root, "run-pkt", aid_p)
        paths_p.staging_dir.mkdir(parents=True, exist_ok=True)
        paths_p.evidence_dir.mkdir(parents=True, exist_ok=True)
        st_p = f".musagetes/runs/run-pkt/albums/{aid_p}/staging/01.flac"
        cov_p = f".musagetes/runs/run-pkt/albums/{aid_p}/evidence/cover.png"
        (self.root / st_p).write_bytes(_make_minimal_flac(_valid_tags(1, 1) | {"ALBUM": ["Packet Verified"]}, cov_bytes))
        (self.root / cov_p).write_bytes(cov_bytes)
        st_p_res = pipeline.stage_album(self.root, "run-pkt", aid_p, {
            "schema_version": 1, "unit_root": "PktAlb", "match_status": "FULL",
            "online_metadata_verified": True, "online_cover_verified": True,
            "cover_source": "online", "cover_path": cov_p,
            "tracks": [{"source": "PktAlb/01.flac", "staged": st_p, "kind": "album", "tags": _valid_tags(1, 1) | {"ALBUM": ["Packet Verified"]}, "skip_tag_write": True}],
        })
        self.assertTrue(st_p_res["ok"], st_p_res)
        with mock.patch.object(self.pub_mod, "_stream_packet_sha256", return_value=("9" * 64, "ffmpeg -v error ...")):
            pub_p = self.pub_mod.publish_batch(self.root, "run-pkt", part_p, options=self.pub_mod.PublishOptions(album_ids=[aid_p], confirm_publish=True, jobs=1))
        self.assertTrue(pub_p["ok"], pub_p)
        ca_p = json.loads((paths_p.evidence_dir / "cleanup_manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(ca_p["entries"][0]["equivalence"]["method"], "packets")
        self.assertIn("evidence", ca_p["entries"][0]["equivalence"])

        # 3. Packet mismatch raises PACKET_MISMATCH!
        with mock.patch.object(self.pub_mod, "_stream_packet_sha256", side_effect=[("1" * 64, "cmd"), ("2" * 64, "cmd")]):
            tr = {
                "source": "[麻枝准][Packet Verified][2025]/01 - Song 1 - 麻枝准.flac",
                "source_sha256": "0" * 64,
                "target": "[麻枝准][Packet Verified][2025]/01 - Song 1 - 麻枝准.flac",
                "staged_sha256": guard.fingerprint(self.root / "[麻枝准][Packet Verified][2025]/01 - Song 1 - 麻枝准.flac"),
            }
            with self.assertRaises(guard.GuardError) as c_pm:
                self.pub_mod._compute_track_equivalence(self.root, tr)
            self.assertEqual(c_pm.exception.issue["code"], "PACKET_MISMATCH")

    def test_review_regressions_webp_cover_multidisc_isrc_uppercase_sha_symlink_rmdir_and_handoff(self):
        # 1. Downloaded WebP cover is rejected by _download_single_cover_url (not saved as .jpg for stage-album to reject).
        webp_bytes = _make_image("WEBP", 300, 300)
        ctx = pipeline._FetchContext(
            root=self.root, throttle_mod=None, throttle_state=self.root / "t.json",
            user_agent="Musagetes/test", skip_hosts=set(), blocked_hosts=set(),
            http_opener=lambda req, timeout: (200, {}, webp_bytes), sleep_fn=lambda _: None,
        )
        out_stem = self.root / ".musagetes/runs/run-rev/albums/alb-1/evidence/caa_cover"
        self.assertIsNone(pipeline._download_single_cover_url(ctx, "https://caa.test/front.webp", out_stem, 16_000_000))
        self.assertFalse(out_stem.with_suffix(".jpg").exists())
        self.assertFalse(out_stem.with_suffix(".png").exists())

        # 2. Multi-disc CUE ISRCs stay isolated per disc (Disc 2 does not overwrite Disc 1 in draft-plan!).
        (self.root / "MultiCue/CD1").mkdir(parents=True)
        (self.root / "MultiCue/CD2").mkdir(parents=True)
        (self.root / "MultiCue/CD1/disc1.flac").write_bytes(_make_minimal_flac({"ALBUM": ["Two Disc OST"], "ARTIST": ["麻枝准"]}))
        (self.root / "MultiCue/CD2/disc2.flac").write_bytes(_make_minimal_flac({"ALBUM": ["Two Disc OST"], "ARTIST": ["麻枝准"]}))
        (self.root / "MultiCue/CD1/disc1.cue").write_text(
            'FILE "disc1.flac" WAVE\n  TRACK 01 AUDIO\n    ISRC JP0100000001\n    INDEX 01 00:00:00\n', encoding="utf-8",
        )
        (self.root / "MultiCue/CD2/disc2.cue").write_text(
            'FILE "disc2.flac" WAVE\n  TRACK 01 AUDIO\n    ISRC JP0200000001\n    INDEX 01 00:00:00\n', encoding="utf-8",
        )
        part_md = guard.partition(self.root, run_id="run-md")
        unit_md = next(u for u in part_md["units"] if u["unit_root"] == "MultiCue")
        aid_md = unit_md["album_id"]
        paths_md = pipeline._album_paths(self.root, "run-md", aid_md)
        paths_md.evidence_dir.mkdir(parents=True, exist_ok=True)
        (paths_md.evidence_dir / "audio_prep.json").write_text(json.dumps({
            "split_from_images": True,
            "cue_images": [
                {"ok": True, "disc_number": 1, "source": "MultiCue/CD1/disc1.flac", "source_sha256": "1" * 64, "tracks": [{"track_number": 1, "source": "MultiCue/CD1/disc1.flac", "staged": f".musagetes/runs/run-md/albums/{aid_md}/staging/0101.flac"}]},
                {"ok": True, "disc_number": 2, "source": "MultiCue/CD2/disc2.flac", "source_sha256": "2" * 64, "tracks": [{"track_number": 1, "source": "MultiCue/CD2/disc2.flac", "staged": f".musagetes/runs/run-md/albums/{aid_md}/staging/0201.flac"}]},
            ],
            "tracks": [],
        }), encoding="utf-8")
        drafts_md = self.pub_mod.draft_plan(self.root, "run-md", part_md, album_ids=[aid_md])
        draft_md = json.loads((self.root / drafts_md["albums"][0]["draft_plan_path"]).read_text(encoding="utf-8"))
        self.assertEqual(draft_md["tracks"][0]["tags"]["ISRC"], ["JP0100000001"])
        self.assertEqual(draft_md["tracks"][1]["tags"]["ISRC"], ["JP0200000001"])

        # 3. Symlinked ancestor in _rmdir_empty_tree is rejected without touching external directory!
        with tempfile.TemporaryDirectory() as external_dir:
            ext_sub = Path(external_dir).resolve() / "EmptyChild"
            ext_sub.mkdir()
            (self.root / "SymParent").symlink_to(Path(external_dir).resolve())
            with self.assertRaises(guard.GuardError) as c_sym:
                self.pub_mod._rmdir_empty_tree(self.root, "SymParent/EmptyChild")
            self.assertEqual(c_sym.exception.issue["code"], "SYMLINK")
            self.assertTrue(ext_sub.is_dir())
            (self.root / "SymParent").unlink()

        # 4. Uppercase hex SHA-256 in sidecars & preserved_in_place_files normalizes cleanly during publish-batch.
        shutil.rmtree(self.root / ".musagetes")
        (self.root / "UpperAlb").mkdir()
        (self.root / "UpperAlb/01.flac").write_bytes(_make_minimal_flac())
        part_u = guard.partition(self.root, run_id="run-up")
        aid_u = next(u["album_id"] for u in part_u["units"] if u["unit_root"] == "UpperAlb")
        self._stage_ready_album(
            run_id="run-up", album_id=aid_u, folder="UpperAlb", album_title="Uppercase SHA", count=1,
            sidecars=[("rip.log", b"log", "clean")], preserved=[("keep.txt", b"keep")],
        )
        # Rewrite sidecar_plan.json and worker_handoff.json with UPPERCASE hex digests (allowed by check-sidecars & stage-album).
        ev_u = self.root / f".musagetes/runs/run-up/albums/{aid_u}/evidence"
        sc_p = ev_u / "sidecar_plan.json"
        sc_d = json.loads(sc_p.read_text(encoding="utf-8"))
        sc_d["entries"][0]["sha256"] = sc_d["entries"][0]["sha256"].upper()
        sc_p.write_text(json.dumps(sc_d), encoding="utf-8")
        ho_p = ev_u / "worker_handoff.json"
        ho_d = json.loads(ho_p.read_text(encoding="utf-8"))
        ho_d["preserved_in_place_files"][0]["sha256"] = ho_d["preserved_in_place_files"][0]["sha256"].upper()
        ho_p.write_text(json.dumps(ho_d), encoding="utf-8")
        with (
            mock.patch.object(pipeline, "_verify_flac_integrity", return_value=None),
            mock.patch.object(pipeline, "_stream_pcm_sha256", return_value=(f"{1:064x}", 2048, "ffmpeg ...")),
        ):
            pub_u = self.pub_mod.publish_batch(self.root, "run-up", part_u, options=self.pub_mod.PublishOptions(album_ids=[aid_u], confirm_publish=True, jobs=1))
        self.assertTrue(pub_u["ok"], pub_u)

        # 5. Mismatched original_audio_files raises structured GuardError("INVALID_HANDOFF"), not raw KeyError.
        bad_ho = {"album_id": "a", "split_from_images": True, "tracks": [{"source": "A/1.flac"}], "original_audio_files": [{"path": "A/missing.flac", "sha256": "0" * 64}]}
        with self.assertRaises(guard.GuardError) as c_ih:
            self.pub_mod._verify_split_image_equivalence(self.root, bad_ho, paths_md)
        self.assertEqual(c_ih.exception.issue["code"], "INVALID_HANDOFF")


if __name__ == "__main__":
    unittest.main()
