"""
Move older settled alerts and grades out of the active files into monthly archives.

Unresolved and recent records stay active. The order of writes makes an interruption safe:
archives are written first and skip records they already hold, and only then are the active
files swapped. Stopping at any point leaves every record somewhere, and running again finishes
the job without duplicates.
"""

import argparse
import json
import os
import sys
import tempfile
from collections import Counter, defaultdict
from datetime import UTC, datetime, timedelta
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parents[2]
ACTIVE_DIR = BASE_DIR / "data" / "active"


def read_lines(path):
    """Non-empty lines exactly as saved, so archiving never reformats a record."""
    path = Path(path)
    if not path.exists():
        return []
    return [line for line in path.read_text(encoding="utf-8-sig").split("\n") if line.strip()]


def write_atomic(path, lines):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix=path.name, suffix=".tmp")
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
            handle.writelines(f"{line.rstrip()}\n" for line in lines)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def signature(path):
    path = Path(path)
    if not path.exists():
        return None
    stat = path.stat()
    return stat.st_size, stat.st_mtime_ns


def parse_datetime(raw):
    try:
        value = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
    except ValueError:
        return None
    return value if value.tzinfo else value.replace(tzinfo=UTC)


def build_alert_id(alert):
    return alert.get("alertId") or "|".join(
        str(alert.get(key, "")) for key in ("propId", "postedAt", "line", "recommendedSide")
    )


def split(lines, time_field, alert_id, latest, cutoff):
    """Separate lines to keep from lines to archive, grouped by month."""
    keep, months = [], defaultdict(list)
    for line in lines:
        record = json.loads(line)
        when = parse_datetime(record.get(time_field))
        result = latest.get(alert_id(record))
        if when is None or when >= cutoff or result in (None, "unresolved"):
            keep.append(line)
        else:
            months[f"{when.year:04d}-{when.month:02d}"].append(line)
    return keep, months


def merge(path, incoming):
    """Add only the records the archive does not already hold. Returns how many were added."""
    existing = read_lines(path)
    held, new = Counter(line.rstrip() for line in existing), []
    for line in incoming:
        if held[line.rstrip()]:
            held[line.rstrip()] -= 1
        else:
            new.append(line)
    if new:
        write_atomic(path, existing + new)
    return len(new)


def archive_records(posted_path, graded_path, archive_root, retention_days=14, *, now=None, dry_run=False):
    posted_path, graded_path, archive_root = Path(posted_path), Path(graded_path), Path(archive_root)
    if retention_days < 0:
        raise ValueError("Retention days cannot be negative")
    before = signature(posted_path), signature(graded_path)
    posted, graded = read_lines(posted_path), read_lines(graded_path)
    latest = {}
    for line in graded:
        record = json.loads(line)
        latest[record["alertId"]] = record.get("result")
    cutoff = (now or datetime.now(UTC)) - timedelta(days=retention_days)
    posted_keep, posted_months = split(posted, "postedAt", build_alert_id, latest, cutoff)
    graded_keep, graded_months = split(graded, "gradedAt", lambda record: record["alertId"], latest, cutoff)

    files = {}
    for kind, months in (("posted", posted_months), ("graded", graded_months)):
        for month, lines in sorted(months.items()):
            path = archive_root / kind / f"{month}.jsonl"
            files[str(path)] = len(lines) if dry_run else merge(path, lines)
    if not dry_run:
        # The bot may append while archives are written. Leave its files alone if so; a rerun is safe.
        if (signature(posted_path), signature(graded_path)) != before:
            raise RuntimeError("Active files changed while archiving. Nothing was removed; stop the bot and run again.")
        if posted_months:
            write_atomic(posted_path, posted_keep)
        if graded_months:
            write_atomic(graded_path, graded_keep)
    return {
        "success": True,
        "dryRun": dry_run,
        "retentionDays": retention_days,
        "archiveRoot": str(archive_root),
        "archivedPosted": sum(map(len, posted_months.values())),
        "archivedGraded": sum(map(len, graded_months.values())),
        "retainedPosted": len(posted_keep),
        "retainedGraded": len(graded_keep),
        "recordsAdded": files,
    }


def main():
    parser = argparse.ArgumentParser(description="Archive old settled records. Stop the bot first.")
    parser.add_argument("--posted", default=ACTIVE_DIR / "postedProps.jsonl")
    parser.add_argument("--grades", default=ACTIVE_DIR / "gradedProps.jsonl")
    parser.add_argument("--archive-root", default=BASE_DIR / os.getenv("ARCHIVE_ROOT", "archive"))
    parser.add_argument("--days", type=int, default=int(os.getenv("ARCHIVE_RETENTION_DAYS", "14")))
    parser.add_argument("--dry-run", action="store_true", help="Report what would move without writing")
    args = parser.parse_args()
    try:
        print(json.dumps(archive_records(args.posted, args.grades, args.archive_root, args.days, dry_run=args.dry_run)))
    except Exception as exc:
        print(json.dumps({"success": False, "error": str(exc)}))
        sys.exit(1)


if __name__ == "__main__":
    main()
