"""
The next opponent, for the /prop command: what that defense allows, by position, shot zone and play type.

Everything comes from NBA.com. The league tables are loaded in the background and boiled down to small
files, so a /prop only asks for one player's shots. It describes games already played, not a prediction.

    python src/py/matchup.py --refresh
"""

import argparse
import json
import time
from collections import defaultdict
from datetime import UTC, datetime

from prop_utils import compute_game_total
from report_common import CACHE_DIR, GRID, INK, MUTED, OVER, SURFACE, cached, pyplot, saved
from season_policy import resolve_season
from stat_markets import STAT_MAP, canonical_stat_type, get_stat_config

REFRESH_AGE = 11 * 3600  # The bot refreshes every 12 hours
MAX_AGE = 48 * 3600  # Older tables are left out instead of shown as current
SHOTS_TTL = 3 * 3600
TIMEOUT = 20
PAUSE = 0.6
MIN_GAMES = 5  # Games a defense needs before it is ranked
MIN_SHARE = 0.08  # Play types below this share of a player's plays are left out
TOP_PLAYS = 3
POSITIONS = {"G": "guards", "F": "forwards", "C": "centers"}
ZONES = {
    "Restricted Area": "At the rim",
    "In The Paint (Non-RA)": "Rest of paint",
    "Mid-Range": "Mid-range",
    "Corner 3": "Corner 3",
    "Above the Break 3": "Other 3s",
}
PLAY_TYPES = {
    "Isolation": "Isolation", "Transition": "Transition", "PRBallHandler": "Pick-and-roll ball handler", "PRRollman": "Pick-and-roll roll man",
    "Postup": "Post-up", "Spotup": "Spot-up", "Handoff": "Handoff", "Cut": "Cut", "OffScreen": "Off screen", "OffRebound": "Putback",
}
SHOT_KEYS = {"PTS", "FGM", "FGA", "FG3M", "FG3A"}


def table(endpoint, index=0, **options):
    """Rows of one NBA.com table."""
    from nba_api.stats import endpoints

    return getattr(endpoints, endpoint)(timeout=TIMEOUT, **options).get_data_frames()[index]


def ranked(values):
    """{team: [value, rank, teams]}. Rank 1 is the lowest."""
    order = sorted(values, key=lambda team: (values[team], team))
    return {team: [values[team], place, len(order)] for place, team in enumerate(order, 1)}


def build_defense(rows, positions):
    """What every defense allows in every stat: per game to everyone, and per 36 minutes to each position."""
    stats = {canonical_stat_type(name): config for name, config in STAT_MAP.items()}
    totals, minutes, games = defaultdict(float), defaultdict(float), defaultdict(set)
    for row in rows:
        if not row["WL"]:  # Still being played
            continue
        team, position = row["MATCHUP"].split()[-1], positions.get(str(row["PLAYER_ID"]))
        games[team].add(row["GAME_ID"])
        minutes[team, position] += row["MIN"] or 0
        for stat, config in stats.items():
            if config["type"] != "derived" and not all(key in row for key in config["keys"]):
                continue  # Not in the game log
            value = compute_game_total(row, config)
            totals[stat, team, ""] += value
            totals[stat, team, position] += value
    teams = [team for team in games if len(games[team]) >= MIN_GAMES]
    out = {}
    for stat in stats:
        if not any((stat, team, "") in totals for team in teams):
            continue
        out[stat] = {"all": ranked({team: round(totals[stat, team, ""] / len(games[team]), 2) for team in teams})}
        for position in POSITIONS:
            out[stat][position] = ranked({team: round(totals[stat, team, position] / minutes[team, position] * 36, 2)
                                          for team in teams if minutes[team, position]})
    return out


def fetch_defense(season):
    index = table("PlayerIndex", season=season)
    positions = {str(int(row.PERSON_ID)): row.POSITION[0] for row in index.itertuples() if row.POSITION and row.POSITION[0] in POSITIONS}
    log = table("LeagueGameLog", season=season, player_or_team_abbreviation="P")
    rows = (dict(zip(log.columns, values)) for values in log.itertuples(index=False, name=None))
    return {"positions": positions, "stats": build_defense(rows, positions)}


def fetch_zones(season):
    """Opponents' field goal percentage against every team from each zone."""
    from nba_api.stats.static import teams

    codes = {team["id"]: team["abbreviation"] for team in teams.get_teams()}
    frame = table("LeagueDashTeamShotLocations", season=season, measure_type_simple="Opponent", distance_range="By Zone", per_mode_detailed="Totals")
    rows = [dict(zip(frame.columns, values)) for values in frame.itertuples(index=False, name=None)]
    return {zone: ranked({codes[row["", "TEAM_ID"]]: round(row[zone, "OPP_FGM"] / row[zone, "OPP_FGA"], 4) for row in rows if row[zone, "OPP_FGA"]})
            for zone in ZONES}


