"""
Past results for one player, stat and line, from official NBA game logs.

This is the data behind the /prop command. It describes games already played and makes no
prediction. It needs no betting site and no account.

    python src/py/player_report.py --player "LeBron James" --stat Points --line 25.5 --chart report.png
    python src/py/player_report.py --list-players
"""

import argparse
import json
import math
import re
import sys
import unicodedata
from datetime import UTC, datetime
from pathlib import Path
from statistics import mean, median

import pandas as pd

from prediction_inputs import atomic_json, frame_records
from prop_utils import compute_game_total, get_game_log
from season_policy import LEAGUE_ZONE, previous_season, resolve_season
from stat_markets import canonical_stat_type, get_stat_config

CACHE_DIR = Path(__file__).resolve().parents[2] / "data" / "active" / "command_cache"
PLAYERS_TTL = 24 * 3600
LOGS_TTL = 30 * 60
CHART_GAMES = 10
WINDOWS = (5, 10)
MAX_LINE = 200
# The game log has no column for these, so they cannot be answered honestly.
UNAVAILABLE = {"Blocked Attempts", "Fouls Drawn"}

SURFACE, INK, MUTED, GRID = "#191919", "#efefef", "#9c9c9c", "#474747"
OVER, UNDER, TIE = "#338ced", "#e76624", "#9c9c9c"


class ReportError(ValueError):
    """A problem the person can fix. The message is shown to them."""


def cached(name, ttl, fetch, *, cache_dir=CACHE_DIR, now=None):
    """Reuse a saved response while it is fresh. A damaged cache file is fetched again."""
    now = now or datetime.now(UTC)
    path = Path(cache_dir) / f"{name}.json"
    try:
        saved = json.loads(path.read_text(encoding="utf-8"))
        if 0 <= (now - datetime.fromisoformat(saved["fetchedAt"])).total_seconds() <= ttl:
            return saved["value"], saved["fetchedAt"]
    except (OSError, ValueError, KeyError, TypeError):
        pass
    value, stamp = fetch(), now.isoformat()
    atomic_json(path, {"fetchedAt": stamp, "value": value})
    return value, stamp


def fetch_players():
    """This season's players with teams. The library's built-in list misses new rookies."""
    from nba_api.stats.endpoints import commonallplayers

    frame = commonallplayers.CommonAllPlayers(is_only_current_season=1, season=resolve_season(), timeout=30).get_data_frames()[0]
    return [{"id": int(row.PERSON_ID), "name": row.DISPLAY_FIRST_LAST, "team": row.TEAM_ABBREVIATION or ""} for row in frame.itertuples()]


def load_players(cache_dir=CACHE_DIR):
    try:
        return cached("players", PLAYERS_TTL, fetch_players, cache_dir=cache_dir)[0]
    except Exception:  # NBA.com is down: the built-in list still covers most players
        from nba_api.stats.static import players

        return [{"id": p["id"], "name": p["full_name"], "team": ""} for p in players.get_active_players()]


def plain(text):
    text = unicodedata.normalize("NFKD", str(text)).encode("ascii", "ignore").decode().lower()
    return " ".join(re.sub(r"[^a-z0-9 ]", "", text.replace("-", " ")).split())


def find_player(query, players):
    """Match an NBA id, a full name, or an unambiguous part of one. Accents and case do not matter."""
    if str(query).isdigit():
        found = [p for p in players if p["id"] == int(query)]
        if found:
            return found[0]
    wanted = plain(query)
    if not wanted:
        raise ReportError("Enter a player's name.")
    exact = [p for p in players if plain(p["name"]) == wanted]
    matches = exact or [p for p in players if all(any(word.startswith(part) for word in plain(p["name"]).split()) for part in wanted.split())]
    if not matches:
        raise ReportError(f"No current NBA player matches “{str(query)[:60]}”.")
    if len(matches) > 1:
        names = ", ".join(p["name"] for p in matches[:5])
        raise ReportError(f"Several players match “{str(query)[:60]}”: {names}. Pick one from the list.")
    return matches[0]


def season_types(now):
    return ("Regular Season", "PlayIn", "Playoffs") if now.astimezone(LEAGUE_ZONE).month in (4, 5, 6) else ("Regular Season",)


def load_games(player_id, now, cache_dir=CACHE_DIR, fetch=get_game_log):
    """The current season's games, or last season's when he has not played yet this season."""
    current = resolve_season(now)
    for season in (current, previous_season(current)):
        types = season_types(now) if season == current else ("Regular Season",)
        rows, stamp = cached(f"games_{player_id}_{season}_{len(types)}", LOGS_TTL,
                             lambda: frame_records(fetch(player_id, season=season, season_types=types, allow_empty=True)),
                             cache_dir=cache_dir, now=now)
        if rows:
            return rows, season, season == current, stamp
    raise ReportError("No games found for this player this season or last season.")


def summarize(games):
    values = [g["value"] for g in games]
    return {
        "games": len(games),
        "over": sum(g["result"] == "over" for g in games),
        "under": sum(g["result"] == "under" for g in games),
        "tie": sum(g["result"] == "tie" for g in games),
        "average": round(mean(values), 1),
        "median": round(median(values), 1),
        "minutes": round(mean(g["minutes"] for g in games), 1),
    }


