"""Pregame-only prediction inputs with explicit, provisional prior-season backfill."""
import hashlib
import json
import os
import tempfile
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pandas as pd
from prop_utils import get_game_log, _prepare_game_log_frame
from season_policy import POLICY, LEAGUE_ZONE, aware_time, previous_season, resolve_season, season_for_date


def atomic_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix=path.name, suffix=".tmp")
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            json.dump(value, handle, allow_nan=False)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def frame_records(frame):
    return json.loads(frame.to_json(orient="records", date_format="iso"))


def prediction_sample(player_id, player_name, event_time, as_of, *, cache_dir=None, offline=None, now=None):
    as_of, event = aware_time(as_of), aware_time(event_time)
    now = aware_time(now) if now is not None else datetime.now(UTC)
    if event <= as_of:
        raise ValueError("Prediction inputs require a future target event")
    if (event - as_of).total_seconds() > POLICY["maxEventLeadHours"] * 3600:
        raise ValueError("Target event exceeds the supported pregame horizon")
    season = resolve_season(event)
    cutoff = min(as_of.astimezone(LEAGUE_ZONE).date(), event.astimezone(LEAGUE_ZONE).date()) - timedelta(days=1)
    sources = []

    def read(season_value):
        key = f"{player_id}_{season_value}_{cutoff.isoformat()}_regular_v1"
        cache_file = Path(cache_dir) / f"{key}.json" if cache_dir else None
        payload = None
        cache_hit = False
        if offline is not None:
            entry = (offline.get("players") or {}).get(f"{player_name}|{season_value}")
            if entry is None or int(entry.get("playerId", -1)) != int(player_id):
                raise ValueError(f"Missing offline player/season: {player_name}|{season_value}")
            raw = pd.DataFrame(entry.get("games", []))
            if not raw.empty and "SEASON_TYPE" in raw.columns:
                raw = raw[raw["SEASON_TYPE"].fillna("Regular Season") == "Regular Season"]
            frame = _prepare_game_log_frame(raw, "Regular Season") if not raw.empty else raw
            payload = {"fetchedAt": offline.get("fetchedAt"), "rows": frame_records(frame), "source": "supplied_offline_game_logs"}
        else:
            if cache_file and cache_file.is_file():
                try:
                    candidate = json.loads(cache_file.read_text(encoding="utf-8"))
                    age = (now - aware_time(candidate.get("fetchedAt"))).total_seconds()
                    if candidate.get("key") == key and 0 <= age <= POLICY["analyticsCacheTtlSeconds"]:
                        payload, cache_hit = candidate, True
                except (ValueError, OSError, TypeError):
                    pass
            if payload is None:
                frame = get_game_log(player_id, season=season_value, season_types=("Regular Season",),
                                     date_to=cutoff.strftime("%m/%d/%Y"), allow_empty=True)
                payload = {"key": key, "fetchedAt": datetime.now(UTC).isoformat(),
                           "rows": frame_records(frame), "source": "nba_player_game_log"}
                if cache_file:
                    atomic_json(cache_file, payload)
        frame = pd.DataFrame(payload["rows"])
        if not frame.empty:
            frame["GAME_DATE_DT"] = pd.to_datetime(frame["GAME_DATE_DT"])
            if "PLAYER_ID" in frame and not (frame["PLAYER_ID"].astype(int) == int(player_id)).all():
                raise ValueError("Game log contains a different NBA player")
            if not frame["GAME_DATE_DT"].map(lambda day: season_for_date(day) == season_value).all():
                raise ValueError("Game log contains rows from a different season")
            frame = frame[frame["GAME_DATE_DT"].dt.date <= cutoff].copy()
            # The supplied-file contract is regular season; explicit preseason tags are excluded.
            frame = frame[frame["SEASON_TYPE"] == "Regular Season"]
            if "GAME_ID" in frame.columns:
                frame = frame.drop_duplicates("GAME_ID")
            frame = frame.sort_values("GAME_DATE_DT", ascending=False)
            frame["INPUT_SEASON"] = season_value
        raw_hash = hashlib.sha256(json.dumps(payload["rows"], sort_keys=True).encode()).hexdigest()
        sources.append({"season": season_value, "seasonType": "Regular Season", "fetchedAt": payload["fetchedAt"],
                        "source": payload["source"], "sha256": raw_hash, "cacheHit": cache_hit, "dateTo": cutoff.isoformat()})
        return frame

    current = read(season).head(30)
    current_count = len(current)
    prior = pd.DataFrame()
    if current_count < POLICY["minimumCurrentGames"]:
        prior = read(previous_season(season)).head(POLICY["priorBackfillMaxGames"])
    parts = [part for part in (current, prior) if not part.empty]
    if not parts:
        raise ValueError("No eligible regular-season history before the prediction cutoff")
    frame = pd.concat(parts, ignore_index=True).head(30)
    reasons = []
    if current_count < POLICY["minimumCurrentGames"]:
        reasons.append("insufficient_current_season_games")
    if not prior.empty:
        reasons.append("prior_season_backfill")
        if (as_of.astimezone(LEAGUE_ZONE).date() - prior.iloc[0]["GAME_DATE_DT"].date()).days > POLICY["priorLogMaxAgeDays"]:
            reasons.append("prior_history_too_old")
    if not current.empty and (as_of.astimezone(LEAGUE_ZONE).date() - current.iloc[0]["GAME_DATE_DT"].date()).days > POLICY["currentLogMaxAgeDays"]:
        reasons.append("current_history_stale")
    return frame, {"season": season, "seasonType": "Regular Season", "currentGames": current_count,
                   "priorGames": len(prior), "provisional": bool(reasons), "reasons": reasons,
                   "asOf": as_of.isoformat(), "gameDateCutoff": cutoff.isoformat(), "sources": sources}
