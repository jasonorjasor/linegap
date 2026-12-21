"""Grade locked picks against NBA box scores.

Reads a JSON list of {id, day, playerId, stat, line, side, tip} on standard input and prints {success, grades}.
One NBA.com request per game date covers every player. Picks whose games are not finished yet are left out.
"""

import json
import sys
from datetime import UTC, datetime, timedelta

from nba_api.stats.endpoints import leaguegamelog

from prop_utils import compute_game_total
from season_policy import resolve_season
from stat_markets import get_stat_config

FINAL_AFTER = timedelta(hours=4)   # A game is treated as finished this long after tip
NO_SHOW_AFTER = timedelta(hours=12)  # Missing from the box score by then: the player did not play
SEASON_TYPES = ("Regular Season", "Playoffs", "PlayIn")


def box_scores(day):
    """Every player's line for one game date, keyed by NBA player ID."""
    rows = {}
    stamp = datetime.fromisoformat(day).strftime("%m/%d/%Y")
    for season_type in SEASON_TYPES:
        log = leaguegamelog.LeagueGameLog(
            player_or_team_abbreviation="P", season=resolve_season(datetime.fromisoformat(f"{day}T12:00:00-05:00")),
            season_type_all_star=season_type, date_from_nullable=stamp, date_to_nullable=stamp, timeout=60,
        )
        for row in log.get_data_frames()[0].to_dict("records"):
            rows[str(row["PLAYER_ID"])] = row
    return rows


def grade(pick, rows, now):
    tip = datetime.fromisoformat(pick["tip"].replace("Z", "+00:00"))
    if now - tip < FINAL_AFTER:
        return None
    row = rows.get(str(pick["playerId"]))
    if row is None:
        return {"id": pick["id"], "result": "void", "actual": None} if now - tip >= NO_SHOW_AFTER else None
    config = get_stat_config(pick["stat"])
    if config is None:
        raise ValueError(f"Unknown stat {pick['stat']}")
    actual = round(float(compute_game_total(row, config)), 1)
    if actual == pick["line"]:
        result = "push"
    else:
        result = "win" if (actual > pick["line"]) == (pick["side"] == "More") else "loss"
    return {"id": pick["id"], "result": result, "actual": actual}


def main(now=None, fetch=box_scores):
    now = now or datetime.now(UTC)
    picks = json.load(sys.stdin)
    grades, cache = [], {}
    for pick in picks:
        tip = datetime.fromisoformat(pick["tip"].replace("Z", "+00:00"))
        if now - tip < FINAL_AFTER:
            continue
        if pick["day"] not in cache:
            cache[pick["day"]] = fetch(pick["day"])
        if (graded := grade(pick, cache[pick["day"]], now)) is not None:
            grades.append(graded | {"gradedAt": now.isoformat()})
    return grades


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        print(json.dumps({"success": True, "grades": main()}))
    except Exception as error:  # The caller decides when to try again
        print(json.dumps({"success": False, "error": f"{type(error).__name__}: {error}"[:500]}))
