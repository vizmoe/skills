from __future__ import annotations

import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

from mutagen import flac
from PIL import Image

ROOT = Path(__file__).resolve().parents[3]
SCRIPTS = ROOT / "skills/musagetes/scripts"
sys.path.insert(0, str(SCRIPTS))
import library_guard as guard
import music_rules as rules


def _make_png(size: int = 128) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (size, size), (20, 60, 110)).save(buf, format="PNG")
    return buf.getvalue()


def _make_flac(tags: dict[str, list[str]], cover: bytes | None = None) -> bytes:
    streaminfo = (
        bytes([0x80, 0x00, 0x00, 0x22])
        + b"\x10\x00\x10\x00"
        + b"\x00\x00\x00\x00\x00\x00"
        + b"\x0a\xc4\x40\xf0\x00\x00\x00\x01"
        + (b"\x00" * 16)
    )
    frame = b"\xff\xf8\x69\x08\x00\x00\xbf\x03\x69"
    with tempfile.NamedTemporaryFile(suffix=".flac", delete=False) as handle:
        path = Path(handle.name)
        handle.write(b"fLaC" + streaminfo + frame)
    try:
        audio = flac.FLAC(path)
        for key, vals in tags.items():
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


def _album_tags(track: int = 1, total: int = 2, disc: int = 1, disc_total: int = 1) -> dict[str, list[str]]:
    return {
        "TITLE": [f"Track {track}"],
        "ARTIST": ["麻枝准"],
        "DATE": ["2024-05-01"],
        "COUNTRY": ["Japan"],
        "GENRE": ["J-Pop"],
        "ALBUM": ["Starlight"],
        "ALBUMARTIST": ["麻枝准"],
        "TRACKNUMBER": [f"{track:02d}"],
        "TRACKTOTAL": [f"{total:02d}"],
        "DISCNUMBER": [f"{disc:02d}"],
        "DISCTOTAL": [f"{disc_total:02d}"],
    }


class ToolchainPerfAndParallelTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()

    def test_cjk_name_internal_space_emitted_once_not_duplicated(self):
        checked = rules.check_tags(_album_tags() | {"ARTIST": ["麻枝 准"], "ALBUMARTIST": ["麻枝 准"]})
        cjk_issues = [i for i in checked["issues"] if i["code"] == "CJK_NAME_INTERNAL_SPACE"]
        self.assertEqual(len(cjk_issues), 2, cjk_issues)
        self.assertEqual([i["field"] for i in cjk_issues], ["ARTIST", "ALBUMARTIST"])

    def test_lazy_imports_skip_heavy_packages_on_lightweight_commands(self):
        probe = (
            "import sys; sys.path.insert(0, %r); "
            "import library_guard; "
            "library_guard.guard_schema(); "
            "heavy = [m for m in ('mutagen', 'PIL', 'yaml', 'zipfile', 'tarfile') if m in sys.modules]; "
            "print(','.join(heavy))"
        ) % str(SCRIPTS)
        res = subprocess.run([sys.executable, "-B", "-c", probe], text=True, capture_output=True, check=True)
        self.assertEqual(res.stdout.strip(), "", f"Unexpected eager imports: {res.stdout.strip()}")

    def test_inspect_album_and_batch_commands_deduplicate_cover_decodes(self):
        album_dir = self.root / "Album_One"
        album_dir.mkdir()
        cover = _make_png(200)
        cover_sha = hashlib.sha256(cover).hexdigest()
        (album_dir / "front.png").write_bytes(cover)
        tracks = []
        for idx in range(1, 7):
            rel = f"Album_One/{idx:02d}.flac"
            (self.root / rel).write_bytes(_make_flac(_album_tags(idx, 6), cover))
            tracks.append(rel)

        real_decode = rules.decode_image
        call_count = 0

        def counting_decode(source, crop=None):
            nonlocal call_count
            call_count += 1
            return real_decode(source, crop=crop)

        with mock.patch.object(rules, "decode_image", side_effect=counting_decode):
            res = guard.inspect_album(self.root, album_dir="Album_One", compact=True)

        self.assertTrue(res["ok"], res)
        self.assertEqual(len(res["audio"]), 6)
        self.assertEqual(res["cover_decode_cache_entries"], 1)
        # 1 decode for the 6 identical embedded FLAC covers + 1 decode for front.png = 2 total (not 7!).
        self.assertEqual(call_count, 2)
        for item in res["audio"]:
            self.assertEqual(item["pictures"][0]["sha256"], cover_sha)
            self.assertTrue(item["pictures"][0]["decoded"])
            self.assertEqual(item["pictures"][0]["width"], 200)

        # Batch check-readback with --quiet-ok + shared cover cache via stdin.
        rb_req = {
            "items": [
                {
                    "audio": rel,
                    "kind": "album",
                    "expected_tags": _album_tags(i + 1, 6),
                    "require_cover": True,
                    "expected_cover_sha256": cover_sha,
                }
                for i, rel in enumerate(tracks)
            ]
        }
        rb_proc = subprocess.run(
            [sys.executable, str(SCRIPTS / "library_guard.py"), "check-readback",
             "--root", str(self.root), "--input", "-", "--quiet-ok", "--compact"],
            input=json.dumps(rb_req), text=True, capture_output=True, check=True,
        )
        rb_data = json.loads(rb_proc.stdout)
        self.assertTrue(rb_data["ok"])
        self.assertEqual(rb_data["checked"], 6)
        self.assertEqual(rb_data["cover_decode_cache_entries"], 1)
        for item in rb_data["items"]:
            self.assertNotIn("actual_tags", item)

        # Batch check-tags via stdin and multi-target audio-info CLI.
        tags_req = {"items": [{"id": f"t{i}", "kind": "album", "tags": _album_tags(i, 6)} for i in range(1, 4)]}
        t_proc = subprocess.run(
            [sys.executable, str(SCRIPTS / "library_guard.py"), "check-tags", "--input", "-", "--compact"],
            input=json.dumps(tags_req), text=True, capture_output=True, check=True,
        )
        t_data = json.loads(t_proc.stdout)
        self.assertTrue(t_data["ok"])
        self.assertEqual(t_data["checked"], 3)

    def test_inventory_subdir_skip_video_hash_and_parallel_hash_parity(self):
        (self.root / "A").mkdir()
        (self.root / "B").mkdir()
        for idx in range(6):
            (self.root / f"A/track{idx}.flac").write_bytes(f"audio-{idx}".encode() * 4096)
        (self.root / "A/bonus.vob").write_bytes(b"video" * 4096)
        (self.root / "B/other.flac").write_bytes(b"other-album")

        seq = guard.inventory(self.root, with_hash=True, jobs=1)
        par = guard.inventory(self.root, with_hash=True, jobs=4)
        self.assertEqual(seq["files"], par["files"])

        scoped = guard.inventory(self.root, with_hash=True, subdir="A", skip_video_hash=True, jobs=4)
        self.assertEqual(scoped["subdir"], "A")
        by_path = {f["path"]: f for f in scoped["files"]}
        self.assertNotIn("B/other.flac", by_path)
        self.assertIn("sha256", by_path["A/track0.flac"])
        self.assertNotIn("sha256", by_path["A/bonus.vob"])

    def test_partition_is_strictly_album_level_and_flags_blockers(self):
        # Album A: multi-disc + DVD bonus -> must stay ONE single album unit!
        for rel, content in (
            ("Album_A/CD1/01.flac", b"cd1-1"),
            ("Album_A/CD1/02.flac", b"cd1-2"),
            ("Album_A/CD2/01.flac", b"cd2-1"),
            ("Album_A/DVD_Bonus/VIDEO_TS/VTS_01_1.VOB", b"vob"),
            ("Album_B/01.flac", b"b1"),
            ("Album_B/cover.jpg", b"jpg"),
            ("Album_C_Audio/disc.flac", b"img"),
            ("Album_C/sheet.cue", b'FILE "../Album_C_Audio/disc.flac" WAVE\n  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n'),
            ("Loose_Single.mp3", b"mp3"),
            ("Trap/escape.cue", b'FILE "../../outside.wav" WAVE\n  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n'),
        ):
            p = self.root / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(content)

        part = guard.partition(self.root, run_id="run-01")
        self.assertTrue(part["ok"])
        self.assertEqual(part["granularity"], "album")
        units_by_root = {u["unit_root"]: u for u in part["units"]}

        # Album_A keeps CD1, CD2, and DVD_Bonus together in ONE unit (never split inside an album).
        self.assertIn("Album_A", units_by_root)
        self.assertEqual(
            units_by_root["Album_A"]["files"],
            ["Album_A/CD1/01.flac", "Album_A/CD1/02.flac", "Album_A/CD2/01.flac", "Album_A/DVD_Bonus/VIDEO_TS/VTS_01_1.VOB"],
        )
        self.assertTrue(units_by_root["Album_A"]["parallel_safe"])
        self.assertIn("run-01", units_by_root["Album_A"]["isolated_paths"]["staging_dir"])

        # Album_B is a distinct parallel-safe unit.
        self.assertIn("Album_B", units_by_root)
        self.assertTrue(units_by_root["Album_B"]["parallel_safe"])

        # Loose singleton at root stays isolated.
        self.assertIn("Loose_Single.mp3", units_by_root)
        self.assertTrue(units_by_root["Loose_Single.mp3"]["is_single_file"])

        # Trap CUE is flagged not parallel_safe with CUE_PATH_ESCAPE blocker.
        self.assertIn("Trap", units_by_root)
        self.assertFalse(units_by_root["Trap"]["parallel_safe"])
        self.assertIn("CUE_PATH_ESCAPE", {b["code"] for b in units_by_root["Trap"]["blockers"]})
        self.assertGreaterEqual(part["recommended_concurrency"], 1)
        self.assertLessEqual(part["recommended_concurrency"], part["parallel_safe_count"])
        self.assertEqual(part["resource_budget"]["per_worker_memory_mib"], 256)
        self.assertEqual(part["resource_budget"]["max_workers"], 4)

    def test_partition_folds_non_audio_descendants_and_bdmv_trees_into_owning_unit(self):
        for rel, content in (
            ("Album_Main/01.flac", b"a1"),
            ("Album_Main/Scans/booklet_01.jpg", b"jpg1"),
            ("Album_Main/Spectrograms/01.png", b"png1"),
            ("Album_Main/BDMV/index.bdmv", b"bd1"),
            ("Album_Main/BDMV/BACKUP/CLIPINF/00001.clpi", b"clpi1"),
            ("Album_Main/Bonus_BD/BDMV/STREAM/00001.m2ts", b"m2ts1"),
            ("Album_Main/Bonus_Single/01.flac", b"sub1"),
            ("Album_Main/Bonus_Single/Scans/front.jpg", b"subjpg"),
            ("Standalone_BD/BDMV/index.bdmv", b"bd2"),
            ("Standalone_BD/BDMV/BACKUP/CLIPINF/00001.clpi", b"clpi2"),
            ("Standalone_BD/BDMV/STREAM/00001.m2ts", b"m2ts2"),
            ("BDMV/BACKUP/PLAYLIST/00000.mpls", b"mpls"),
            ("Loose_Scans/01.jpg", b"loose"),
        ):
            p = self.root / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(content)

        part = guard.partition(self.root, run_id="run-fold")
        self.assertTrue(part["ok"])
        units_by_root = {u["unit_root"]: u for u in part["units"]}

        # Scans, Spectrograms, and nested BDMV trees fold into Album_Main (no fragment units).
        self.assertEqual(
            set(units_by_root),
            {"Album_Main", "Album_Main/Bonus_Single", "Standalone_BD", "BDMV", "Loose_Scans"},
        )
        self.assertEqual(
            units_by_root["Album_Main"]["files"],
            [
                "Album_Main/01.flac",
                "Album_Main/BDMV/BACKUP/CLIPINF/00001.clpi",
                "Album_Main/BDMV/index.bdmv",
                "Album_Main/Bonus_BD/BDMV/STREAM/00001.m2ts",
                "Album_Main/Scans/booklet_01.jpg",
                "Album_Main/Spectrograms/01.png",
            ],
        )
        # Nested audio sub-album keeps its own unit AND owns its own Scans/ folder.
        self.assertEqual(
            units_by_root["Album_Main/Bonus_Single"]["files"],
            ["Album_Main/Bonus_Single/01.flac", "Album_Main/Bonus_Single/Scans/front.jpg"],
        )
        # Standalone BD collapses all BDMV/BACKUP/** subdirectories into one unit.
        self.assertEqual(
            units_by_root["Standalone_BD"]["files"],
            [
                "Standalone_BD/BDMV/BACKUP/CLIPINF/00001.clpi",
                "Standalone_BD/BDMV/STREAM/00001.m2ts",
                "Standalone_BD/BDMV/index.bdmv",
            ],
        )
        # Root-level BDMV and standalone Loose_Scans stay clean single units.
        self.assertEqual(units_by_root["BDMV"]["files"], ["BDMV/BACKUP/PLAYLIST/00000.mpls"])
        self.assertEqual(units_by_root["Loose_Scans"]["files"], ["Loose_Scans/01.jpg"])

    def test_partition_concurrency_budget_and_max_workers_cli(self):
        rec, budget = guard.compute_recommended_concurrency(
            10, cpu_count=16, usable_memory_bytes=16 * 1024 * 1024 * 1024
        )
        self.assertEqual(rec, 4)
        self.assertEqual(
            budget,
            {
                "per_worker_memory_mib": 256,
                "cpu_count": 16,
                "usable_memory_mib": 16384,
                "max_workers": 4,
            },
        )
        # Low memory clamps to 1 worker.
        low_mem, _ = guard.compute_recommended_concurrency(
            10, cpu_count=16, usable_memory_bytes=300 * 1024 * 1024
        )
        self.assertEqual(low_mem, 1)
        # Low CPU clamps to floor(cpu_count / 2).
        low_cpu, _ = guard.compute_recommended_concurrency(
            10, cpu_count=4, usable_memory_bytes=8 * 1024 * 1024 * 1024
        )
        self.assertEqual(low_cpu, 2)
        # Explicit max_workers raises the cap up to resource/unit limits.
        custom, custom_budget = guard.compute_recommended_concurrency(
            8, max_workers=6, cpu_count=16, usable_memory_bytes=8 * 1024 * 1024 * 1024
        )
        self.assertEqual(custom, 6)
        self.assertEqual(custom_budget["max_workers"], 6)
        # Zero parallel-safe units yields 0 recommended workers.
        zero_rec, _ = guard.compute_recommended_concurrency(
            0, cpu_count=8, usable_memory_bytes=8 * 1024 * 1024 * 1024
        )
        self.assertEqual(zero_rec, 0)
        for bad in (0, -2, True):
            with self.assertRaises(guard.GuardError):
                guard.compute_recommended_concurrency(2, max_workers=bad)

        # CLI --max-workers works and rejects invalid values; blocked-only library recommends 0.
        for rel, content in (("A/01.flac", b"a"), ("B/01.flac", b"b")):
            p = self.root / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(content)
        capped = subprocess.run(
            [sys.executable, str(SCRIPTS / "library_guard.py"), "partition",
             "--root", str(self.root), "--max-workers", "1", "--compact"],
            text=True, capture_output=True, check=True,
        )
        capped_data = json.loads(capped.stdout)
        self.assertEqual(capped_data["recommended_concurrency"], 1)
        self.assertEqual(capped_data["resource_budget"]["max_workers"], 1)

        invalid = subprocess.run(
            [sys.executable, str(SCRIPTS / "library_guard.py"), "partition",
             "--root", str(self.root), "--max-workers", "0", "--compact"],
            text=True, capture_output=True,
        )
        self.assertEqual(invalid.returncode, 2)
        self.assertEqual(json.loads(invalid.stdout)["issues"][0]["code"], "INVALID_MAX_WORKERS")

        blocked_root = self.root / "blocked_lib"
        (blocked_root / "Trap").mkdir(parents=True)
        (blocked_root / "Trap/escape.cue").write_bytes(b'FILE "../../outside.wav" WAVE\n  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n')
        blocked_part = guard.partition(blocked_root)
        self.assertEqual(blocked_part["parallel_safe_count"], 0)
        self.assertEqual(blocked_part["recommended_concurrency"], 0)

    def test_source_throttle_locked_reserve_concurrent_multi_process(self):
        state_file = self.root / "shared-throttle.json"
        url = "https://musicbrainz.org/ws/2/release/?query=test"
        req = json.dumps({"operation": "reserve", "url": url, "attempt": 1, "now": 1000.0})
        procs = [
            subprocess.Popen(
                [sys.executable, str(SCRIPTS / "source-throttle.py"),
                 "--state-file", str(state_file), "--input", "-"],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            )
            for _ in range(6)
        ]
        results = []
        for proc in procs:
            out, err = proc.communicate(req, timeout=30)
            self.assertEqual(proc.returncode, 0, err)
            results.append(json.loads(out))

        slots = sorted(r["not_before"] for r in results)
        self.assertAlmostEqual(slots[0], 1000.0)
        for prev, curr in zip(slots, slots[1:]):
            self.assertGreaterEqual(curr - prev, 1.099, f"Slots overlapped: {slots}")

        # Out-of-order observe under --state-file succeeds cleanly without crashing on now < updated_at.
        obs_req = json.dumps({"operation": "observe", "url": url, "attempt": 1, "now": 1000.5, "status": 200})
        obs = subprocess.run(
            [sys.executable, str(SCRIPTS / "source-throttle.py"),
             "--state-file", str(state_file), "--input", "-"],
            input=obs_req, text=True, capture_output=True, check=True,
        )
        obs_data = json.loads(obs.stdout)
        self.assertEqual(obs_data["action"], "complete")
        self.assertGreaterEqual(obs_data["not_before"], slots[-1])

    def test_cleanup_audit_and_report_audit_multi_input_merge_and_output_flag(self):
        a = self.root / "a.flac"
        b = self.root / "b.flac"
        a.write_bytes(b"audio-a")
        b.write_bytes(b"audio-b")
        sha_a = hashlib.sha256(b"audio-a").hexdigest()
        sha_b = hashlib.sha256(b"audio-b").hexdigest()

        rep_a = self.root / "rep_a.json"
        rep_b = self.root / "rep_b.json"
        rep_a.write_text(json.dumps({
            "groups": [{"id": "g1", "cover": "present"}],
            "files": [{"id": "f1", "group": "g1", "path": "a.flac", "sha256": sha_a, "kind": "audio", "match_status": "FULL"}],
            "publications": [{"file_id": "f1", "sequence": 1, "status": "published", "outputs": ["f1"], "evidence": "ev1"}],
            "cleanups": [], "cues": [],
        }), encoding="utf-8")
        rep_b.write_text(json.dumps({
            "groups": [{"id": "g2", "cover": "missing"}],
            "files": [{"id": "f2", "group": "g2", "path": "b.flac", "sha256": sha_b, "kind": "audio", "match_status": "UNCONFIRMED"}],
            "publications": [], "cleanups": [], "cues": [],
        }), encoding="utf-8")

        out_json = self.root / "merged-report.json"
        proc = subprocess.run(
            [sys.executable, str(SCRIPTS / "report-audit.py"),
             "--root", str(self.root), "--input", str(rep_a), "--input", str(rep_b),
             "--compact", "--output", str(out_json)],
            text=True, capture_output=True, check=True,
        )
        summary = json.loads(proc.stdout)
        self.assertTrue(summary["ok"])
        self.assertEqual(summary["issue_count"], 0)
        full = json.loads(out_json.read_text(encoding="utf-8"))
        self.assertEqual(full["counts"]["published"], 1)
        self.assertEqual(full["counts"]["unidentified_audio"], 1)

        # Cross-album path collision during multi-input merge is rejected!
        rep_dup = self.root / "rep_dup.json"
        rep_dup.write_text(json.dumps({
            "groups": [{"id": "g3", "cover": "present"}],
            "files": [{"id": "f3", "group": "g3", "path": "a.flac", "sha256": sha_a, "kind": "audio", "match_status": "FULL"}],
            "publications": [], "cleanups": [], "cues": [],
        }), encoding="utf-8")
        dup_proc = subprocess.run(
            [sys.executable, str(SCRIPTS / "report-audit.py"),
             "--root", str(self.root), "--input", str(rep_a), "--input", str(rep_dup)],
            text=True, capture_output=True,
        )
        self.assertEqual(dup_proc.returncode, 2)

    def test_partition_tolerates_stale_multifile_eac_wav_cue_and_blocks_real_cue_faults(self):
        stale_cue = (
            'FILE "01 - Opening.wav" WAVE\n'
            "  TRACK 01 AUDIO\n"
            "    INDEX 01 00:00:00\n"
            'FILE "02 - Ending.wav" WAVE\n'
            "  TRACK 02 AUDIO\n"
            "    INDEX 01 00:00:00\n"
        )
        # 1. Valid stale multi-file EAC .cue: both .wav files missing, exact 1:1 sibling .flac files exist.
        (self.root / "StaleEAC").mkdir()
        (self.root / "StaleEAC/01 - Opening.flac").write_bytes(b"f1")
        (self.root / "StaleEAC/02 - Ending.flac").write_bytes(b"f2")
        (self.root / "StaleEAC/album.cue").write_text(stale_cue, encoding="utf-8")

        # Direct check-cue is NOT weakened: it still reports CUE_MISSING_SOURCE.
        cue_check = guard.check_cue(self.root, "StaleEAC/album.cue")
        self.assertFalse(cue_check["ok"])
        self.assertEqual([i["code"] for i in cue_check["issues"]], ["CUE_MISSING_SOURCE", "CUE_MISSING_SOURCE"])

        # 2. Missing one sibling .flac -> still blocked!
        (self.root / "MissingOneFlac").mkdir()
        (self.root / "MissingOneFlac/01 - Opening.flac").write_bytes(b"f1")
        (self.root / "MissingOneFlac/album.cue").write_text(stale_cue, encoding="utf-8")

        # 3. Half-converted (01.wav still present alongside 01.flac, 02.wav missing) -> still blocked!
        (self.root / "HalfConverted").mkdir()
        (self.root / "HalfConverted/01 - Opening.wav").write_bytes(b"w1")
        (self.root / "HalfConverted/01 - Opening.flac").write_bytes(b"f1")
        (self.root / "HalfConverted/02 - Ending.flac").write_bytes(b"f2")
        (self.root / "HalfConverted/album.cue").write_text(stale_cue, encoding="utf-8")

        # 4. Single-file disc image missing .wav (even with sibling .flac) -> still blocked!
        (self.root / "SingleImage").mkdir()
        (self.root / "SingleImage/disc.flac").write_bytes(b"img")
        (self.root / "SingleImage/disc.cue").write_text(
            'FILE "disc.wav" WAVE\n'
            "  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n"
            "  TRACK 02 AUDIO\n    INDEX 01 01:00:00\n",
            encoding="utf-8",
        )

        # 5. Multi-file CUE with path escape -> still blocked!
        (self.root / "EscapeCue").mkdir()
        (self.root / "EscapeCue/01.flac").write_bytes(b"f1")
        (self.root / "EscapeCue/02.flac").write_bytes(b"f2")
        (self.root / "EscapeCue/bad.cue").write_text(
            'FILE "../01.wav" WAVE\n  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n'
            'FILE "02.wav" WAVE\n  TRACK 02 AUDIO\n    INDEX 01 00:00:00\n',
            encoding="utf-8",
        )

        part = guard.partition(self.root, run_id="run-stale")
        by_root = {u["unit_root"]: u for u in part["units"]}

        self.assertTrue(by_root["StaleEAC"]["parallel_safe"])
        self.assertEqual(by_root["StaleEAC"]["blockers"], [])
        self.assertEqual(by_root["StaleEAC"]["stale_sidecar_cues"], ["StaleEAC/album.cue"])

        for blocked in ("MissingOneFlac", "HalfConverted", "SingleImage", "EscapeCue"):
            self.assertFalse(by_root[blocked]["parallel_safe"], f"{blocked} should stay blocked")
            self.assertEqual(by_root[blocked]["stale_sidecar_cues"], [])
            self.assertTrue(by_root[blocked]["blockers"])


if __name__ == "__main__":
    unittest.main()
