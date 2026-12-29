// Every 30 minutes on game days: get the lines, lock the best picks for games about to start, look for good picks in the later games,
// post both if allowed, and grade finished ones. When the day's picks are all graded, one recap is posted.
// About 10 minutes before each tip time, one more pull saves the closing look for the games already locked. That pull
// locks a game only when the check that should have done it never worked.
// Tip times with nothing locked get the same look, so the lines are always saved just before every game.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { MARKET_OF, fetchInjuries, fetchLineups, fetchLines, lookAt, readGame, readLines } = require('./propline');
const { RULES, gameDay, goodPicks, lockGames, tally } = require('./picks');
const { describe } = require('./pick_details');
const { findUpdates } = require('./pick_updates');
const { markEmbed } = require('./posts');
const { TIP_STATUS, tipStatus } = require('./tip_status');

const BASE_DIR = path.resolve(__dirname, '..', '..');
const DATA_DIR = path.resolve(BASE_DIR, process.env.DATA_DIR || 'data/active', 'picks');
const ZONE = 'America/Los_Angeles';
const FIRST_HOUR = 7; // Pacific. Lines are up by then, and the earliest games start around 9 a.m.
const LAST_HOUR = 20; // The last games start around 7:30 p.m.
const PULL_MINUTES = [5, 35]; // Away from the top of the hour, when servers are busiest
const MIN_LEFT = Number.parseInt(process.env.PROPLINE_MIN_LEFT, 10) || 300; // The props board keeps going down to 250
const GRADE_TIMEOUT_MS = 180000;
const GRADE_VERSION = 2; // Matches VERSION in grade_picks.py
const CLOSE_BEFORE_MINUTES = 10; // The closing look
const CLOSE_AFTER_LOCK_MINUTES = 5; // A closing look right after the lock would show nothing
const TIP_LOOK_MINUTES = [10, 5]; // Before every tip time. The second is used only if nothing was saved in the last 15 minutes before it
const TIP_COVERED_MINUTES = 15; // A check this close to tip already counts as the look before it
const RECAP_BY_HOUR = 9; // Pacific, the next morning: the recap goes out then even if a pick is still open
const DETAILS_VERSION = 1; // Which set of details a record carries

const files = {
  picks: path.join(DATA_DIR, 'picks.jsonl'),
  grades: path.join(DATA_DIR, 'grades.jsonl'),
  closes: path.join(DATA_DIR, 'closes.jsonl'),
  updates: path.join(DATA_DIR, 'updates.jsonl'),
  messages: path.join(DATA_DIR, 'messages.jsonl'), // The good-pick posts, so they can be edited. The newest line for a message counts
  state: path.join(DATA_DIR, 'state.json'),
  context: path.join(DATA_DIR, 'context'),
  lines: path.join(DATA_DIR, '..', 'lines'),
};

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; } // A half-written last line from a crash is skipped
  });
}

function appendJsonl(file, records) {
  if (!records.length) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, records.map(record => `${JSON.stringify(record)}\n`).join(''));
}

function readState() {
  try { return JSON.parse(fs.readFileSync(files.state, 'utf8')); } catch { return {}; }
}