def build_report(player, stat, line, rows, season, is_current, fetched_at):
    name, config = canonical_stat_type(stat), get_stat_config(stat)
    if not config or name in UNAVAILABLE:
        raise ReportError(f"“{str(stat)[:60]}” is not a supported stat.")
    if not math.isfinite(line) or not 0 <= line <= MAX_LINE:
        raise ReportError(f"The line must be a number from 0 to {MAX_LINE}.")
    games = []
    for row in rows:
        value = round(float(compute_game_total(row, config)), 1)
        if not math.isfinite(value):
            raise ValueError("Game log has a missing value")
        games.append({
            "date": pd.Timestamp(row["GAME_DATE_DT"]).date().isoformat(),
            "opponent": row["MATCHUP"].split()[-1],
            "home": "vs." in row["MATCHUP"],
            "minutes": round(float(row["MIN_FLOAT"])),
            "value": value,
            "result": "tie" if value == line else "over" if value > line else "under",
        })
    games.sort(key=lambda g: g["date"], reverse=True)
    windows = [{"label": f"Last {n}", **summarize(games[:n])} for n in WINDOWS if len(games) > n]
    windows.append({"label": "Season" if is_current else season, **summarize(games)})
    places = [(label, [g for g in games if g["home"] is home]) for label, home in (("Home", True), ("Away", False))]
    return {
        "player": player, "stat": name, "line": line, "season": season, "currentSeason": is_current, "fetchedAt": fetched_at,
        "windows": windows, "splits": [{"label": label, **summarize(part)} for label, part in places if part],
        "games": games[:CHART_GAMES],
    }


def draw_chart(report, path):
    """One bar per recent game, oldest to newest, against the line."""
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from matplotlib.lines import Line2D
    from matplotlib.patches import Patch

    games, line = report["games"][::-1], report["line"]
    top = max([g["value"] for g in games] + [line, 1]) * 1.16
    low = min([g["value"] for g in games] + [0])  # Fantasy Score can fall below zero
    bottom = low * 1.16 if low < 0 else 0
    plt.rcParams["font.family"] = ["Segoe UI", "DejaVu Sans"] if sys.platform == "win32" else ["DejaVu Sans"]
    fig, ax = plt.subplots(figsize=(8, 4), dpi=150, facecolor=SURFACE)
    try:
        ax.set_facecolor(SURFACE)
        ax.set_xlim(-0.6, max(len(games), 5) - 0.4)
        ax.set_ylim(bottom, top)
        colors = {"over": OVER, "under": UNDER, "tie": TIE}
        for i, g in enumerate(games):
            ax.bar(i, g["value"], width=0.6, color=colors[g["result"]], zorder=2)
            ax.annotate(f"{g['value']:g}", (i, max(g["value"], 0)), xytext=(0, 4), textcoords="offset points",
                        ha="center", va="bottom", color=INK, fontsize=11, fontweight="bold", zorder=5,
                        bbox={"boxstyle": "square,pad=0.12", "fc": SURFACE, "ec": "none"})
        ax.axhline(line, color=INK, linewidth=1.5, linestyle=(0, (5, 3)), zorder=3)
        ax.axhline(0, color=GRID, linewidth=1, zorder=1)
        ax.set_xticks(range(len(games)), [f"{'vs' if g['home'] else '@'} {g['opponent']}\n{int(g['date'][5:7])}/{int(g['date'][8:])}\n{g['minutes']} min" for g in games])
        ax.tick_params(axis="x", colors=MUTED, length=0, labelsize=9)
        ax.set_yticks([])
        for spine in ax.spines.values():
            spine.set_visible(False)
        season = "" if report["currentSeason"] else f" ({report['season']})"
        ax.set_title(f"{report['player']['name']}: {report['stat']}, last {len(games)} game{'s' if len(games) != 1 else ''}{season}",
                     color=INK, fontsize=13, fontweight="bold", loc="left", pad=30)
        shown = {g["result"] for g in games}
        handles = [Line2D([], [], color=INK, linewidth=1.5, linestyle=(0, (5, 3)), label=f"Line {line:g}")]
        handles += [Patch(color=colors[key], label=label) for key, label in (("over", "Over"), ("under", "Under"), ("tie", "Tie")) if key in shown]
        ax.legend(handles=handles, loc="lower left", bbox_to_anchor=(-0.012, 1.0), ncols=4, frameon=False, labelcolor=MUTED, fontsize=10)
        fig.tight_layout()
        fig.savefig(path, facecolor=SURFACE)
    finally:
        plt.close(fig)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--player")
    parser.add_argument("--stat")
    parser.add_argument("--line", type=float)
    parser.add_argument("--chart", help="Also save a PNG chart here")
    parser.add_argument("--list-players", action="store_true")
    parser.add_argument("--cache-dir", default=CACHE_DIR)
    args = parser.parse_args()
    try:
        players = load_players(args.cache_dir)
        if args.list_players:
            print(json.dumps({"success": True, "players": players}))
            return
        if args.player is None or args.stat is None or args.line is None:
            raise ReportError("A player, a stat and a line are required.")
        player = find_player(args.player, players)
        rows, season, is_current, stamp = load_games(player["id"], datetime.now(UTC), args.cache_dir)
        report = build_report(player, args.stat, args.line, rows, season, is_current, stamp)
        if args.chart:
            draw_chart(report, args.chart)
        print(json.dumps({"success": True, "report": report}, allow_nan=False))
    except ReportError as error:
        print(json.dumps({"success": False, "userError": True, "error": str(error)}))
        sys.exit(1)
    except Exception as error:
        print(json.dumps({"success": False, "userError": False, "error": str(error)}))
        sys.exit(1)


if __name__ == "__main__":
    main()
