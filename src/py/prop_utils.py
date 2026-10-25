"""
Shared stat and player helpers for analytics and grading.
"""

import time
import math

import pandas as pd
from nba_api.stats.static import players
from nba_api.stats.endpoints import playergamelog
from season_policy import resolve_season

CURRENT_SEASON = resolve_season()  # Compatibility export; requests resolve at call time.
# Version 1 omitted turnovers; version 2 follows the PrizePicks NBA scoring chart.
FANTASY_SCORING_VERSION = 2
DEFAULT_GAME_LOG_SEASON_TYPES = (
    "Regular Season",
    "PlayIn",
    "Playoffs",
)

STAT_MAP = {
    "Points": {"type": "simple", "keys": ["PTS"]},
    "Rebounds": {"type": "simple", "keys": ["REB"]},
    "Offensive Rebounds": {"type": "simple", "keys": ["OREB"]},
    "Defensive Rebounds": {"type": "simple", "keys": ["DREB"]},
    "Assists": {"type": "simple", "keys": ["AST"]},
    "Steals": {"type": "simple", "keys": ["STL"]},
    "Blocks": {"type": "simple", "keys": ["BLK"]},
    "Blocked Attempts": {"type": "simple", "keys": ["BLKA"]},
    "Turnovers": {"type": "simple", "keys": ["TOV"]},
    "Personal Fouls": {"type": "simple", "keys": ["PF"]},
    "Fouls": {"type": "simple", "keys": ["PF"]},
    "Fouls Drawn": {"type": "simple", "keys": ["PFD"]},
    "Minutes": {"type": "simple", "keys": ["MIN_FLOAT"]},
    "3-PT Made": {"type": "simple", "keys": ["FG3M"]},
    "3-Pointers Made": {"type": "simple", "keys": ["FG3M"]},
    "3 Pointers Made": {"type": "simple", "keys": ["FG3M"]},
    "3-PT Attempted": {"type": "simple", "keys": ["FG3A"]},
    "3-Pointers Attempted": {"type": "simple", "keys": ["FG3A"]},
    "3 Pointers Attempted": {"type": "simple", "keys": ["FG3A"]},
    "FT Made": {"type": "simple", "keys": ["FTM"]},
    "Free Throws Made": {"type": "simple", "keys": ["FTM"]},
    "Free Throws": {"type": "simple", "keys": ["FTM"]},
    "FT Attempted": {"type": "simple", "keys": ["FTA"]},
    "Free Throws Attempted": {"type": "simple", "keys": ["FTA"]},
    "Field Goals Made": {"type": "simple", "keys": ["FGM"]},
    "FG Made": {"type": "simple", "keys": ["FGM"]},
    "Field Goals Attempted": {"type": "simple", "keys": ["FGA"]},
    "FG Attempted": {"type": "simple", "keys": ["FGA"]},
    "Two Pointers Made": {"type": "derived", "formula": "2PM"},
    "2-Pointers Made": {"type": "derived", "formula": "2PM"},
    "2 Pointers Made": {"type": "derived", "formula": "2PM"},
    "Two Pointers Attempted": {"type": "derived", "formula": "2PA"},
    "2-Pointers Attempted": {"type": "derived", "formula": "2PA"},
    "2 Pointers Attempted": {"type": "derived", "formula": "2PA"},
    "Fantasy Score": {"type": "fantasy", "keys": ["PTS", "REB", "AST", "STL", "BLK", "TOV"]},
    "Fantasy Points": {"type": "fantasy", "keys": ["PTS", "REB", "AST", "STL", "BLK", "TOV"]},
    "Pts+Rebs": {"type": "simple", "keys": ["PTS", "REB"]},
    "Pts+Asts": {"type": "simple", "keys": ["PTS", "AST"]},
    "Rebs+Asts": {"type": "simple", "keys": ["REB", "AST"]},
    "Pts+Rebs+Asts": {"type": "simple", "keys": ["PTS", "REB", "AST"]},
    "Blks+Stls": {"type": "simple", "keys": ["BLK", "STL"]},
    "Pts+Rebs+Asts+Stls": {"type": "simple", "keys": ["PTS", "REB", "AST", "STL"]},
    "Pts+Rebs+Asts+Blks": {"type": "simple", "keys": ["PTS", "REB", "AST", "BLK"]},
    "Pts+Rebs+Blks+Stls": {"type": "simple", "keys": ["PTS", "REB", "BLK", "STL"]},
    "Pts+Asts+Blks+Stls": {"type": "simple", "keys": ["PTS", "AST", "BLK", "STL"]},
    "Rebs+Asts+Blks+Stls": {"type": "simple", "keys": ["REB", "AST", "BLK", "STL"]},
}