function writeState(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temporary = `${files.state}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(state));
  fs.renameSync(temporary, files.state);
}

const hourIn = (time, zone) => Number(new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', hourCycle: 'h23' }).format(time));
const pacificDay = time => new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(time);
const utcDay = time => new Date(time).toISOString().slice(0, 10); // PropLine's allowance resets at midnight UTC

/** Whether to spend a request now. A look before a tip is allowed at any hour, but it keeps every other limit. */
function shouldPull(state, now, { beforeTip = false } = {}) {
  const hour = hourIn(now, ZONE);
  if (!beforeTip && (hour < FIRST_HOUR || hour > LAST_HOUR)) return { pull: false, why: 'outside game hours' };
  if (state.noGamesLeft === pacificDay(now)) return { pull: false, why: 'no games left today' };
  if (state.remainingDay === utcDay(now) && state.remaining !== null && state.remaining <= MIN_LEFT) {
    return { pull: false, low: true, why: `only ${state.remaining} PropLine requests left today` };
  }
  return { pull: true };
}

function runPython(script, input, { python = process.env.PYTHON_BIN || 'python', pick = result => result } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, [path.join(BASE_DIR, 'src', 'py', script)], { cwd: path.join(BASE_DIR, 'src', 'py'), env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
    let output = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${script} timed out`)); }, GRADE_TIMEOUT_MS);
    child.stdout.on('data', data => { output += data; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const result = JSON.parse(output);
        if (result.success) resolve(pick(result)); else reject(new Error(result.error));
      } catch { reject(new Error(`${script} failed with no result`)); }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

const runGrader = picks => runPython('grade_picks.py', picks, { pick: result => result.grades });
const runContext = day => runPython('pick_context.py', { day }, { pick: result => result.context });

const round = (value, places = 4) => (Number.isFinite(value) ? Math.round(value * 10 ** places) / 10 ** places : null);
const sideOf = (side, chance) => (chance === null ? null : side === 'More' ? chance : 1 - chance);

/** The closing look for one record: where PrizePicks and the books stood just before tip, and whether the books moved toward our side. */
function closeOf(record, look, time) {
  if (!look) return { id: record.id, closedAt: new Date(time).toISOString(), missing: true };
  const sideChance = sideOf(record.side, look.atPickLine.chance);
  const toward = record.side === 'More' ? 1 : -1;
  return {
    id: record.id, closedAt: new Date(time).toISOString(), minutesToTip: look.minutesToTip,
    prizepicksLine: look.prizepicksLine, prizepicksMoved: look.prizepicksLine !== record.line,
    booksLine: look.booksLine, mainBooks: look.mainBooks,
    sideChance: round(sideChance), priceBooks: look.atPickLine.priceBooks,
    sideChanceAtNewLine: look.atCurrentLine ? round(sideOf(record.side, look.atCurrentLine.chance)) : null,
    clv: {
      chance: sideChance === null || record.sideChance === null ? null : round(sideChance - record.sideChance),
      line: look.booksLine === null || record.booksLine === null ? null : round((look.booksLine - record.booksLine) * toward, 2),
    },
  };
}

/** Tip times still ahead that no check has covered yet. */
function openTips(state, time) {
  const last = Date.parse(state.lastPull);
  return (state.tips || []).map(tip => Date.parse(tip)).filter(tip => tip > time && !(last >= tip - TIP_COVERED_MINUTES * 60000));
}

/** Whether a :05 or :35 check will already land shortly before this tip. */
function regularBefore(tip) {
  for (let minutes = TIP_COVERED_MINUTES; minutes >= Math.min(...TIP_LOOK_MINUTES); minutes -= 1) {
    const at = new Date(tip - minutes * 60000);
    const hour = hourIn(at.getTime(), ZONE);
    if (PULL_MINUTES.includes(at.getUTCMinutes()) && hour >= FIRST_HOUR && hour <= LAST_HOUR) return true;
  }
  return false;
}

/** When each open tip time should be looked at: 10 minutes before unless a check is already planned, then 5 minutes before if that one never came. */
function tipLooks(state, time) {
  const planned = Object.values(state.pending || {});
  return openTips(state, time).flatMap(tip => {
    const covered = regularBefore(tip) || planned.some(p => Date.parse(p.tip) === tip && Date.parse(p.closeAt) > time);
    return TIP_LOOK_MINUTES.slice(covered ? 1 : 0).map(minutes => tip - minutes * 60000);
  });
}

/** When the next closing pull is due, or null. */
function nextClose(state, time) {
  const due = [...Object.values(state.pending || {}).map(p => Date.parse(p.closeAt)), ...tipLooks(state, time)].filter(at => Number.isFinite(at) && at > time);
  return due.length ? Math.min(...due) : null;
}

/** The next :05 or :35. */
function nextRegular(time) {
  const next = new Date(time);
  next.setUTCSeconds(0, 0);
  const minute = PULL_MINUTES.find(m => m > next.getUTCMinutes());
  if (minute === undefined) next.setUTCHours(next.getUTCHours() + 1, PULL_MINUTES[0]);
  else next.setUTCMinutes(minute);
  return next.getTime();
}

/** The next check: at :05 or :35, or a look before a tip when that comes first. */
function nextRun(state, time) {
  const next = nextRegular(time);
  const closing = nextClose(state, time);
  const regular = closing === null || next <= closing;
  return { at: regular ? next : closing, regular };
}

/** Unlocked games no :05 or :35 check has worked for since they came into range, and that start before the next one. */
function missedGames(events, state, time) {
  return new Set(events.filter(event => {
    const tip = Date.parse(event.commence_time);
    return !event.live && !state.lockedEvents?.includes(String(event.id)) && tip > time && tip <= nextRegular(time) && !(Date.parse(state.lastRegular) >= tip - RULES.lockMinutes * 60000);
  }).map(event => String(event.id)));
}

function createPicksService({
  key = process.env.PROPLINE_API_KEY, posts = null, log = console.log, now = () => Date.now(),
  fetchLinesImpl = fetchLines, fetchLineupsImpl = fetchLineups, fetchInjuriesImpl = fetchInjuries,
  grade = runGrader, context = runContext, lineArchive = null,
} = {}) {
  let busy = false;
  const contexts = new Map();

  async function contextFor(day) {
    if (contexts.has(day)) return contexts.get(day);
    const file = path.join(files.context, `${day}.json`);
    try { contexts.set(day, JSON.parse(fs.readFileSync(file, 'utf8'))); return contexts.get(day); } catch { /* Not saved yet */ }
    try {
      const found = await context(day);
      fs.mkdirSync(files.context, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(found));
      contexts.set(day, found);
      return found;
    } catch (error) {
      log(`[picks] NBA.com facts for ${day} failed; the picks are saved without minutes and back-to-backs: ${error.message}`);
      return null;
    }
  }

  /** One extra request, only while enough are left for the props board. Returns null when skipped or failed. */
  async function extra(name, fetchImpl, state, time) {
    if (state.remaining !== null && state.remaining !== undefined && state.remaining <= MIN_LEFT) return null;
    try {
      const { data, remaining } = await fetchImpl({ key });
      if (remaining !== null) Object.assign(state, { remaining, remainingDay: utcDay(time) });
      return data;
    } catch (error) {
      log(`[picks] ${name} failed; the picks are saved without it: ${error.message}`);
      return null;
    }
  }

  /** Saves the closing look for locked games that start soon. */
  function close(events, time, state, saved) {
    const pending = state.pending || {};
    const closed = new Set(readJsonl(files.closes).map(c => c.id));
    const closes = [];
    for (const [eventId, { tip, closeAt }] of Object.entries(pending)) {
      if (Date.parse(tip) <= time) { delete pending[eventId]; continue; } // Missed: no closing look for this game
      if (time < Date.parse(closeAt) - CLOSE_AFTER_LOCK_MINUTES * 60000) continue;
      for (const record of saved.filter(r => r.eventId === eventId && !closed.has(r.id))) closes.push(closeOf(record, lookAt(events, record, time), time));
      delete pending[eventId];
    }
    appendJsonl(files.closes, closes);
    state.pending = pending;
    return closes.length;
  }

  /** Posts an update for good picks that turned bad. Any check can find one; none makes a request for it. A failed post is tried again at the next check. */
  async function updateGood(events, time, saved) {
    try {
      const updates = findUpdates(saved, events, time, readJsonl(files.updates));
      if (!updates.length) return;
      if (posts) await posts.updates(updates);
      appendJsonl(files.updates, updates.map(({ record, ...rest }) => ({ id: record.id, at: new Date(time).toISOString(), ...rest })));
      log(`[picks] ${updates.length} good picks turned bad: ${updates.map(u => `${u.record.player} (${u.why})`).join(', ')}.`);
    } catch (error) {
      log(`[picks] Good pick updates failed, will try again: ${error.message}`);
    }
  }

  /** Crosses out flagged picks in the posts they first went out in. An edit that fails is tried again at the next check. */
  async function markPosts(time, saved) {
    if (!posts) return;
    try {
      const open = new Map(saved.filter(r => r.kind === 'good' && Date.parse(r.tip) > time).map(r => [r.id, r]));
      const flags = readJsonl(files.updates).filter(u => open.has(u.id));
      if (!flags.length) return;
      for (const post of new Map(readJsonl(files.messages).map(m => [m.message, m])).values()) {
        const embed = flags.filter(u => post.picks.includes(u.id)).reduce((e, u) => markEmbed(e, open.get(u.id), u.why), post.embed);
        if (embed.description === post.embed.description) continue;
        await posts.edit({ ...post, embed });
        appendJsonl(files.messages, [{ ...post, embed }]);
      }
    } catch (error) {
      log(`[picks] Marking a post failed, will try again: ${error.message}`);
    }
  }

  /** Extra numbers to keep on the books' alternate ladders, so the closing look can price the pick's own line. */
  function closingNumbers(state, saved) {
    const numbers = new Map();
    for (const record of saved.filter(r => state.pending?.[r.eventId])) {
      const id = `nba:${record.playerId}|${MARKET_OF[record.stat]}`;
      if (!numbers.has(id)) numbers.set(id, new Set());
      numbers.get(id).add(record.line);
    }
    return numbers;
  }

  async function pull(time, state, { regular = true, tipLook = false } = {}) {
    const decision = shouldPull(state, time, { beforeTip: tipLook });
    if (!decision.pull) {
      if (decision.low) log(`[picks] Check skipped: ${decision.why}.`);
      return { skipped: decision.why };
    }
    const saved = readJsonl(files.picks);
    const archive = lineArchive?.begin(time);
    let lines;
    try {
      lines = await fetchLinesImpl({ key, alsoAt: closingNumbers(state, saved), onGame: archive?.add });
    } catch (error) {
      if (error.status === 429) Object.assign(state, { remaining: 0, remainingDay: utcDay(time) });
      log(`[picks] Lines failed: ${error.message}`);
      return { error: error.message };
    }
    archive?.finish(); // The full response arrived
    Object.assign(state, { remaining: lines.remaining, remainingDay: utcDay(time), lastPull: new Date(time).toISOString() });
    const missed = regular ? new Set() : missedGames(lines.events, state, time);
    const choosing = regular || missed.size > 0;
    if (regular) state.lastRegular = state.lastPull;
    // Known a day and a half ahead, so an early game tomorrow has its look planned tonight
    // Only while lines are being saved: without that, an extra look would be a wasted request
    state.tips = !lineArchive ? [] : [...new Set(lines.events.filter(event => !event.live).map(event => Date.parse(event.commence_time)))]
      .filter(tip => tip > time && tip - time < 36 * 3600000).sort((a, b) => a - b).map(tip => new Date(tip).toISOString());
    await updateGood(lines.events, time, saved);
    await markPosts(time, saved);
    // A look made only for another tip time leaves a locked game's closing look to its own time
    const closingDue = !tipLook || Object.values(state.pending || {}).some(p => Date.parse(p.closeAt) <= time + 1000);
    const closed = closingDue ? close(lines.events, time, state, saved) : 0;
    if (!closingDue && !choosing) {
      log(`[picks] Lines saved before tip. ${lines.remaining ?? '?'} requests left today.`);
      return { closed, saved: true };
    }
    if (!choosing) {
      log(`[picks] Closing look saved for ${closed} locked lines. ${lines.remaining ?? '?'} requests left today.`);
      return { closed };
    }
    const props = readLines(lines.events, time);
    const today = pacificDay(time);
    // Games, not lines: early in the day a game can be listed before PrizePicks posts its lines.
    const later = lines.events.filter(event => !event.live && Date.parse(event.commence_time) > time);
    if (!later.some(event => pacificDay(Date.parse(event.commence_time)) === today)) state.noGamesLeft = today;

    const { events, records: found, tests: extras } = lockGames(regular ? props : props.filter(p => missed.has(p.eventId)), { now: time, locked: new Set(state.lockedEvents || []) });
    const known = new Set(saved.map(record => record.id));
    const records = found.filter(record => !known.has(record.id)); // After a crash between saving picks and saving state
    const tests = extras.filter(record => !known.has(record.id)); // Saved and graded, never posted
    // Good picks: today's games only, never a player already posted today, and never an extra PropLine request.
    const posted = [...saved, ...records].filter(r => r.kind === 'pick' || r.kind === 'good');
    const good = goodPicks(props.filter(p => pacificDay(Date.parse(p.tip)) === today), {
      now: time, taken: new Set(posted.map(r => `${r.day}|${r.playerId}`)),
    }).filter(record => !known.has(record.id));
    const saving = [...records, ...good, ...tests];
    if (saving.length) {
      // Details are saved beside each record. They are read after the picks are chosen and never change them.
      const lineups = records.length ? await extra('Lineups', fetchLineupsImpl, state, time) : null;
      const injuries = records.length ? await extra('Injuries', fetchInjuriesImpl, state, time) : null;
      const byEvent = new Map(lines.events.map(event => [String(event.id), event]));
      const facts = new Map();
      for (const day of new Set(saving.map(r => r.day))) facts.set(day, await contextFor(day));
      const count = (eventId, kind) => records.filter(r => r.eventId === eventId && (!kind || r.kind === kind)).length;
      for (const record of saving) {
        const event = byEvent.get(record.eventId);
        record.details = describe(record, {
          event, game: event ? readGame(event) : null, lineups, injuries, context: facts.get(record.day),
          sameGame: record.kind === 'good' || record.kind === 'test' ? null : { picks: count(record.eventId, 'pick'), gaps: count(record.eventId) },
        });
        record.detailsVersion = DETAILS_VERSION;
        delete record.extra;
      }
      state.pending = state.pending || {};
      for (const record of saving) {
        const tip = Date.parse(record.tip);
        const closeAt = Math.max(tip - CLOSE_BEFORE_MINUTES * 60000, time + CLOSE_AFTER_LOCK_MINUTES * 60000);
        if (closeAt < tip) state.pending[record.eventId] = { tip: record.tip, closeAt: new Date(closeAt).toISOString() };
      }
    }
    appendJsonl(files.picks, saving);
    // Only the last day of games is kept, so this list stays short.
    state.lockedEvents = [...new Set([...(state.lockedEvents || []), ...events])].slice(-60);
    const picks = records.filter(record => record.kind === 'pick');
    log(`[picks] ${props.length} lines, ${records.length} gaps locked, ${picks.length} best picks, ${good.length} good picks${tests.length ? `, ${tests.length} private test picks` : ''}${closed ? `, ${closed} closing looks` : ''}. ${state.remaining ?? '?'} requests left today.`);
    if (posts && (picks.length || good.length)) {
      const grades = new Map(readJsonl(files.grades).map(g => [g.id, g]));
      const early = new Map(saved.filter(r => r.kind === 'good' && pacificDay(Date.parse(r.tip)) === today).map(r => [r.playerId, r]));
      for (const [tier, kind, chosen] of [['best', 'pick', picks], ['good', 'good', good]]) {
        if (!chosen.length) continue;
        try {
          await posts.picks(tier, chosen, tally(saved.filter(r => r.kind === kind), grades), early, sent => { if (kind === 'good') appendJsonl(files.messages, [sent]); });
        } catch (error) {
          log(`[picks] Posting failed. The ${tier} picks are still saved: ${error.message}`);
        }
      }
    }
    return { props: props.length, locked: records.length, picks, good, tests, closed };
  }

  async function gradeDue(time) {
    const newest = new Map(readJsonl(files.grades).map(g => [g.id, g]));
    // Losing More picks graded before the early-exit rule get one more look. The old grade line stays in the file.
    const recheck = r => r.side === 'More' && newest.get(r.id).result === 'loss' && (newest.get(r.id).version || 1) < GRADE_VERSION;
    const due = readJsonl(files.picks).filter(r => (!newest.has(r.id) || recheck(r)) && time - Date.parse(r.tip) >= 4 * 3600000);
    if (!due.length) return [];
    try {
      const grades = await grade(due.map(({ id, day, playerId, stat, line, side, tip, details }) => ({ id, day, playerId, stat, line, side, tip, team: details?.game?.team || null })));
      appendJsonl(files.grades, grades);
      if (grades.length) log(`[picks] Graded ${grades.length}.`);
      return grades;
    } catch (error) {
      log(`[picks] Grading failed, will try again: ${error.message}`);
      return [];
    }
  }

  /**
   * One recap per game day, once no more picks can come and every pick is graded, or by 9 a.m. the next morning with the rest marked open.
   * A failed post is tried again at the next run.
   */
  async function recapDue(time, state) {
    if (!posts) return null;
    const mine = readJsonl(files.picks).filter(r => r.kind === 'pick' || r.kind === 'good');
    const grades = new Map(readJsonl(files.grades).map(g => [g.id, g]));
    const closes = new Map(readJsonl(files.closes).map(c => [c.id, c]));
    const statusOf = r => tipStatus(r, closes.get(r.id));
    const today = pacificDay(time);
    const recent = pacificDay(time - 36 * 3600000); // Never recap old days after an outage
    const days = [...new Set(mine.map(r => pacificDay(Date.parse(r.tip))))].filter(d => d >= recent && d <= today && d > (state.lastRecap || '')).sort();
    for (const day of days) {
      const rows = mine.filter(r => pacificDay(Date.parse(r.tip)) === day);
      const over = day < today || state.noGamesLeft === day;
      const late = day < today && hourIn(time, ZONE) >= RECAP_BY_HOUR;
      if (!over || !(late || rows.every(r => grades.has(r.id)))) continue;
      const tiers = [['Best picks', 'pick'], ['Good picks', 'good']].map(([name, kind]) => {
        const chosen = rows.filter(r => r.kind === kind);
        return { name, rows: chosen.map(pick => ({ pick, grade: grades.get(pick.id) || null, atTip: { status: statusOf(pick), chance: closes.get(pick.id)?.sideChance ?? null } })), day: tally(chosen, grades) };
      });
      const best = mine.filter(r => r.kind === 'pick');
      const good = mine.filter(r => r.kind === 'good');
      const bet = r => [r.day, r.player, r.stat, r.side, r.line].join('|');
      const bestBets = new Set(best.map(bet));
      const both = [...best, ...good.filter(r => !bestBets.has(bet(r)))]; // The same bet counts once
      const totals = [['Best picks', best], ['Good picks', good], ['Both together', both]]
        .map(([name, list]) => ({ name, posted: list.length, all: tally(list, grades) }));
      try {
        const atTip = Object.keys(TIP_STATUS).map(status => {
          const list = both.filter(r => statusOf(r) === status);
          return { status, day: tally(list.filter(r => pacificDay(Date.parse(r.tip)) === day), grades), all: tally(list, grades) };
        });
        await posts.recap(day, tiers, totals, atTip);
        state.lastRecap = day;
        log(`[picks] Recap posted for ${day}.`);
      } catch (error) {
        log(`[picks] Recap failed, will try again: ${error.message}`);
        return null;
      }
    }
    return state.lastRecap || null;
  }

  /** A regular pull locks, saves closing looks and grades. A closing pull saves closing looks and the lines, and makes picks only if the regular one was missed. */
  async function tick({ regular = true } = {}) {
    if (busy) return null;
    busy = true;
    try {
      const time = now();
      const state = readState();
      const tipLook = !regular && openTips(state, time).some(tip => tip - time <= TIP_COVERED_MINUTES * 60000);
      if (!regular && !tipLook && !Object.keys(state.pending || {}).length) return { skipped: 'no closing look waiting' };
      const result = await pull(time, state, { regular, tipLook });
      writeState(state);
      if (regular) {
        await gradeDue(time);
        await recapDue(time, state);
        writeState(state);
      }
      return result;
    } finally {
      busy = false;
    }
  }

  /** Runs at :05 and :35 past each hour, and about 10 minutes before each tip time. */
  function start() {
    const schedule = () => {
      const time = now();
      const { at, regular } = nextRun(readState(), time);
      setTimeout(() => { tick({ regular }).catch(error => log(`[picks] ${error.message}`)).finally(schedule); }, Math.max(at - time, 1000)).unref?.();
    };
    schedule();
    log(`[picks] Lines every 30 minutes, ${FIRST_HOUR} a.m. to ${LAST_HOUR - 12}:35 p.m. Pacific, and about 10 minutes before each tip. Posting is ${posts ? 'on' : 'off'}.`);
  }

  return { tick, start, pull, gradeDue, recapDue };
}

module.exports = { DATA_DIR, closeOf, createPicksService, files, nextClose, nextRun, readJsonl, shouldPull };
