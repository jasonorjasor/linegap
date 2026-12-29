# How picks are made and recorded

## The rules

Every 30 minutes on game days the bot gets that day's lines from [PropLine](https://prop-line.com) with your own key. There are two kinds of picks, each with its own channel and record:

- **Best picks** (`prizepick-best-picks`) are locked right before each game, at the last :05 or :35 check. If that check fails, the look about 10 minutes before tip makes them instead. They follow the rules below.
- **Good picks** (`prizepick-good-picks`) go out through the day, as soon as a line in one of that day's later games meets rules 1 and 2 and the books give that side at least 53%. There is no daily limit. A good pick can come back as a best pick before tip.

Every later check looks at the posted good picks again. If one turns bad before tip, the bot crosses it out in its original post and sends one short update to the same channel. This uses no extra requests. A pick is flagged when:

- **It turned:** the books' own line crossed to the other side of the pick's line, or it sits on that line and the books give our side less than 50%.
- **Its lines are gone:** PrizePicks and the books took down every line for that player while other players in the game still have theirs. The player may be out.

Flagged picks are still graded at the line they were first posted at and still count in the record. Dropping them would make the record look better than what people could have played. The results page shows them as their own group.

The recap and results page also say where the books stood on each posted pick at the last look before tip: it **still met the bar** (52% for best picks, 53% for good picks), slipped **under the bar** (🔸), or the books **went against it** (🔻, below 50%, or their line crossed ours with no price left at our number). This is only a label. It never changes a pick or its grade.

The rules for best picks:

1. Two or more sportsbooks set their own line away from PrizePicks. Take the books' side.
2. One prop per player: the one with the biggest gap.
3. The books' prices at the PrizePicks line give that side at least 52%.
4. Each game gives its strongest pick, plus any other pick the books put at 53% or higher. There is no daily limit.

The record counts every pick, and the results page also shows each rules version on its own.

Rule 4 started on December 24, 2026. Before that there was a daily limit, filled in tip order: 5 a day from December 20 and 7 a day from December 22. On busy nights the early games used it up, and stronger picks in later games were left out. On saved lines from Dec 1 to 21, the new rule went 45-27 and the 7-a-day limit 48-27, so it is meant to be fairer to late games, not to win more. The picks that only got in at 53% went 3-5, too few to judge. Picks left out are still saved and graded as `tracked`.

The rules come from saved lines and results from Dec 1 to Dec 18, 2026. There, picks that met them went 55-35 (61%), with 21-16 on nights not used to choose them. That is a small sample, so the picks are labeled experimental. The 53% bar for good picks also comes from saved lines (Dec 1 to 20): more than 40 minutes before tip, picks at 53% went 46-27 and picks at 52% went 93-85. That bar was chosen on those same nights, so expect less. Every pick is graded against NBA box scores, and so is every other line gap, so the rule's record is public either way.

## A private test: prices first

The rules take each player's biggest gap and then check its price. When the books have no price at that number, the player is dropped, even if another prop has a smaller gap and a good price. Since December 22, 2026 the bot also saves the picks it would add by checking prices first. On saved lines from Dec 1 to 21 those went 43-36 (54%), about break-even, while the current rule went 61-43 before the daily limit.

These are saved with the kind `test`, with no daily limit, and graded like the rest. They are never posted, and they are not in the recap or `/results`. The rules will only change if the new results hold up. To see them so far:

```bash
npm run picks:sql -- "SELECT result, COUNT(*) AS picks FROM pick_results WHERE kind = 'test' GROUP BY result"
```

## What is saved with each pick

The rules above decide the picks. These details are saved beside every locked line gap, picks and the rest, so later tests can show which ones matter. None of them changes a pick.

- **At the lock:** minutes until tip; whether the team's lineup was confirmed, expected or unknown, and the player's role; the player's injury status and any teammate out or questionable, with season minutes; each book's line and how old its price is; the gap and the books' chance on our side; the point spread, game total and back-to-backs; single stat, combo or small line (0.5 or 1.5); how many picks share the game; and the pick'em apps' and newer books' lines, saved only.
- **About 10 minutes before tip:** a closing look at PrizePicks' line and the books' line and price, and the closing-line value: whether the books moved toward our side after the pick. That shows whether the rule finds value long before wins and losses can.
- **After the game:** win, loss, push, or void (never a loss). A pick is void when the player did not play, the game was postponed, or a losing More pick's player left in the first half and did not return (our reading of PrizePicks' [reboot rule](https://www.prizepicks.com/nba-reboots) from the box score, not its own ruling). Also saved: minutes played; whether the player started; and overtime. Totals follow the official box score, overtime included.

Books that copy another book's prices (Unibet, BetParx and BallyBet copy BetRivers; Courtside and DK Predictions copy DraftKings; Bet99 copies Sportzino) are never requested and never counted.

Requests: one odds request every 30 minutes, plus lineups and injuries once per lock time and one closing request per tip time (every tip time when lines are saved, see [Line history](LINE_HISTORY.md)). A replay of Dec 20 (10 games, 7 tip times) used 46. They stop while 300 or fewer are left for the day.

```bash
npm run picks:preview   # One request: what the rules pick from the current lines
npm run picks:record    # The record so far
npm run picks:results   # The results page: the record split by each saved detail, with break-even for each entry type
```

In Discord, `/results` shows the record and attaches the same page. Only the person who asks sees it. Groups with under 100 decided picks are marked as too small to mean anything, and the page never calls the picks profitable until the whole 95% range is above break-even.

Each night, once every pick is graded, a recap lists each pick's result and the all-time totals and win rates for best picks, good picks and both together. It goes to `prizepicks-results` or `pick-results`. If a channel does not exist, its posts go to `CHANNEL_ID`.
