"""Shared by the /prop command's Python files: saved responses and chart colors."""

import json
import sys
from datetime import UTC, datetime
from pathlib import Path

from prediction_inputs import atomic_json

CACHE_DIR = Path(__file__).resolve().parents[2] / "data" / "active" / "command_cache"
SURFACE, INK, MUTED, GRID = "#191919", "#efefef", "#9c9c9c", "#474747"
OVER, UNDER, TIE = "#338ced", "#e76624", "#9c9c9c"


def saved(name, max_age, *, cache_dir=CACHE_DIR, now=None):
    """A saved (value, time), or None when it is missing, damaged or older than max_age seconds."""
    now = now or datetime.now(UTC)
    try:
        entry = json.loads((Path(cache_dir) / f"{name}.json").read_text(encoding="utf-8"))
        if 0 <= (now - datetime.fromisoformat(entry["fetchedAt"])).total_seconds() <= max_age:
            return entry["value"], entry["fetchedAt"]
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return None


def cached(name, ttl, fetch, *, cache_dir=CACHE_DIR, now=None):
    """Reuse a saved response while it is fresh. A damaged cache file is fetched again."""
    now = now or datetime.now(UTC)
    found = saved(name, ttl, cache_dir=cache_dir, now=now)
    if found:
        return found
    value, stamp = fetch(), now.isoformat()
    atomic_json(Path(cache_dir) / f"{name}.json", {"fetchedAt": stamp, "value": value})
    return value, stamp


def pyplot():
    """Matplotlib set up to draw files without a screen."""
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    plt.rcParams["font.family"] = ["Segoe UI", "DejaVu Sans"] if sys.platform == "win32" else ["DejaVu Sans"]
    return plt