def fetch_play_types(season):
    teams, players = {}, defaultdict(dict)
    for kind in PLAY_TYPES:
        options = {"season": season, "play_type_nullable": kind, "per_mode_simple": "PerGame", "season_type_all_star": "Regular Season"}
        defense = table("SynergyPlayTypes", player_or_team_abbreviation="T", type_grouping_nullable="defensive", **options)
        teams[kind] = ranked({row.TEAM_ABBREVIATION: float(row.PPP) for row in defense.itertuples()})
        time.sleep(PAUSE)
        used = {}
        for row in table("SynergyPlayTypes", player_or_team_abbreviation="P", type_grouping_nullable="offensive", **options).itertuples():
            plays = row.GP * row.POSS  # A traded player has a row for each team: keep the one with more plays
            if plays > used.get(row.PLAYER_ID, -1):
                used[row.PLAYER_ID] = plays
                players[str(int(row.PLAYER_ID))][kind] = [float(row.POSS_PCT), float(row.PPP)]
        time.sleep(PAUSE)
    return {"teams": teams, "players": players}


def fetch_schedule(season):
    frame = table("ScheduleLeagueV2", season=season)
    frame = frame[frame["gameStatus"] == 1]
    return sorted([start, home, away] for start, home, away in zip(frame["gameDateTimeUTC"], frame["homeTeam_teamTricode"], frame["awayTeam_teamTricode"])
                  if start and home and away)


TABLES = {"defense": fetch_defense, "zones": fetch_zones, "play_types": fetch_play_types, "schedule": fetch_schedule}


def refresh(cache_dir=CACHE_DIR, now=None, tables=None):
    """Load each table that is due. One that fails keeps its older copy and does not stop the others."""
    season, results = resolve_season(now), {}
    for name, fetch in (tables or TABLES).items():
        try:
            cached(f"matchup_{name}_{season}", REFRESH_AGE, lambda: fetch(season), cache_dir=cache_dir, now=now)
            results[name] = "ok"
        except Exception as error:
            results[name] = f"{type(error).__name__}: {str(error)[:200]}"
    return results


def fetch_shots(player_id, season):
    """[x, y, made, zone] for each shot. The two corners count as one zone, and heaves are left out."""
    frame = table("ShotChartDetail", team_id=0, player_id=player_id, season_nullable=season, context_measure_simple="FGA")
    zone = {**{name: name for name in ZONES}, "Left Corner 3": "Corner 3", "Right Corner 3": "Corner 3"}
    return [[int(row.LOC_X), int(row.LOC_Y), int(row.SHOT_MADE_FLAG), zone[row.SHOT_ZONE_BASIC]] for row in frame.itertuples() if row.SHOT_ZONE_BASIC in zone]


def next_game(schedule, team, now):
    for start, home, away in schedule or []:
        if team in (home, away) and datetime.fromisoformat(start.replace("Z", "+00:00")) > now:
            return {"start": start, "home": team == home, "opponent": away if team == home else home}
    return None


def zone_rows(shots, zones, opponent):
    """Where the player's shots come from, with the opponent's rank in each zone."""
    rows = []
    for zone, label in ZONES.items():
        made = [shot[2] for shot in shots if shot[3] == zone]
        rows.append({"label": label, "attempts": len(made), "share": len(made) / len(shots), "pct": sum(made) / len(made) if made else None,
                     "allows": ((zones or {}).get(zone) or {}).get(opponent)})
    return rows


def play_rows(play_types, player_id, opponent):
    if not play_types or not opponent:
        return []
    mine = play_types["players"].get(str(player_id), {})
    rows = [{"label": PLAY_TYPES[kind], "share": share, "points": points, "allows": play_types["teams"][kind].get(opponent)}
            for kind, (share, points) in mine.items() if share >= MIN_SHARE]
    return sorted(rows, key=lambda row: -row["share"])[:TOP_PLAYS]


def build_matchup(player, stat, now=None, cache_dir=CACHE_DIR, shots_from=fetch_shots):
    """Everything known about the next game. Any missing part is left out. Returns (matchup, shots)."""
    now = now or datetime.now(UTC)
    season, stat = resolve_season(now), canonical_stat_type(stat)
    found = {name: (saved(f"matchup_{name}_{season}", MAX_AGE, cache_dir=cache_dir, now=now) or [None])[0] for name in TABLES}
    game = next_game(found["schedule"], player["team"], now)
    opponent = game and game["opponent"]
    out = {"game": game, "defense": None, "position": None, "zones": [], "plays": []}
    if opponent and found["defense"]:
        allowed = found["defense"]["stats"].get(stat, {})
        out["defense"] = allowed.get("all", {}).get(opponent)
        position = found["defense"]["positions"].get(str(player["id"]))
        against = allowed.get(position, {}).get(opponent)
        out["position"] = against and {"label": POSITIONS[position], "allows": against}
    config, shots = get_stat_config(stat), []
    if config["type"] == "derived" or SHOT_KEYS & set(config["keys"]):  # Shots say nothing about rebounds or assists alone
        out["plays"] = play_rows(found["play_types"], player["id"], opponent)
        try:
            shots = cached(f"shots_{player['id']}_{season}", SHOTS_TTL, lambda: shots_from(player["id"], season), cache_dir=cache_dir, now=now)[0]
        except Exception:  # NBA.com is slow or down: the rest of the answer still helps
            shots = []
        if shots:
            out["zones"] = zone_rows(shots, found["zones"], opponent)
    return out, shots


