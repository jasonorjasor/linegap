const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { build, inMemory, query } = require('../src/js/picks_db');
const { createResultsCommand } = require('../src/js/results_command');
const { html, summarize, text, writeResults } = require('../src/js/picks_results');

const pick = (id, more = {}) => ({ id, kind: 'pick', rules: '2026-12-22', day: '2026-12-21', tip: '2026-12-22T00:30:00Z', player: `Player ${id}`, stat: 'Points', side: 'More', line: 10, booksLine: 11, mainBooks: 3, sideChance: 0.55, ...more });
const DATA = {
  picks: [pick('a'), pick('b', { kind: 'good', rules: undefined }), pick('c')],
  grades: [{ id: 'a', result: 'loss', version: 1 }, { id: 'b', result: 'win' }, { id: 'a', result: 'void', reason: 'left_first_half', version: 2 }],
  closes: [{ id: 'a', clv: { chance: 0.02 }, prizepicksMoved: true }, { id: 'b', missing: true }],
};
const all = (db, sql) => db.prepare(sql).all().map(row => ({ ...row }));

function folder(data = DATA) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'linegap-db-'));
  const files = {};
  for (const [name, rows] of Object.entries(data)) {
    files[name] = path.join(directory, `${name}.jsonl`);
    fs.writeFileSync(files[name], rows.map(row => `${JSON.stringify(row)}\n`).join(''));
  }
  return { files, database: path.join(directory, 'picks.sqlite3') };
}

test('the newest grade counts, and every older grade is kept', () => {
  const db = inMemory(DATA);
  assert.deepEqual(all(db, 'SELECT id, result FROM pick_results ORDER BY id'), [{ id: 'a', result: 'void' }, { id: 'b', result: 'win' }, { id: 'c', result: 'open' }]);
  assert.deepEqual(all(db, "SELECT result FROM grades WHERE pick_id = 'a' ORDER BY seq").map(row => row.result), ['loss', 'void']);
  assert.deepEqual(all(db, 'SELECT pick_id FROM regraded_picks'), [{ pick_id: 'a' }]);
  db.close();
});

test('labels handle missing details, missing closing looks and Eastern tip times', () => {
  const db = inMemory(DATA);
  assert.deepEqual(all(db, 'SELECT rules, by_tip_time, by_lineup, by_gap, by_closing_value, by_prizepicks_move, by_started FROM pick_labels ORDER BY id').slice(0, 2), [
    { rules: '2026-12-22', by_tip_time: '7 to 8:59 p.m.', by_lineup: 'no details saved', by_gap: '10 to 20%', by_closing_value: 'moved toward our side', by_prizepicks_move: 'yes', by_started: 'unknown' },
    { rules: '2026-12-20', by_tip_time: '7 to 8:59 p.m.', by_lineup: 'no details saved', by_gap: '10 to 20%', by_closing_value: 'no closing look', by_prizepicks_move: 'no closing look', by_started: 'unknown' },
  ]);
  db.close();
});

test('rebuilding picks up new lines, skips a half-written one and never changes the saved files', () => {
  const { files } = folder();
  build(files).close();
  fs.appendFileSync(files.grades, '{"id":"c","result":"win"}\n{"id":"b","res');
  const before = fs.readFileSync(files.grades, 'utf8');
  assert.deepEqual(query(files, "SELECT COUNT(*) AS n FROM pick_results WHERE result = 'win'"), [{ n: 2 }]);
  assert.equal(fs.readFileSync(files.grades, 'utf8'), before);
});

test('a damaged database is made again, and a bad record keeps the last good copy', () => {
  const { files, database } = folder();
  fs.writeFileSync(database, 'this is not a database, and it is long enough to be read as a broken header'.repeat(10));
  assert.equal(query(files, 'SELECT COUNT(*) AS n FROM picks')[0].n, 3);
  fs.appendFileSync(files.grades, '{"id":"c","result":"banana"}\n');
  assert.throws(() => build(files), /CHECK constraint/);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(database, { readOnly: true });
  assert.equal(all(db, 'SELECT COUNT(*) AS n FROM picks')[0].n, 3);
  db.close();
});

