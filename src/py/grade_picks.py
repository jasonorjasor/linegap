"""Grade locked picks against NBA box scores.

Reads a JSON list of {id, day, playerId, stat, line, side, tip} on standard input and prints {success, grades}.
One NBA.com request per game date covers every player, plus one box score per game for starters and overtime.
Picks whose games are not finished yet are left out.

Results are win, loss, push (exactly the line) or void (did not play). A void is never a loss.
Totals come from the official box score, overtime included. PrizePicks says the official box score decides results.
"""

import json
import sys
from datetime import UTC, datetime, timedelta

from nba_api.stats.endpoints import boxscoretraditionalv3, leaguegamelog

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


def game_facts(game_id):
    """Who started and whether the game went to overtime. Starters are the players listed with a position."""
    box = boxscoretraditionalv3.BoxScoreTraditionalV3(game_id=game_id, timeout=60).get_data_frames()
    players, teams = box[0], box[1] if len(box) > 1 else None
    starters = {str(r["personId"]) for r in players.to_dict("records") if str(r.get("position") or "").strip()}
    minutes = [minutes_of(r.get("minutes")) for r in teams.to_dict("records")] if teams is not None and len(teams) else []
    return {"starters": starters, "overtime": any(m > 241 for m in minutes) if minutes else None}


def minutes_of(text):
    """'33:18' or 33.3 as minutes."""
    if text is None or text == "":
        return 0.0
    if isinstance(text, (int, float)):
        return float(text)
    whole, _, seconds = str(text).partition(":")
    return float(whole or 0) + (float(seconds) / 60 if seconds else 0)


def grade(pick, rows, now, facts=None):
    tip = datetime.fromisoformat(pick["tip"].replace("Z", "+00:00"))
    if now - tip < FINAL_AFTER:
        return None
    row = rows.get(str(pick["playerId"]))
    if row is None:
        if now - tip < NO_SHOW_AFTER:
            return None
        return {"id": pick["id"], "result": "void", "actual": None, "minutes": 0, "started": False, "overtime": None}
    config = get_stat_config(pick["stat"])
    if config is None:
        raise ValueError(f"Unknown stat {pick['stat']}")
    actual = round(float(compute_game_total(row, config)), 1)
    if actual == pick["line"]:
        result = "push"
    else:
        result = "win" if (actual > pick["line"]) == (pick["side"] == "More") else "loss"
    facts = facts(str(row.get("GAME_ID"))) if callable(facts) else None
    return {
        "id": pick["id"], "result": result, "actual": actual, "minutes": round(minutes_of(row.get("MIN")), 1),
        "started": None if facts is None else str(pick["playerId"]) in facts["starters"],
        "overtime": None if facts is None else facts["overtime"],
    }


def main(now=None, fetch=box_scores, fetch_game=game_facts):
    now = now or datetime.now(UTC)
    picks = json.load(sys.stdin)
    grades, cache, games = [], {}, {}

    def facts(game_id):
        if game_id not in games:
            try:
                games[game_id] = fetch_game(game_id)
            except Exception:  # Starters and overtime stay unknown; the result itself does not depend on them
                games[game_id] = None
        return games[game_id]

    for pick in picks:
        tip = datetime.fromisoformat(pick["tip"].replace("Z", "+00:00"))
        if now - tip < FINAL_AFTER:
            continue
        if pick["day"] not in cache:
            cache[pick["day"]] = fetch(pick["day"])
        if (graded := grade(pick, cache[pick["day"]], now, facts)) is not None:
            grades.append(graded | {"gradedAt": now.isoformat()})
    return grades


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        print(json.dumps({"success": True, "grades": main()}))
    except Exception as error:  # The caller decides when to try again
        print(json.dumps({"success": False, "error": f"{type(error).__name__}: {error}"[:500]}))