FANTASY_WEIGHTS = {
    "PTS": 1.0,
    "REB": 1.2,
    "AST": 1.5,
    "STL": 3.0,
    "BLK": 3.0,
    "TOV": -1.0,
}


def parse_minutes(min_str):
    try:
        value = str(min_str).strip()
        if not value or value in ("None", "nan"):
            return 0.0
        if ":" in value:
            mins, secs = value.split(":")
            return int(mins) + int(secs) / 60.0
        return float(value)
    except Exception:
        return 0.0


def find_player(name):
    results = players.find_players_by_full_name(name)
    if not results:
        raise ValueError(f"Player not found: {name}")
    active = [player for player in results if player["is_active"]]
    player = active[0] if active else results[0]
    return player["id"], player["full_name"]


def _prepare_game_log_frame(df, season_type):
    df = df.copy()
    for old, new in (("Player_ID", "PLAYER_ID"), ("Game_ID", "GAME_ID")):
        if old in df.columns and new not in df.columns:
            df = df.rename(columns={old: new})
    def log_minutes(value):
        if isinstance(value, bool) or pd.isna(value):
            raise ValueError("Missing or invalid game-log minutes")
        text = str(value).strip()
        try:
            if ":" in text:
                whole, seconds = text.split(":")
                if not whole.isdigit() or not seconds.isdigit() or not 0 <= int(seconds) < 60:
                    raise ValueError("Invalid clock minutes")
            elif not math.isfinite(float(text)):
                raise ValueError("Nonfinite minutes")
            parsed = parse_minutes(value)
            if parsed < 0:
                raise ValueError("Negative minutes")
            return parsed
        except (ValueError, TypeError):
            raise ValueError("Missing or invalid game-log minutes") from None
    df["MIN_FLOAT"] = df["MIN"].apply(log_minutes)
    df["2PM"] = df["FGM"] - df["FG3M"]
    df["2PA"] = df["FGA"] - df["FG3A"]
    df["GAME_DATE_DT"] = pd.to_datetime(df["GAME_DATE"], format="mixed", errors="raise")
    df["SEASON_TYPE"] = season_type
    return df


def _dedupe_game_log(df):
    if "Game_ID" in df.columns:
        subset = ["Game_ID"]
    elif "GAME_ID" in df.columns:
        subset = ["GAME_ID"]
    else:
        subset = [col for col in ("GAME_DATE", "MATCHUP") if col in df.columns]

    if subset:
        df = df.drop_duplicates(subset=subset, keep="first")
    else:
        df = df.drop_duplicates(keep="first")

    return df


def get_game_log(
    player_id,
    season=None,
    retries=3,
    limit=None,
    season_types=None,
    date_to=None,
    allow_empty=False,
):
    season = season or resolve_season()
    season_types = tuple(season_types or DEFAULT_GAME_LOG_SEASON_TYPES)

    for attempt in range(retries):
        try:
            frames = []
            for season_type in season_types:
                time.sleep(1)
                date_args = {"date_to_nullable": date_to} if date_to else {}
                log = playergamelog.PlayerGameLog(
                    player_id=player_id,
                    season=season,
                    season_type_all_star=season_type,
                    timeout=30,
                    **date_args,
                )
                df = log.get_data_frames()[0]
                if df.empty:
                    continue
                frames.append(_prepare_game_log_frame(df, season_type))

            if frames:
                df = pd.concat(frames, ignore_index=True)
                df = df.sort_values("GAME_DATE_DT", ascending=False)
                df = _dedupe_game_log(df).reset_index(drop=True)
                if limit is not None:
                    return df.head(limit).reset_index(drop=True)
                return df
            if allow_empty:
                return pd.DataFrame()
        except Exception as exc:
            if attempt < retries - 1:
                time.sleep(2 ** attempt)
            else:
                raise ValueError(f"Failed to fetch game log: {exc}")
    raise ValueError("No game data found")


def compute_game_total(row, stat_config):
    stat_type = stat_config["type"]
    if stat_type == "simple":
        return sum(float(row[key]) for key in stat_config["keys"])
    if stat_type == "derived":
        formula = stat_config["formula"]
        if formula == "2PM":
            return float(row["FGM"]) - float(row["FG3M"])
        if formula == "2PA":
            return float(row["FGA"]) - float(row["FG3A"])
    if stat_type == "fantasy":
        return sum(
            float(row[key]) * FANTASY_WEIGHTS.get(key, 1.0)
            for key in stat_config["keys"]
        )
    return 0.0
