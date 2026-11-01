const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough, Writable } = require('node:stream');
const { spawnSync } = require('node:child_process');
const dotenv = require('dotenv');
const { normalizeCookie, replacementEnvironment, updateSession, hiddenInput } = require('../src/js/update_session');

test('cookie update handles the actual spaced declaration and preserves unrelated settings', () => {
  const original = '# config\r\nDISCORD_TOKEN=unchanged\r\nPRIZEPICKS_COOKIE = "datadome=old"\r\nPOLL_INTERVAL_MS=1800000\r\n';
  const result = replacementEnvironment(original, 'Cookie: datadome=new; cf_clearance=also-new');
  assert.equal(dotenv.parse(result).PRIZEPICKS_COOKIE, 'datadome=new; cf_clearance=also-new');
  assert.equal(dotenv.parse(result).DISCORD_TOKEN, 'unchanged');
  assert.ok(result.startsWith('# config\r\nDISCORD_TOKEN=unchanged\r\n'));
  assert.ok(result.endsWith('POLL_INTERVAL_MS=1800000\r\n'));
});

test('cookie quoting round-trips hashes, quotes and literal backslash sequences', () => {
  for (const cookie of ['datadome=a#b', 'datadome=a"b', "datadome=a'b", 'datadome=a\\nb', "datadome=a'b\"c"]) {
    assert.equal(dotenv.parse(replacementEnvironment('OTHER=yes\n', cookie)).PRIZEPICKS_COOKIE, cookie);
  }
});

test('invalid, multiline, oversized or unrelated input is rejected without echoing values', () => {
  for (const input of ['', 'private-password', 'datadome=secret\r\nInjected=yes', 'datadome=\0secret', 'datadome=', 'other=secret', `datadome=${'x'.repeat(33000)}`]) {
    assert.throws(() => normalizeCookie(input), error => !error.message.includes(input || 'never-match') && !error.message.includes('private-password'));
  }
});

test('duplicate or multiline declarations require manual review', () => {
  assert.throws(() => replacementEnvironment('PRIZEPICKS_COOKIE=datadome=one\nPRIZEPICKS_COOKIE=datadome=two\n', 'datadome=new'), /Multiple/);
  assert.throws(() => replacementEnvironment('PRIZEPICKS_COOKIE="\ndatadome=old\n"\n', 'datadome=new'), /multiline/);
});

test('atomic update keeps an exact private backup and preserves files on validation failure', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-session-'));
  try {
    const file = path.join(directory, '.env');
    const original = 'DISCORD_TOKEN=untouched\nPRIZEPICKS_COOKIE = "datadome=old"\n';
    fs.writeFileSync(file, original);
    assert.throws(() => updateSession(file, 'not-a-cookie'));
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.equal(fs.existsSync(path.join(directory, 'data')), false);
    const result = updateSession(file, 'datadome=new');
    assert.equal(fs.readFileSync(result.backup, 'utf8'), original);
    assert.equal(dotenv.parse(fs.readFileSync(file)).PRIZEPICKS_COOKIE, 'datadome=new');
    assert.equal(dotenv.parse(fs.readFileSync(file)).DISCORD_TOKEN, 'untouched');
    assert.equal(fs.readdirSync(directory).some(name => name.endsWith('.tmp')), false);
    assert.equal(updateSession(file, 'datadome=new').changed, false);
  } finally {
    assert.ok(path.resolve(directory).startsWith(`${path.resolve(os.tmpdir())}${path.sep}`));
    assert.ok(path.basename(directory).startsWith('pp-session-'));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('hidden terminal input accepts a cookie without echoing its content', async () => {
  const input = new PassThrough(); input.isTTY = true;
  let displayed = '';
  const output = new Writable({ write(chunk, _encoding, done) { displayed += chunk.toString(); done(); } });
  const pending = hiddenInput({ input, output });
  input.write('datadome=synthetic-secret\r');
  assert.equal(await pending, 'datadome=synthetic-secret');
  assert.doesNotMatch(displayed, /synthetic-secret|datadome=/);
  input.end();
});

test('hidden input cancellation and noninteractive input do not produce a cookie', async () => {
  await assert.rejects(hiddenInput({ input: new PassThrough(), output: new PassThrough() }), /interactively/);
  const input = new PassThrough(); input.isTTY = true;
  const pending = hiddenInput({ input, output: new PassThrough() });
  input.write('\x03');
  await assert.rejects(pending, /cancelled/); input.end();
});

test('CLI rejects cookie arguments without printing them or changing the real environment', () => {
  const root = path.resolve(__dirname, '..');
  const file = path.join(root, '.env');
  const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
  const result = spawnSync(process.execPath, ['src/js/update_session.js', 'synthetic-secret'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 1); assert.doesNotMatch(result.stdout + result.stderr, /synthetic-secret/);
  assert.deepEqual(fs.existsSync(file) ? fs.readFileSync(file) : null, before);
});
