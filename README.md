# LineGap

[![Tests](https://github.com/jasonorjasor/linegap/actions/workflows/tests.yml/badge.svg)](https://github.com/jasonorjasor/linegap/actions/workflows/tests.yml)

**A Discord bot that finds NBA player props where PrizePicks and the sportsbooks disagree, posts them, and grades every one in public.**

Every 30 minutes on game days, LineGap compares PrizePicks' lines with seven sportsbooks. When the books set a different number and their prices agree, it posts the pick to Discord. After the games it checks each pick against the official box score and posts the results, wins and losses alike.

Built with Node.js, Python, SQL (SQLite), discord.js, pandas and Docker. It runs around the clock on Railway.

**[Join the Discord server](https://discord.gg/CUK6bruJMS)** to see the picks and nightly recaps live, or to try `/prop` yourself.

https://github.com/user-attachments/assets/f698ecb9-de45-43ae-bb32-680b652548b6

## What it posts

A real nightly recap, from the bot's first day:

> **Recap: Monday, December 21**
>
> **Best picks: 3-1**, 1 void<br>
> ✅ **Jose Alvarado** Pts+Asts More 12.5 (15)<br>
> ✅ **Tyler Kolek** Pts+Asts Less 17.5 (15)<br>
> ⚪ **Ja Morant** Points More 18.5 (void, left in the first half)<br>
> ❌ **Jordan Poole** Pts+Rebs Less 15.5 (20)<br>
> ✅ **Tre Jones** Points More 11.5 (12)

`/prop` shows how a player has done against any line:

![Chart of a player's last 10 games against a line](docs/images/prop-chart.png)

It also covers the next opponent: what that defense allows in that stat, overall and to the player's position, how it handles the player's main play types, and where the player shoots from:

![Shot chart with the share, accuracy and opponent rank for each zone](docs/images/shot-chart.png)

| In Discord | What it does |
|---|---|
| **Good picks** | Posted through the day, as soon as a line qualifies |
| **Best picks** | Checked again right before tip: each game's strongest, plus any other at 53% or higher |
| **Nightly recap** | Every pick's result and the running record |
| `/prop` | A player's results against a line, plus the next opponent's defense, play types and a shot chart |
| `/results` | The full record, split by 20+ details such as gap size, injuries and time before tip |

## How it works

```mermaid
flowchart TD
  A["PropLine API: PrizePicks and sportsbook lines"] -->|every 30 minutes| B["Compare lines, apply the pick rules"]
  B --> C["Post to Discord"]
  B --> D[("Pick log")]
  E["NBA.com box scores"] --> F["Python grader"]
  D --> F
  F -->|grades| D
  D --> H[("SQLite database")]
  D --> G["Nightly recap"]
  H --> I["/results"]
```

**The rules for a pick:**

1. At least two sportsbooks set their own line away from PrizePicks. Take the books' side.
2. The books' prices, with their cut removed, give that side at least 52% (best picks) or 53% (good picks).
3. One prop per player per day, because a player's stats rise and fall together.

## Engineering highlights

- **Large responses in little memory.** The odds for a 10-game day are a 58 MB JSON response. The bot splits the stream by bytes and compacts one game at a time, which cut peak memory from about 230 MB to 160 MB and lets it run on a 0.5 GB server.
- **Careful with a shared API allowance.** A typical game day takes about 45 of 1,000 requests. It pulls only in game hours, stops early on days with no games left, and leaves a reserve for other tools.
- **Safe to interrupt.** Picks are saved before they are posted, and grades are only ever added, never overwritten. A crash, restart or failed post does not lose a pick.
- **Grading that handles the odd cases.** Players who never play, leave in the first half, or have a game postponed are voids, not losses. Unfinished games and missing data wait for the next run.
- **SQL analytics on top of an append-only log.** The saved files are the permanent record, and a SQLite database is built from them. Views use window functions to find the newest grade and any regrade, and label each pick 22 ways for `/results`. A test proves a damaged database rebuilds itself without losing a pick.
- **297 automated tests** across Node and Python, run offline on every push.

## What the data says so far

The picks are an experiment, and the project is built to find out whether they work instead of assuming it.

- **The first model did not work.** The original version scored props from recent form, matchups and role. Checked against results, its score did not separate winners from losers, so it no longer makes picks.
- **Disagreement between books held up better.** On saved lines from December 1 to 18, 2026, picks under these rules went 55-35, including 21-16 on nights not used to choose the rules.
- **Price alone was not enough.** When the books agreed with PrizePicks' number, sides priced at 52 to 55% won 51.6% of 1,155 props, below break-even.
- **Earlier picks were weaker.** More than 40 minutes before tip, picks at 52% or better went 93-85. Good picks need 53% for that reason; those went 46-27, but the bar was chosen on the same nights.

These samples are small. Break-even is about 54% per pick on PrizePicks' best-paying entries, and the results page does not call the picks profitable until the whole 95% range is above it.

## Run it yourself

You need Node.js 22.13+, Python 3.11+, a [Discord bot token](https://discord.com/developers/applications) and, for picks, a free [PropLine](https://prop-line.com) key.

```bash
git clone https://github.com/jasonorjasor/linegap.git
cd linegap
npm install
pip install -r requirements.txt
cp .env.example .env      # Add DISCORD_TOKEN, CHANNEL_ID and PROPLINE_API_KEY
npm run bot:register      # Once: adds /prop and /results to your server
npm run bot
```

Picks are saved and graded from the start, and posted once you set `POST_PICKS=true`. [Running the bot all the time](docs/HOSTING.md) covers Docker, Railway and channel names.

No Discord? These work from a terminal:

```bash
npm run prop -- --player "Jalen Brunson" --stat Points --line 27.5 --chart report.png
npm run picks:preview     # What the rules pick right now (one PropLine request)
npm run picks:results     # The record, as text and a web page
npm run picks:sql -- "SELECT result, COUNT(*) FROM pick_results GROUP BY result"
npm test
```

## Find your way around

| Path | What is there |
|---|---|
| `src/js/propline.js` | Reads the odds feed as a stream |
| `src/js/picks.js` | The pick rules |
| `src/js/picks_service.js` | The schedule: pull, pick, save, post, grade, recap |
| `sql/picks_schema.sql` | Tables and views for the pick record |
| `src/js/picks_db.js` | Builds the database from the saved files |
| `src/js/picks_results.js` | The record, confidence ranges and break-even math |
| `src/py/grade_picks.py` | Grades picks from NBA.com box scores |
| `src/py/player_report.py` | The numbers and chart behind `/prop` |
| `src/py/matchup.py` | Opponent defense, play types and shot charts |
| `tests/` | Node and Python tests |

**More to read:** [what is saved with each pick](docs/PICKS.md) · [the SQL database](docs/SQL_GUIDE.md) · [the line history](docs/LINE_HISTORY.md) · [hosting](docs/HOSTING.md) · [the original scoring model, its reports and SQL analytics](docs/RESEARCH.md)

## License

Copyright (c) 2026 jasonorjasor. All rights reserved. You are welcome to read the code and run it to try the project, but not to copy or reuse it without permission. See [LICENSE](LICENSE).

---

Experimental, and not betting advice. LineGap is not affiliated with PrizePicks, PropLine, the NBA or any sportsbook. If gambling stops being fun, call 1-800-GAMBLER in the US.
