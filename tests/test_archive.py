import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from datetime import UTC, datetime
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src" / "py"))
import archive_props  # noqa: E402

NOW = datetime(2026, 5, 20, tzinfo=UTC)


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        self.posted, self.graded, self.archive = self.root / "posted.jsonl", self.root / "graded.jsonl", self.root / "archive"
        posted = [
            {"alertId": "old", "postedAt": "2026-04-01T00:00:00Z", "playerName": "Nikola Jokić"},
            {"alertId": "open", "postedAt": "2026-04-02T00:00:00Z"},
            {"alertId": "ungraded", "postedAt": "2026-04-03T00:00:00Z"},
            {"alertId": "new", "postedAt": "2026-05-19T00:00:00Z"},
        ]
        graded = [
            {"alertId": "old", "gradedAt": "2026-04-02T00:00:00Z", "result": "win"},
            {"alertId": "open", "gradedAt": "2026-04-03T00:00:00Z", "result": "unresolved"},
            {"alertId": "new", "gradedAt": "2026-05-20T00:00:00Z", "result": "loss"},
        ]
        for path, rows in ((self.posted, posted), (self.graded, graded)):
            path.write_text("".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows), encoding="utf-8")

    def run_archive(self, **kwargs):
        return archive_props.archive_records(self.posted, self.graded, self.archive, 14, now=NOW, **kwargs)

    def everything(self):
        files = [self.posted, self.graded, *self.archive.rglob("*.jsonl")]
        return sorted(line for path in files for line in archive_props.read_lines(path))

    def ids(self, path):
        return [json.loads(line)["alertId"] for line in archive_props.read_lines(path)]

    def test_moves_only_old_settled_records_and_keeps_text_unchanged(self):
        before = self.everything()
        result = self.run_archive()
        self.assertEqual((result["archivedPosted"], result["archivedGraded"]), (1, 1))
        self.assertEqual(self.ids(self.posted), ["open", "ungraded", "new"])
        self.assertEqual(self.ids(self.archive / "posted" / "2026-04.jsonl"), ["old"])
        self.assertEqual(self.everything(), before)

    def test_dry_run_writes_nothing(self):
        before = self.posted.read_bytes(), self.graded.read_bytes()
        self.assertEqual(self.run_archive(dry_run=True)["archivedPosted"], 1)
        self.assertEqual((self.posted.read_bytes(), self.graded.read_bytes()), before)
        self.assertFalse(self.archive.exists())

    def test_crash_at_any_write_loses_nothing_and_rerun_adds_no_duplicates(self):
        before, real = self.everything(), archive_props.write_atomic
        originals = self.posted.read_bytes(), self.graded.read_bytes()
        for crash_at in range(1, 5):
            self.posted.write_bytes(originals[0])
            self.graded.write_bytes(originals[1])
            shutil.rmtree(self.archive, ignore_errors=True)
            calls = []

            def flaky(path, lines):
                calls.append(path)
                if len(calls) == crash_at:
                    raise OSError("disk full")
                real(path, lines)

            with mock.patch.object(archive_props, "write_atomic", flaky), self.assertRaises(OSError):
                self.run_archive()
            self.assertEqual(set(self.everything()), set(before), crash_at)
            self.run_archive()
            self.assertEqual(self.everything(), before, crash_at)

    def test_record_added_while_archiving_is_kept(self):
        real = archive_props.merge

        def bot_appends(path, lines):
            with self.posted.open("a", encoding="utf-8") as handle:
                handle.write('{"alertId":"late","postedAt":"2026-05-20T00:00:00Z"}\n')
            return real(path, lines)

        with mock.patch.object(archive_props, "merge", bot_appends), self.assertRaisesRegex(RuntimeError, "Nothing was removed"):
            self.run_archive()
        self.assertIn("late", self.ids(self.posted))
        self.run_archive()
        self.assertIn("late", self.ids(self.posted))

    def test_npm_entrypoint_reaches_the_python_script(self):
        done = subprocess.run(["node", "src/js/archive_props.js", "--dry-run", "--posted", str(self.posted), "--grades", str(self.graded),
                               "--archive-root", str(self.archive)], cwd=ROOT, capture_output=True, encoding="utf-8", timeout=60,
                              env={**os.environ, "PYTHON_BIN": sys.executable})
        self.assertEqual(done.returncode, 0, done.stderr)
        # The command uses today's date, so every settled record here counts as old.
        self.assertIn("Dry run, nothing written: Archived posted=2 graded=2", done.stdout)


if __name__ == "__main__":
    unittest.main()
