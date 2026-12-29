# Line history

The bot looks at every line each 30 minutes to find picks, then forgets most of them. With `SAVE_LINES=true` it also keeps a compressed copy of each check, so ideas can be tested later on what was really on offer. It also makes one more check about 10 minutes before each tip time, even with no picks, so the last line before every game is saved. That is about 4 extra PropLine requests on a typical day (8 at most in a replay of Nov 30 to Dec 21). **It does not change the picks** or make them better by itself.

```mermaid
flowchart LR
    A[Line check] --> B[Picks]
    A --> C[Compressed file on the server]
    C -->|SSH| D[Checked and backed up on your computer]
    D --> E[(SQLite database)]
    D -->|14 days later| F[Server copy cleared]
```

## What is saved

- Pregame lines only: every PrizePicks line (standard, goblin and demon), every other book's main line, and other lines at PrizePicks' standard numbers.
- Full-game lines only. Quarter and half lines are not in the bot's request.
- What the check covered. In the database a line is `listed`, `gone` (we looked and it was not there) or `not saved` (the bot stopped keeping that number), so a line we did not keep never looks like one that was taken down.

A 10-game check is about 0.3 MB.

## Safeguards

- A look before tip is skipped when a :05 or :35 check already lands 5 to 15 minutes before it. If it fails, it is tried once more 5 minutes before tip. It stops at the same 300 requests left as every other check, and it makes picks only for a game whose own check failed.
- Picks come first. Saving stops at 300 MB, or when the disk has less than 75 MB free. If saving fails, the log says so once and the picks carry on.
- A file appears only when the whole response arrived.
- Each download must match the server's SHA-256, open fully and be copied to a backup folder before it counts.
- Only one download runs at a time. A second one waits for it.
- The server's copy is cleared only 14 days after that, and only while both copies still match it. Set `LINES_BACKUP` to another drive to be covered if this one fails.
- Downloads use SSH with their own key. Nothing is on a public address, and PropLine's data never goes in this repository.

## Setup

1. Set `SAVE_LINES=true` on the server.
2. On your computer, make a key and add the `.pub` half to Railway under Account, SSH: `ssh-keygen -t ed25519 -f ~/.ssh/linegap_railway`. Anyone with this key can open the server, so keep it private.
3. Save the server's own key once: `ssh-keyscan -t ed25519 ssh.railway.com > ~/.ssh/linegap_known_hosts`. Downloads stop if it ever changes.
4. Put `LINES_SSH_HOST` in your local `.env`. It is your service instance ID followed by `@ssh.railway.com`.

```bash
npm run lines -- sync
npm run lines -- status
npm run lines -- show "2026-12-23 15:05" "Haliburton"
```

The downloaded files are the record. If `lines.sqlite` is lost or deleted, the next `sync` makes it again from them.
