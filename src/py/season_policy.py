"""Shared, versioned readiness policy. No NBA requests or environment mutation."""
import hashlib
import json
import os
import re
from datetime import UTC, datetime, date
from pathlib import Path
from zoneinfo import ZoneInfo

POLICY_PATH = Path(__file__).resolve().parents[2] / "config" / "analytics_policy.json"
POLICY = json.loads(POLICY_PATH.read_text(encoding="utf-8"))
POLICY_HASH = hashlib.sha256(POLICY_PATH.read_bytes()).hexdigest()
LEAGUE_ZONE = ZoneInfo("America/New_York")


def aware_time(value):
    result = value if isinstance(value, datetime) else datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    if result.tzinfo is None:
        raise ValueError("Timestamp must include a timezone")
    return result.astimezone(UTC)


def season_for_date(value):
    year = value.year if value.month >= POLICY["seasonRolloverMonth"] else value.year - 1
    return f"{year}-{(year + 1) % 100:02d}"


def validate_season(value):
    if not re.fullmatch(r"20\d{2}-\d{2}", str(value)) or int(value[-2:]) != (int(value[:4]) + 1) % 100:
        raise ValueError("NBA_SEASON must be auto or a consecutive season such as 2026-27")
    return value


def resolve_season(event_time=None):
    dt = aware_time(event_time) if event_time is not None else datetime.now(UTC)
    inferred = season_for_date(dt.astimezone(LEAGUE_ZONE))
    configured = os.getenv("NBA_SEASON", "auto").strip()
    if configured.lower() in ("", "auto"):
        return inferred
    validate_season(configured)
    if event_time is not None and configured != inferred:
        raise ValueError("Configured NBA_SEASON conflicts with the target event season")
    return configured


def previous_season(season):
    validate_season(season)
    first = int(season[:4]) - 1
    return f"{first}-{(first + 1) % 100:02d}"


def context_problem(cache, season, as_of, ttl_hours=None):
    if not cache or not isinstance(cache, dict):
        return "context_missing"
    if cache.get("season") != season:
        return "context_wrong_season"
    if cache.get("policyVersion") != POLICY["version"]:
        return "context_old_version"
    try:
        age = (aware_time(as_of) - aware_time(cache.get("generatedAt"))).total_seconds()
    except (ValueError, TypeError):
        return "context_invalid_time"
    ttl = float(ttl_hours if ttl_hours is not None else os.getenv("CONTEXT_CACHE_TTL_HOURS", POLICY["contextTtlHours"]))
    if not 0 < ttl <= 168:
        raise ValueError("CONTEXT_CACHE_TTL_HOURS must be between 0 and 168")
    if age < 0:
        return "context_from_future"
    if age > ttl * 3600:
        return "context_stale"
    cutoff = aware_time(as_of).astimezone(LEAGUE_ZONE).date()
    try:
        if any(date.fromisoformat(team["latestGameDate"]) >= cutoff for team in (cache.get("teams") or {}).values() if team.get("latestGameDate")):
            return "context_after_cutoff"
    except (ValueError, TypeError):
        return "context_invalid_game_date"
    return None
