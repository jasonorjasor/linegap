"""Facts about one NBA game date that PropLine does not send, for the details saved beside each pick.

Reads {"day": "YYYY-MM-DD"} on standard input and prints {success, context}:
- players: {NBA player ID: [team, games played, minutes a game]}, using only games before that day
- playedYesterday: teams that played the day before, so they are on a back-to-back
Usually two NBA.com requests. The bot keeps the answer for the rest of the day.
"""

import json
import sys
from datetime import date, datetime, timedelta

from nba_api.stats.endpoints import leaguedashplayerstats, leaguegamelog

from season_policy import resolve_season

SEASON_TYPES = ("Regular Season", "Playoffs", "PlayIn")


def season_of(day):
    return resolve_season(datetime.fromisoformat(f"{day}T12:00:00-05:00"))


def minutes_before(day, fetch=leaguedashplayerstats.LeagueDashPlayerStats):
    """Each player's team, games and minutes a game this season, up to the day before."""
    before = (date.fromisoformat(day) - timedelta(days=1)).strftime("%m/%d/%Y")
    frame = fetch(season=season_of(day), per_mode_detailed="PerGame", date_to_nullable=before, timeout=60).get_data_frames()[0]
    return {str(r["PLAYER_ID"]): [r["TEAM_ABBREVIATION"], int(r["GP"]), round(float(r["MIN"]), 1)] for r in frame.to_dict("records")}


def played_on(day, fetch=leaguegamelog.LeagueGameLog):
    stamp = date.fromisoformat(day).strftime("%m/%d/%Y")
    for season_type in SEASON_TYPES:  # Usually the first answers; playoff days need the others
        frame = fetch(player_or_team_abbreviation="T", season=season_of(day), season_type_all_star=season_type,
                      date_from_nullable=stamp, date_to_nullable=stamp, timeout=60).get_data_frames()[0]
        if len(frame):
            return sorted(set(frame["TEAM_ABBREVIATION"].tolist()))
    return []


def context(day):
    yesterday = (date.fromisoformat(day) - timedelta(days=1)).isoformat()
    return {"day": day, "players": minutes_before(day), "playedYesterday": played_on(yesterday)}


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        print(json.dumps({"success": True, "context": context(json.load(sys.stdin)["day"])}))
    except Exception as error:  # The bot saves the picks without these facts and says so
        print(json.dumps({"success": False, "error": f"{type(error).__name__}: {error}"[:500]}))
