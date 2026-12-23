// Saves a small compressed copy of each line check, so ideas can be tested later on what was really on offer at the time.
// It uses the response the picks already asked for and never makes a request. Nothing here can stop or change a pick:
// every failure is caught, logged and skipped. Each file is written under a temporary name and renamed when it is whole.
//
// One file per check, gzipped, one JSON object per line: what the check covered, then one game per line, then {"end":true,"games":n}.
const fs = require('fs');
const path = require('path');
const { gzipSync } = require('zlib');
const { GAME_MARKETS, MARKETS, REQUESTED } = require('./propline');

const MAX_BYTES = 300 * 1000 * 1000; // Picks share this disk (0.5 GB on Railway), so lines stop well short of filling it
const MIN_FREE_BYTES = 75 * 1000 * 1000;

/** What a check looked at. A line outside this was not saved, which is different from a line that was taken down. */
const COVER = Object.freeze({
  books: REQUESTED,
  markets: Object.keys(MARKETS),
  game_markets: GAME_MARKETS, // Main game spread and total
  periods: ['full'], // Quarter and half lines are not in the bot's request
  prizepicks: 'every line: standard, goblin and demon',
  other_books: "every main line, and other lines only at PrizePicks' standard numbers in this check or the game's extra numbers",
});

const stamp = time => new Date(time).toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');

function sizeOf(folder) {
  if (!fs.existsSync(folder)) return 0;
  return fs.readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .reduce((sum, entry) => sum + fs.statSync(path.join(entry.parentPath, entry.name)).size, 0);
}

function freeBytes(folder) {
  const { bavail, bsize } = fs.statfsSync(folder);
  return bavail * bsize;
}

function createLineArchive({ folder, log = console.log, maxBytes = MAX_BYTES, minFreeBytes = MIN_FREE_BYTES, free = freeBytes }) {
  let told = null; // The last problem logged, so a full disk is not reported every 30 minutes

  function problem(message) {
    if (told !== message) log(`[lines] ${message} Picks carry on as normal.`);
    told = message;
  }

  /** Starts one check. Give `add` each game, then call `finish` once the whole response has arrived. */
  function begin(time) {
    const parts = [];
    let games = 0;
    let failed = null;
    const put = item => parts.push(gzipSync(`${JSON.stringify(item)}\n`)); // Gzip pieces joined together are one valid gzip file
    const safely = work => { if (!failed) try { work(); } catch (error) { failed = error; parts.length = 0; } };
    safely(() => put({ version: 1, at: new Date(time).toISOString(), cover: COVER }));
    return {
      add(game) {
        safely(() => {
          if (game.live || !(Date.parse(game.commence_time) > time)) return; // Pregame only
          put(game);
          games += 1;
        });
      },
      /** Returns the saved file's path, or null. */
      finish() {
        let temporary = null;
        try {
          if (failed) throw failed;
          if (!games) return null;
          put({ end: true, games });
          const body = Buffer.concat(parts);
          const name = stamp(time);
          const day = path.join(folder, name.slice(0, 8));
          fs.mkdirSync(day, { recursive: true });
          if (sizeOf(folder) + body.length > maxBytes) { problem(`Saved lines reached ${Math.round(maxBytes / 1e6)} MB, so no more are saved until some are downloaded and cleared.`); return null; }
          if (free(folder) - body.length < minFreeBytes) { problem('The disk is nearly full, so lines are not being saved.'); return null; }
          const file = path.join(day, `${name}.jsonl.gz`);
          temporary = `${file}.tmp`;
          fs.writeFileSync(temporary, body);
          fs.renameSync(temporary, file);
          told = null;
          return file;
        } catch (error) {
          if (temporary) try { fs.rmSync(temporary, { force: true }); } catch { /* Nothing more to do */ }
          problem(`Lines could not be saved: ${error.message}.`);
          return null;
        }
      },
    };
  }

  return { begin };
}

module.exports = { COVER, createLineArchive };
