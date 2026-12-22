"""Grade locked picks against NBA box scores.

Reads a JSON list of {id, day, playerId, stat, line, side, tip, team} on standard input and prints {success, grades}.
One NBA.com request per game date covers every player, plus one box score per game for starters and overtime,
and one second-half box score per game when a losing More pick has to be checked for an early exit.
Picks whose games are not finished yet, or that cannot be checked yet, are left out and tried again later.

Results are win, loss, push (exactly the line) or void. A void is never a loss. Its reason is one of:
- did_not_play: the player was never on the court.
- left_first_half: a losing More pick on a player who played in the first half and not after it. PrizePicks' NBA
  reboot rule covers More picks only; a More that already won and every Less pick keep their normal result.
  NBA.com does not say why a player left, so this is our reading of the rule, not PrizePicks' own ruling.
- game_not_played: the game was postponed or canceled.
Totals come from the official box score, overtime included. PrizePicks says the official box score decides results.
"""

import json
import sys
from datetime import UTC, datetime, timedelta

from nba_api.stats.endpoints import boxscoretraditionalv3, leaguegamelog

from prop_utils import compute_game_total
from season_policy import resolve_season
from stat_markets import get_stat_config

VERSION = 2  # 2: early exits and postponed games are voids (December 21, 2026)
FINAL_AFTER = timedelta(hours=4)   # A game is treated as finished this long after tip
TEAM_FINAL_AFTER = timedelta(hours=4, minutes=30)  # Leaves NBA.com time to list everyone after the final score
NO_SHOW_AFTER = timedelta(hours=12)  # Missing from the box score by then: the player did not play
POSTPONED_AFTER = timedelta(hours=24)  # The team has no box score by then: the game was not played that day
HALF_MINUTES = 239  # Both teams' minutes in a full second half add up to 240. Less means the data is incomplete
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
    return {
        "starters": starters, "overtime": any(m > 241 for m in minutes) if minutes else None,
        "minutes": {str(r["personId"]): minutes_of(r.get("minutes")) for r in players.to_dict("records")},
    }


def after_halftime(game_id):
    """Every player's minutes in the second half and overtime, or None when the data is incomplete."""
    box = boxscoretraditionalv3.BoxScoreTraditionalV3(
        game_id=game_id, start_period=3, end_period=14, range_type=1, timeout=60,
    ).get_data_frames()[0]
    played = {str(r["personId"]): minutes_of(r.get("minutes")) for r in box.to_dict("records")}
    return played if sum(played.values()) >= HALF_MINUTES else None


def minutes_of(text):
    """'33:18' or 33.3 as minutes."""
    if text is None or text == "":
        return 0.0
    if isinstance(text, (int, float)):
        return float(text)
    whole, _, seconds = str(text).partition(":")
    return float(whole or 0) + (float(seconds) / 60 if seconds else 0)


def void(pick, reason, **known):
    empty = {"actual": None, "minutes": 0, "started": False, "overtime": None}
    return {"id": pick["id"], "result": "void", "reason": reason} | empty | known


def grade(pick, rows, now, facts=None, second_half=None):
    tip = datetime.fromisoformat(pick["tip"].replace("Z", "+00:00"))
    if now - tip < FINAL_AFTER:
        return None
    row = rows.get(str(pick["playerId"]))
    if row is None:
        team = pick.get("team")
        if team and now - tip >= TEAM_FINAL_AFTER and any(r.get("TEAM_ABBREVIATION") == team and r.get("WL") for r in rows.values()):
            return void(pick, "did_not_play")  # The team's game is final and the player is not in it
        if now - tip < NO_SHOW_AFTER:
            return None
        if any(r.get("TEAM_ABBREVIATION") == team for r in rows.values()) if team else rows:
            return void(pick, "did_not_play")
        return void(pick, "game_not_played") if now - tip >= POSTPONED_AFTER else None
    if "WL" in row and not row["WL"]:
        return None  # Still being played, or suspended
    config = get_stat_config(pick["stat"])
    if config is None:
        raise ValueError(f"Unknown stat {pick['stat']}")
    actual = round(float(compute_game_total(row, config)), 1)
    if actual == pick["line"]:
        result = "push"
    else:
        result = "win" if (actual > pick["line"]) == (pick["side"] == "More") else "loss"
    player, game_id = str(pick["playerId"]), str(row.get("GAME_ID"))
    facts = facts(game_id) if callable(facts) else None
    if "MIN" in row and not minutes_of(row["MIN"]):  # Whole minutes only, so 0 can still be a few seconds
        if facts is None or "minutes" not in facts:
            return None
        if not facts["minutes"].get(player):
            return void(pick, "did_not_play", overtime=facts["overtime"])
    early = {}
    if result == "loss" and pick["side"] == "More" and callable(second_half):
        later = second_half(game_id)
        if later is None:
            return None  # Do not call it a loss before the early-exit check has run
        if not later.get(player):
            result, early = "void", {"reason": "left_first_half", "boxScoreResult": "loss"}
    return {
        "id": pick["id"], "result": result, **early, "actual": actual, "minutes": round(minutes_of(row.get("MIN")), 1),
        "started": None if facts is None else player in facts["starters"],
        "overtime": None if facts is None else facts["overtime"],
    }


def main(now=None, fetch=box_scores, fetch_game=game_facts, fetch_half=after_halftime):
    now = now or datetime.now(UTC)
    picks = json.load(sys.stdin)
    grades, cache = [], {}

    def once(fetch_one):
        """One request per game. A failed request gives None: that fact stays unknown for this run."""
        found = {}

        def get(game_id):
            if game_id not in found:
                try:
                    found[game_id] = fetch_one(game_id)
                except Exception:
                    found[game_id] = None
            return found[game_id]
        return get

    facts, second_half = once(fetch_game), once(fetch_half)

    for pick in picks:
        tip = datetime.fromisoformat(pick["tip"].replace("Z", "+00:00"))
        if now - tip < FINAL_AFTER:
            continue
        if pick["day"] not in cache:
            cache[pick["day"]] = fetch(pick["day"])
        if (graded := grade(pick, cache[pick["day"]], now, facts, second_half)) is not None:
            grades.append(graded | {"version": VERSION, "gradedAt": now.isoformat()})
    return grades


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        print(json.dumps({"success": True, "grades": main()}))
    except Exception as error:  # The caller decides when to try again
        print(json.dumps({"success": False, "error": f"{type(error).__name__}: {error}"[:500]}))
