// Every 30 minutes on game days: get the lines, lock picks for games about to start, post them if allowed, and grade finished ones.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { EmbedBuilder } = require('discord.js');
const { fetchLines, readLines } = require('./propline');
const { RULES, gameDay, lockGames, tally } = require('./picks');

const BASE_DIR = path.resolve(__dirname, '..', '..');
const DATA_DIR = path.resolve(BASE_DIR, process.env.DATA_DIR || 'data/active', 'picks');
const ZONE = 'America/Los_Angeles';
const FIRST_HOUR = 7; // Pacific. Lines are up by then, and the earliest games start around 9 a.m.
const LAST_HOUR = 20; // The last games start around 7:30 p.m.
const PULL_MINUTES = [5, 35]; // Away from the top of the hour, when servers are busiest
const MIN_LEFT = Number.parseInt(process.env.PROPLINE_MIN_LEFT, 10) || 300; // The props board keeps going down to 250
const GRADE_TIMEOUT_MS = 180000;

const files = {
  picks: path.join(DATA_DIR, 'picks.jsonl'),
  grades: path.join(DATA_DIR, 'grades.jsonl'),
  state: path.join(DATA_DIR, 'state.json'),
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

/** Whether to spend a request now. */
function shouldPull(state, now) {
  const hour = hourIn(now, ZONE);
  if (hour < FIRST_HOUR || hour > LAST_HOUR) return { pull: false, why: 'outside game hours' };
  if (state.noGamesLeft === pacificDay(now)) return { pull: false, why: 'no games left today' };
  if (state.remainingDay === utcDay(now) && state.remaining !== null && state.remaining <= MIN_LEFT) {
    return { pull: false, why: `only ${state.remaining} PropLine requests left today` };
  }
  return { pull: true };
}

function runGrader(picks, { python = process.env.PYTHON_BIN || 'python' } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, [path.join(BASE_DIR, 'src', 'py', 'grade_picks.py')], { cwd: path.join(BASE_DIR, 'src', 'py'), env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
    let output = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('Grading timed out')); }, GRADE_TIMEOUT_MS);
    child.stdout.on('data', data => { output += data; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const result = JSON.parse(output);
        if (result.success) resolve(result.grades); else reject(new Error(result.error));
      } catch { reject(new Error('Grading failed with no result')); }
    });
    child.stdin.end(JSON.stringify(picks));
  });
}

const percent = value => `${Math.round(value * 100)}%`;

function buildPicksEmbed(picks, record) {
  const lines = picks.map(pick => `**${pick.player}** ${pick.stat} **${pick.side} ${pick.line}**\n`
    + `Books' line ${pick.booksLine} (${pick.mainBooks} books). Books give ${pick.side} ${percent(pick.sideChance)} at ${pick.line}.`);
  const tip = new Date(picks[0].tip).toLocaleTimeString('en-US', { timeZone: ZONE, hour: 'numeric', minute: '2-digit' });
  return new EmbedBuilder()
    .setColor(0x338ced)
    .setTitle(`Experimental picks: ${tip} PT games`)
    .setDescription(lines.join('\n\n'))
    .setFooter({ text: `Record so far: ${record.win}-${record.loss}. Experimental, not betting advice.` });
}

function createPicksService({ key = process.env.PROPLINE_API_KEY, post = null, log = console.log, now = () => Date.now(), fetchLinesImpl = fetchLines, grade = runGrader } = {}) {
  let busy = false;

  async function pull(time, state) {
    const decision = shouldPull(state, time);
    if (!decision.pull) return { skipped: decision.why };
    let lines;
    try {
      lines = await fetchLinesImpl({ key });
    } catch (error) {
      if (error.status === 429) Object.assign(state, { remaining: 0, remainingDay: utcDay(time) });
      log(`[picks] Lines failed: ${error.message}`);
      return { error: error.message };
    }
    Object.assign(state, { remaining: lines.remaining, remainingDay: utcDay(time), lastPull: new Date(time).toISOString() });
    const props = readLines(lines.events, time);
    const today = pacificDay(time);
    // Games, not lines: early in the day a game can be listed before PrizePicks posts its lines.
    const later = lines.events.filter(event => !event.live && Date.parse(event.commence_time) > time);
    if (!later.some(event => pacificDay(Date.parse(event.commence_time)) === today)) state.noGamesLeft = today;

    const saved = readJsonl(files.picks);
    const pickedToday = new Map();
    for (const record of saved) if (record.kind === 'pick') pickedToday.set(record.day, (pickedToday.get(record.day) || 0) + 1);
    const { events, records: found } = lockGames(props, { now: time, locked: new Set(state.lockedEvents || []), pickedToday });
    const known = new Set(saved.map(record => record.id));
    const records = found.filter(record => !known.has(record.id)); // After a crash between saving picks and saving state
    appendJsonl(files.picks, records);
    // Only the last day of games is kept, so this list stays short.
    state.lockedEvents = [...new Set([...(state.lockedEvents || []), ...events])].slice(-60);
    const picks = records.filter(record => record.kind === 'pick');
    log(`[picks] ${props.length} lines, ${records.length} gaps locked, ${picks.length} picks. ${lines.remaining ?? '?'} requests left today.`);
    if (picks.length && post) {
      const grades = new Map(readJsonl(files.grades).map(g => [g.id, g]));
      try {
        await post(picks, tally(saved.filter(r => r.kind === 'pick'), grades));
      } catch (error) {
        log(`[picks] Posting failed. The picks are still saved: ${error.message}`);
      }
    }
    return { props: props.length, locked: records.length, picks };
  }

  async function gradeDue(time) {
    const graded = new Set(readJsonl(files.grades).map(g => g.id));
    const due = readJsonl(files.picks).filter(r => !graded.has(r.id) && time - Date.parse(r.tip) >= 4 * 3600000);
    if (!due.length) return [];
    try {
      const grades = await grade(due.map(({ id, day, playerId, stat, line, side, tip }) => ({ id, day, playerId, stat, line, side, tip })));
      appendJsonl(files.grades, grades);
      if (grades.length) log(`[picks] Graded ${grades.length}.`);
      return grades;
    } catch (error) {
      log(`[picks] Grading failed, will try again: ${error.message}`);
      return [];
    }
  }

  async function tick() {
    if (busy) return null;
    busy = true;
    try {
      const time = now();
      const state = readState();
      const result = await pull(time, state);
      writeState(state);
      await gradeDue(time);
      return result;
    } finally {
      busy = false;
    }
  }

  /** Runs at :05 and :35 past each hour. */
  function start() {
    const schedule = () => {
      const time = new Date(now());
      const next = new Date(time);
      next.setUTCSeconds(0, 0);
      const minute = PULL_MINUTES.find(m => m > time.getUTCMinutes());
      if (minute === undefined) next.setUTCHours(next.getUTCHours() + 1, PULL_MINUTES[0]);
      else next.setUTCMinutes(minute);
      setTimeout(() => { tick().catch(error => log(`[picks] ${error.message}`)).finally(schedule); }, next - time).unref?.();
    };
    schedule();
    log(`[picks] Lines every 30 minutes, ${FIRST_HOUR} a.m. to ${LAST_HOUR - 12}:35 p.m. Pacific. Posting is ${post ? 'on' : 'off'}.`);
  }

  return { tick, start, pull, gradeDue };
}

module.exports = { DATA_DIR, buildPicksEmbed, createPicksService, files, readJsonl, shouldPull };
