# Running the bot all the time

The bot can run on [Railway](https://railway.com)'s free plan: no card, $5 of usage a month, 0.5 GB of memory and a 0.5 GB disk. It uses about 100 MB, plus about 110 MB while `/prop` makes a chart, so it should stay well inside the credit. Railway's free plan puts idle apps to sleep, but a Discord bot stays connected, so it stays awake.

## Set it up

1. Sign up at railway.com with GitHub and choose the Free plan.
2. **New Project → Deploy from GitHub repo**, and pick this repository. Railway finds the `Dockerfile` and builds it.
3. In the service's **Variables**, add:

   | Name | Value |
   |---|---|
   | `DISCORD_TOKEN` | The bot's token from the Discord Developer Portal |
   | `CHANNEL_ID` | The main channel. Posts go here when a `prizepick-best-picks`, `prizepick-good-picks` or `prizepicks-results` channel does not exist |
   | `BEST_CHANNEL_ID`, `GOOD_CHANNEL_ID`, `RECAP_CHANNEL_ID` | Optional: only if those channels have other names |
   | `PROPLINE_API_KEY` | Your own key from prop-line.com. Leave it out to run `/prop` only |
   | `POST_PICKS` | `false` until you want picks posted |
   | `DATA_DIR` | `/data` |

4. Right-click the service → **Attach Volume**, mounted at `/data`. Picks and grades are saved there and survive restarts.
5. Open **Deployments → View logs**. You should see `players ready` and `Online as`.

Run the bot in one place at a time. Two copies with the same token would both answer `/prop` and both spend PropLine requests.

## If NBA.com does not answer the server

NBA.com ignores many cloud servers. If the log says `Could not load the player list from NBA.com`, `/prop` and grading will not work there. The picks are still saved, and grading catches up once it works again. Another stats source would be needed for the server.

## What it uses

- **PropLine:** one odds request every 30 minutes from 7:05 a.m. to 8:35 p.m. Pacific, and none once the day's games have started (at most 28). When games lock, two more for lineups and injuries; about 10 minutes before each tip time, one more for the closing look. With `SAVE_LINES=true` that check runs before every tip time, not only for games with a pick. A 10-game day with 7 tip times comes to about 46. The odds response is large (about 60 MB on a 10-game day), so the bot reads it one game at a time and keeps about 12 MB; it peaks around 160 MB of memory. It stops for the day at 300 left (`PROPLINE_MIN_LEFT`), so other tools sharing the key keep their share.
- **NBA.com:** two requests per game date for season minutes and back-to-backs, one per game date to grade picks plus one box score per game for starters and overtime, and a few per `/prop`.