test('typed queries can read but never write', () => {
  const { files } = folder();
  assert.throws(() => query(files, 'DELETE FROM picks'), /readonly/);
  assert.equal(query(files, 'SELECT COUNT(*) AS n FROM picks')[0].n, 3);
});

test('totals count every posted pick, and the same bet posted twice only once together', () => {
  const same = { player: 'Same Player' };
  const { totals } = summarize({
    picks: [pick('a', same), pick('b', { ...same, kind: 'good' }), pick('c', { ...same, kind: 'good', line: 9.5 }), pick('d'), pick('e', { kind: 'tracked' }), pick('f', { kind: 'test' })],
    grades: [{ id: 'a', result: 'win' }, { id: 'b', result: 'win' }, { id: 'c', result: 'loss' }, { id: 'e', result: 'win' }, { id: 'f', result: 'win' }], closes: [],
  });
  assert.deepEqual(totals.map(t => [t.name, t.posted, t.win, t.loss, t.open, t.rate]), [['Best picks', 2, 1, 0, 1, 1], ['Good picks', 2, 1, 1, 0, 0.5], ['Both together', 3, 1, 1, 1, 0.5]]);
});

test('results show which posted picks fell under the bar or had the books go against them', () => {
  const data = {
    picks: [pick('a'), pick('b', { kind: 'good' }), pick('c', { kind: 'good', player: '<Tricky>' }), pick('d'), pick('e', { kind: 'tracked' })],
    grades: ['a', 'b', 'c', 'd', 'e'].map((id, i) => ({ id, result: i % 2 ? 'win' : 'loss', actual: 9 })),
    closes: [{ id: 'a', sideChance: 0.52, booksLine: 11 }, { id: 'b', sideChance: 0.52, booksLine: 11 }, { id: 'c', sideChance: 0.46, booksLine: 9 }, { id: 'e', sideChance: 0.4, booksLine: 9 }],
  };
  const summary = summarize(data);
  assert.deepEqual(summary.atTip.groups.map(g => [g.name, g.win, g.loss]), [['Still met the bar', 0, 1], ['Under the bar', 1, 0], ['Books went against it', 0, 1], ['No price to check', 1, 0]]);
  assert.deepEqual(summary.atTip.picks.map(p => [p.id, p.before, p.after]), [['c', 0.55, 0.46], ['b', 0.55, 0.52]], 'went against first within a day');
  assert.match(text(summary), /Under the bar: 1-0/);
  const page = html(summary);
  assert.match(page, /&lt;Tricky&gt;/);
  assert.doesNotMatch(page, /Player e/, 'picks that were never posted are not listed');
});

test('the results page comes from the database, also before any pick exists', () => {
  const { files } = folder();
  const { summary, file } = writeResults(files);
  assert.deepEqual(summary, summarize(DATA));
  assert.match(fs.readFileSync(file, 'utf8'), /1 void \(1 left in the first half\)/);
  const empty = folder({ picks: [], grades: [], closes: [] });
  assert.equal(writeResults(empty.files).summary.first, null);
});

test('/results answers in private, and hides internal errors', async () => {
  for (const [files, expected] of [[folder().files, /Best picks: 0-0/], [{ picks: null }, /could not be read/]]) {
    const calls = [];
    const note = name => async value => { calls.push([name, value]); };
    await createResultsCommand({ files, log: () => {} }).execute({ deferReply: note('defer'), editReply: note('edit') });
    assert.deepEqual(calls.map(call => call[0]), ['defer', 'edit']);
    assert.equal(calls[0][1].flags, 64); // Only the person who asked sees it
    assert.match(calls[1][1].content, expected);
  }
});

test('the example queries in the guide run', () => {
  const guide = fs.readFileSync(path.join(__dirname, '..', 'docs', 'SQL_GUIDE.md'), 'utf8');
  const examples = guide.split('```sql')[1].split('```')[0].split(';').filter(sql => sql.trim());
  assert.equal(examples.length, 3);
  for (const sql of examples) assert.ok(query(folder().files, sql).length);
});
