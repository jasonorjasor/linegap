// User-driven local session refresh. Cookie input is hidden and never logged.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { Writable } = require('stream');
const dotenv = require('dotenv');

function normalizeCookie(input) {
  if (typeof input !== 'string' || /[\r\n\x00-\x1f\x7f]/.test(input) || Buffer.byteLength(input) > 32768) {
    throw new Error('Paste one Cookie request-header value, on a single line. Existing configuration was not changed.');
  }
  const cookie = input.trim().replace(/^Cookie:\s*/i, '');
  const parts = cookie.split(';').map(part => part.trim()).filter(Boolean);
  if (!parts.length || parts.some(part => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+=[\x20-\x7e]*$/.test(part))
    || !parts.some(part => /^(?:datadome|cf_clearance)=.+/i.test(part))) {
    throw new Error('The input is not a complete clearance-cookie header. Existing configuration was not changed.');
  }
  return cookie;
}

function replacementEnvironment(original, input) {
  const cookie = normalizeCookie(input);
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  const lines = original.split(/\r?\n/);
  const matches = lines.flatMap((line, i) => /^\s*(?:export\s+)?PRIZEPICKS_COOKIE\s*=/.test(line) ? [i] : []);
  if (matches.length > 1) throw new Error('Multiple cookie declarations require manual review. Configuration was not changed.');
  if (matches.length) {
    const existing = lines[matches[0]].replace(/^\s*(?:export\s+)?PRIZEPICKS_COOKIE\s*=\s*/, '');
    const quote = existing[0];
    if (["'", '"', '`'].includes(quote) && !existing.slice(1).includes(quote)) {
      throw new Error('A multiline cookie declaration requires manual review. Configuration was not changed.');
    }
  }
  const encoded = ["'", '`', '"'].filter(delimiter => !cookie.includes(delimiter))
    .map(delimiter => `${delimiter}${cookie}${delimiter}`)
    .find(value => dotenv.parse(`PRIZEPICKS_COOKIE=${value}`).PRIZEPICKS_COOKIE === cookie);
  if (!encoded) throw new Error('This cookie cannot be stored losslessly in .env. Configuration was not changed.');
  const declaration = `PRIZEPICKS_COOKIE=${encoded}`;
  if (matches.length) lines[matches[0]] = declaration;
  else {
    if (lines.at(-1) === '') lines.pop();
    lines.push(declaration, '');
  }
  const updated = lines.join(newline);
  const before = dotenv.parse(original), after = dotenv.parse(updated);
  if (after.PRIZEPICKS_COOKIE !== cookie || Object.keys(before).some(key => key !== 'PRIZEPICKS_COOKIE' && before[key] !== after[key])) {
    throw new Error('Configuration validation failed. Existing configuration was not changed.');
  }
  return updated;
}

function updateSession(envFile, input) {
  const file = path.resolve(envFile);
  if (fs.lstatSync(file).isSymbolicLink()) throw new Error('Refusing to replace a linked configuration file.');
  const original = fs.readFileSync(file, 'utf8');
  const updated = replacementEnvironment(original, input);
  if (updated === original) return { changed: false };
  const backupDir = path.join(path.dirname(file), 'data', 'active', 'session_backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const id = crypto.randomUUID();
  const backup = path.join(backupDir, `${id}.env`);
  const temp = path.join(path.dirname(file), `.env.${id}.tmp`);
  try {
    fs.writeFileSync(backup, original, { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(temp, updated, { flag: 'wx', mode: 0o600 });
    if (fs.readFileSync(file, 'utf8') !== original) throw new Error('Configuration changed during the update; retry after reviewing it.');
    fs.renameSync(temp, file);
    return { changed: true, backup };
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

async function hiddenInput({ input = process.stdin, output = process.stdout } = {}) {
  if (!input.isTTY) throw new Error('Run this command interactively. Cookies must not be passed as command arguments.');
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const reader = readline.createInterface({ input, output: muted, terminal: true, historySize: 0 });
  output.write('Paste the current Cookie request-header value (hidden), then press Enter. Ctrl+C cancels.\n');
  return new Promise((resolve, reject) => {
    let settled = false;
    reader.once('line', value => { settled = true; reader.close(); resolve(value); });
    reader.once('SIGINT', () => { reader.close(); });
    reader.once('close', () => { if (!settled) reject(new Error('Session update cancelled; configuration was not changed.')); });
  });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length) {
    console.log('Usage: npm run session:update\nHidden interactive Cookie input; backs up and changes only the local .env cookie. Sends no network requests.');
    process.exitCode = args.length === 1 && args[0] === '--help' ? 0 : 1;
    return;
  }
  const result = updateSession(path.resolve(__dirname, '../../.env'), await hiddenInput());
  console.log(result.changed ? 'Local cookie updated. A private backup is under data/active/session_backups/.' : 'Cookie configuration is unchanged.');
  if (process.env.PRIZEPICKS_COOKIE) console.log('An inherited PRIZEPICKS_COOKIE is set; it can override .env in this shell.');
  console.log('Run npm run feed:check once to test access. Restart an existing bot to load the new cookie.');
}
if (require.main === module) main().catch(error => {
  // Filesystem errors can include paths, but never print arbitrary input or secrets.
  console.error(error.code ? 'Session update could not complete; check local file access. No cookie was logged.' : error.message);
  process.exitCode = 1;
});
module.exports = { normalizeCookie, replacementEnvironment, updateSession, hiddenInput };
