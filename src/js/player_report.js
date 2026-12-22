// Runs the Python player report. One place for process limits, time limits and error handling.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const BASE_DIR = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(BASE_DIR, 'src', 'py', 'player_report.py');
const MATCHUP_SCRIPT = path.join(BASE_DIR, 'src', 'py', 'matchup.py');
const TIMEOUT_MS = 60000;
const REFRESH_TIMEOUT_MS = 5 * 60000;
// NBA.com is slow and shared, so requests wait in line. Small servers set PROP_WORKERS=1 to save memory.
const MAX_RUNNING = Number.parseInt(process.env.PROP_WORKERS, 10) || 2;
const MAX_WAITING = 10;

/** An error whose message is safe and useful to show in Discord. */
class UserError extends Error {}

function runPython(args, { python = process.env.PYTHON_BIN || 'python', timeoutMs = TIMEOUT_MS, script = SCRIPT } = {}) {
  return new Promise((resolve, reject) => {
    // Arguments go straight to the program, never through a shell.
    const child = spawn(python, [script, ...args], { cwd: BASE_DIR, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
    let output = '';
    let errors = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('Player report timed out')); }, timeoutMs);
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { errors += data; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', () => {
      clearTimeout(timer);
      let result;
      try { result = JSON.parse(output); } catch { reject(new Error(`Player report failed: ${errors.trim().slice(-500) || 'no output'}`)); return; }
      if (result.success) resolve(result);
      else reject(result.userError ? new UserError(result.error) : new Error(result.error));
    });
  });
}

/** Run a few jobs at a time, keep a short line, and turn the rest away. */
function createQueue({ running: maxRunning = MAX_RUNNING, waiting: maxWaiting = MAX_WAITING } = {}) {
  const waiting = [];
  let running = 0;
  const next = () => {
    if (running >= maxRunning || !waiting.length) return;
    running += 1;
    const { job, resolve, reject } = waiting.shift();
    Promise.resolve().then(job).then(resolve, reject).finally(() => { running -= 1; next(); });
  };
  return job => new Promise((resolve, reject) => {
    if (running >= maxRunning && waiting.length >= maxWaiting) { reject(new UserError('The bot is busy. Try again in a minute.')); return; }
    waiting.push({ job, resolve, reject });
    next();
  });
}

const enqueue = createQueue();

async function getReport({ player, stat, line }, { run = runPython } = {}) {
  return enqueue(async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'linegap-'));
    const chart = path.join(directory, 'report.png');
    const shots = path.join(directory, 'shots.png');
    try {
      // "--name=value" keeps typed text from being read as another option.
      const { report } = await run([`--player=${player}`, `--stat=${stat}`, `--line=${line}`, `--chart=${chart}`, `--shots=${shots}`]);
      return { report, chart: fs.readFileSync(chart), shots: fs.existsSync(shots) ? fs.readFileSync(shots) : null };
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
}

async function listPlayers({ run = runPython } = {}) {
  return (await run(['--list-players'])).players;
}

/** Load the league tables behind the matchup section. It waits in the same line, so only one Python runs on a small server. */
async function refreshMatchups({ run = runPython } = {}) {
  return (await enqueue(() => run(['--refresh'], { script: MATCHUP_SCRIPT, timeoutMs: REFRESH_TIMEOUT_MS }))).tables;
}

module.exports = { UserError, createQueue, getReport, listPlayers, refreshMatchups, runPython };