def ordinal(number):
    return f"{number}{'th' if 10 <= number % 100 <= 20 else {1: 'st', 2: 'nd', 3: 'rd'}.get(number % 10, 'th')}"


def place(rank, teams, low="lowest", high="highest"):
    """Count from the nearer end: 4th lowest, or 3rd highest."""
    number, word = (rank, low) if rank <= (teams + 1) / 2 else (teams + 1 - rank, high)
    return word if number == 1 else f"{ordinal(number)} {word}"


def draw_court(ax):
    from matplotlib.patches import Arc, Circle, Rectangle

    style = {"color": GRID, "linewidth": 1.4, "zorder": 1}
    for shape in (Circle((0, 0), 7.5, fill=False, **style), Rectangle((-80, -47.5), 160, 190, fill=False, **style),
                  Circle((0, 142.5), 60, fill=False, **style), Arc((0, 0), 80, 80, theta1=0, theta2=180, **style),
                  Arc((0, 0), 475, 475, theta1=22.1, theta2=157.9, **style), Rectangle((-250, -47.5), 500, 470, fill=False, **style)):
        ax.add_patch(shape)
    ax.plot([-30, 30], [-7.5, -7.5], **style)
    for side in (-220, 220):
        ax.plot([side, side], [-47.5, 89.4], **style)


def draw_shots(player, matchup, shots, path):
    """Every shot this season on a half court, beside each zone's share and the opponent's rank there."""
    plt = pyplot()
    opponent = matchup["game"] and matchup["game"]["opponent"]
    fig, (court, text) = plt.subplots(1, 2, figsize=(8, 4), dpi=150, facecolor=SURFACE, gridspec_kw={"width_ratios": [1, 1.05]})
    try:
        court.set_xlim(-252, 252)
        court.set_ylim(-50, 425)
        court.set_aspect("equal")
        draw_court(court)
        for made, look in ((0, {"marker": "x", "color": MUTED, "s": 13, "linewidths": 0.8, "alpha": 0.65}),
                           (1, {"marker": "o", "color": OVER, "s": 17, "linewidths": 0.5, "edgecolors": SURFACE, "alpha": 0.9})):
            points = [shot for shot in shots if shot[2] == made]
            court.scatter([p[0] for p in points], [p[1] for p in points], zorder=2 + made, label="Made" if made else "Missed", **look)
        handles, labels = court.get_legend_handles_labels()
        court.legend(handles[::-1], labels[::-1], loc="lower left", bbox_to_anchor=(-0.02, 0.985), ncols=2, frameon=False, labelcolor=MUTED,
                     fontsize=9, handletextpad=0.2, columnspacing=1)
        text.set_xlim(0, 1)
        text.set_ylim(0, 1)
        versus = [row for row in matchup["zones"] if row["allows"]]
        columns = [(0.42, "Shots"), (0.6, "Makes")] + ([(1.0, f"{opponent} allows")] if versus else [])
        for x, label in columns:
            text.text(x, 0.93, label, color=MUTED, fontsize=9, ha="right")
        for i, row in enumerate(matchup["zones"]):
            y = 0.79 - i * 0.175
            text.plot([0, 1], [y + 0.095] * 2, color=GRID, linewidth=0.8)
            text.text(0, y, row["label"], color=INK, fontsize=10, va="center")
            text.text(0.42, y, f"{row['share']:.0%}", color=INK, fontsize=11, fontweight="bold", ha="right", va="center")
            text.text(0.6, y, "–" if row["pct"] is None else f"{row['pct']:.0%}", color=INK, fontsize=11, ha="right", va="center")
            if row["allows"]:
                value, rank, teams = row["allows"]
                text.text(1, y + 0.032, f"{value:.1%}", color=INK, fontsize=11, ha="right", va="center")
                text.text(1, y - 0.042, place(rank, teams), color=MUTED, fontsize=8, ha="right", va="center")
        for ax in (court, text):
            ax.axis("off")
        fig.suptitle(f"{player['name']}: {len(shots)} shots this season", color=INK, fontsize=13, fontweight="bold", x=0.025, y=0.965, ha="left")
        fig.subplots_adjust(left=0.02, right=0.975, top=0.83, bottom=0.03, wspace=0.06)
        fig.savefig(path, facecolor=SURFACE)
    finally:
        plt.close(fig)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--refresh", action="store_true", required=True)
    parser.add_argument("--cache-dir", default=CACHE_DIR)
    print(json.dumps({"success": True, "tables": refresh(parser.parse_args().cache_dir)}))


if __name__ == "__main__":
    main()
