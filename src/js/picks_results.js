// The record, overall and split by each detail saved with the picks. Every record ever saved is counted; nothing is dropped or regraded here.
// The counting is done in SQL, from a database built out of the saved files (picks_db.js and sql/picks_schema.sql).
const fs = require('fs');
const path = require('path');
const { GOOD_RULES, RULES } = require('./picks');
const { build, inMemory } = require('./picks_db');
const { TIP_STATUS, tipPercent } = require('./tip_status');

const ENOUGH = 100; // Below this many decided picks a group's rate says almost nothing
// PrizePicks' standard payouts, from its help center (Payouts page, last updated December 10, 2026; checked December 21, 2026).
// PrizePicks says payouts can be lower for some lineups, such as several players from the same game, so these are the best case.
const PAYOUTS = Object.freeze({
  source: 'PrizePicks help center, Payouts page (updated Dec 10, 2026)',
  power: { 2: 3, 3: 6, 4: 10, 5: 20, 6: 37.5 },
  flex: { 3: { 3: 3, 2: 1 }, 4: { 4: 6, 3: 1.5 }, 5: { 5: 10, 4: 2, 3: 0.4 }, 6: { 6: 25, 5: 2, 4: 0.4 } },
});

function choose(n, k) {
  let result = 1;
  for (let i = 1; i <= k; i += 1) result = (result * (n - k + i)) / i;
  return result;
}

/** The win rate per pick at which an entry pays back exactly what it costs, if every pick is independent. */
function breakEven(kind, size, payouts = PAYOUTS) {
  if (kind === 'power') return (1 / payouts.power[size]) ** (1 / size);
  const pays = payouts.flex[size];
  const back = p => Object.entries(pays).reduce((sum, [right, pay]) => sum + choose(size, Number(right)) * p ** right * (1 - p) ** (size - right) * pay, 0);
  let low = 0;
  let high = 1;
  for (let i = 0; i < 60; i += 1) { const mid = (low + high) / 2; if (back(mid) < 1) low = mid; else high = mid; }
  return (low + high) / 2;
}

function breakEvens(payouts = PAYOUTS) {
  return [
    ...Object.keys(payouts.power).map(n => ({ entry: `${n}-pick Power`, rate: breakEven('power', Number(n), payouts) })),
    ...Object.keys(payouts.flex).map(n => ({ entry: `${n}-pick Flex`, rate: breakEven('flex', Number(n), payouts) })),
  ].sort((a, b) => a.rate - b.rate);
}

/** A 95% range for the true win rate (Wilson). */
function range(wins, decided) {
  if (!decided) return null;
  const z = 1.96;
  const p = wins / decided;
  const centre = (p + (z * z) / (2 * decided)) / (1 + (z * z) / decided);
  const half = (z * Math.sqrt((p * (1 - p)) / decided + (z * z) / (4 * decided * decided))) / (1 + (z * z) / decided);
  return [centre - half, centre + half];
}

const VOID_REASONS = { did_not_play: 'did not play', left_first_half: 'left in the first half', game_not_played: 'game not played' };
/** "2 void (1 did not play, 1 left in the first half)" */
function voidText(c) {
  const why = Object.entries(c.voids).map(([reason, n]) => `${n} ${VOID_REASONS[reason]}`).join(', ');
  return `${c.void} void${why ? ` (${why})` : ''}`;
}

// Each way the record is split, with its column in the pick_labels view.
const SPLITS = Object.entries({
  'Tip time (Eastern)': 'by_tip_time',
  'Minutes before tip when locked': 'by_minutes_to_tip',
  'Lineup when locked': 'by_lineup',
  'Listed as a starter when locked': 'by_role',
  'Own injury status': 'by_injury',
  '20+ minute teammate out or doubtful': 'by_teammate_out',
  '20+ minute teammate questionable': 'by_teammate_in_doubt',
  "Books' newest line move": 'by_line_move',
  'Books setting their own line': 'by_books',
  'Gap size (share of the line)': 'by_gap',
  "Books' chance on our side": 'by_chance',
  "Point spread (player's team)": 'by_spread',
  'Game total': 'by_total',
  'Back-to-back': 'by_back_to_back',
  'Stat type': 'by_stat_type',
  'Side': 'by_side',
  'Picks from the same game': 'by_same_game',
  "Closing-line value (books' chance)": 'by_closing_value',
  'Where the books stood just before tip': 'by_at_tip',
  'PrizePicks moved its line before tip': 'by_prizepicks_move',
  'Started the game': 'by_started',
  'Game went to overtime': 'by_overtime',
  'Flagged as turned bad after posting': 'by_flagged',
}).map(([name, column]) => ({ name, column }));

// Voids from before reasons were saved count as "did not play".
const COUNTS = `
  COUNT(*) FILTER (WHERE result = 'win') AS win,
  COUNT(*) FILTER (WHERE result = 'loss') AS loss,
  COUNT(*) FILTER (WHERE result = 'push') AS push,
  COUNT(*) FILTER (WHERE result = 'void') AS void,
  COUNT(*) FILTER (WHERE result = 'open') AS open,
  COUNT(*) FILTER (WHERE result = 'void' AND void_reason = 'left_first_half') AS left_first_half,
  COUNT(*) FILTER (WHERE result = 'void' AND void_reason = 'game_not_played') AS game_not_played`;

function counted({ win, loss, push, void: voided, open, left_first_half: left, game_not_played: unplayed }) {
  const reasons = { did_not_play: voided - left - unplayed, left_first_half: left, game_not_played: unplayed };
  const voids = Object.fromEntries(Object.entries(reasons).filter(([, n]) => n));
  const decided = win + loss;
  return { win, loss, push, void: voided, open, voids, decided, rate: decided ? win / decided : null, range: range(win, decided), enough: decided >= ENOUGH };
}

/** Closing-line value: on average, did the books move toward our side between the lock and the closing look? */
function closingValue(db, where, values) {
  const c = db.prepare(`
    SELECT COUNT(clv_chance) AS looks, AVG(clv_chance) AS mean, SUM(clv_chance * clv_chance) AS squares,
      COUNT(*) FILTER (WHERE clv_chance > 0.005) AS toward, COUNT(*) FILTER (WHERE clv_chance < -0.005) AS away
    FROM labels WHERE ${where}`).get(...values);
  if (!c.looks) return { looks: 0 };
  const variance = Math.max(c.squares - c.looks * c.mean ** 2, 0) / Math.max(c.looks - 1, 1);
  return { looks: c.looks, mean: c.mean, error: Math.sqrt(variance / c.looks), toward: c.toward, away: c.away };
}

// Posted picks. The same bet posted in both tiers counts once in the combined total.
const TOTALS = [
  ['Best picks', "kind = 'pick'"],
  ['Good picks', "kind = 'good'"],
  ['Both together', `kind = 'pick' OR (kind = 'good' AND NOT EXISTS (SELECT 1 FROM labels b WHERE b.kind = 'pick' AND b.day = labels.day
    AND b.player IS labels.player AND b.stat IS labels.stat AND b.side = labels.side AND b.line = labels.line))`],
];

function totalsOf(db) {
  return TOTALS.map(([name, where]) => {
    const c = counted(db.prepare(`SELECT ${COUNTS} FROM labels WHERE ${where}`).get());
    return { name, posted: c.decided + c.push + c.void + c.open, ...c };
  });
}

/** Every posted bet once, by where the books stood just before tip, and the ones that slipped or turned, newest first. */
function atTipOf(db) {
  const [, posted] = TOTALS[2];
  const names = Object.values(TIP_STATUS).map(s => s.name);
  const rows = new Map(db.prepare(`SELECT at_tip AS name, ${COUNTS} FROM labels WHERE ${posted} GROUP BY 1`).all().map(row => [row.name, row]));
  const picks = db.prepare(`SELECT id, kind, day, player, stat, side, line, side_chance AS before, tip_chance AS after, books_line, tip_books_line, at_tip, result, actual
    FROM labels WHERE (${posted}) AND at_tip IN (?, ?) ORDER BY day DESC, at_tip, player`).all(TIP_STATUS.under.name, TIP_STATUS.against.name);
  return { groups: names.filter(name => rows.has(name)).map(name => ({ name, ...counted(rows.get(name)) })), picks: picks.map(row => ({ ...row })) };
}

/** The whole record from an open database. */
function summarizeDb(db) {
  db.exec('DROP TABLE IF EXISTS temp.labels; CREATE TEMP TABLE labels AS SELECT * FROM pick_labels'); // Worked out once, read many times
  const older = db.prepare("SELECT DISTINCT rules FROM labels WHERE kind = 'pick' AND rules <> ? ORDER BY rules DESC").all(RULES.version).map(row => row.rules);
  // Each tier first, then the best picks under each rules version on its own, newest first.
  const sets = [
    ['Best picks', "kind = 'pick'", []],
    ['Good picks', "kind = 'good'", []],
    ...[RULES.version, ...older].map(v => [`Best picks, rules ${v}${v === RULES.version ? ' (current)' : ''}`, "kind = 'pick' AND rules = ?", [v]]),
    ['All line gaps before tip (best picks and the rest)', "kind IN ('pick', 'tracked')", []],
  ];
  const { first, last } = db.prepare('SELECT MIN(day) AS first, MAX(day) AS last FROM picks WHERE kind <> \'test\'').get();
  return {
    rules: RULES, regraded: db.prepare('SELECT COUNT(*) AS n FROM regraded_picks WHERE pick_id NOT IN (SELECT id FROM picks WHERE kind = \'test\')').get().n, breakEvens: breakEvens(), first, last,
    totals: totalsOf(db),
    atTip: atTipOf(db),
    sets: sets.map(([name, where, values]) => ({
      name,
      overall: counted(db.prepare(`SELECT ${COUNTS} FROM labels WHERE ${where}`).get(...values)),
      closing: closingValue(db, where, values),
      splits: SPLITS.map(split => ({
        name: split.name,
        groups: db.prepare(`SELECT ${split.column} AS name, ${COUNTS} FROM labels WHERE ${where} GROUP BY 1 ORDER BY win + loss DESC, name`)
          .all(...values).map(row => ({ name: row.name, ...counted(row) })),
      })),
    })),
  };
}

/** The same from records in memory: { picks, grades, closes }. */
function summarize(data) {
  const db = inMemory(data);
  try { return summarizeDb(db); } finally { db.close(); }
}

const pct = (value, places = 1) => (value === null || value === undefined ? '-' : `${(value * 100).toFixed(places)}%`);
const rangeText = r => (r ? `${pct(r[0], 0)} to ${pct(r[1], 0)}` : '-');

/** One plain sentence on what the record shows so far. It never calls the picks profitable unless the whole 95% range clears break-even. */
function verdict(overall, evens) {
  if (!overall.decided) return 'No graded picks yet.';
  const lowest = evens[0];
  if (!overall.enough) return `Only ${overall.decided} decided. That is too few to tell anything (about ${ENOUGH} are needed for a rough read). Not shown to be profitable.`;
  if (overall.range[0] > lowest.rate) return `The whole 95% range (${rangeText(overall.range)}) is above the lowest break-even (${lowest.entry}, ${pct(lowest.rate)}).`;
  return `The 95% range (${rangeText(overall.range)}) still includes break-even (${lowest.entry}, ${pct(lowest.rate)}). Not shown to be profitable.`;
}

function text(summary) {
  const out = [`Rules ${summary.rules.version}. Experimental, not betting advice.`, '\nTotals:'];
  for (const t of summary.totals) out.push(`  ${t.name}: ${t.posted} posted, ${t.win}-${t.loss}${t.rate === null ? '' : ` (${pct(t.rate)})`}`);
  if (summary.atTip.groups.length) out.push(`\nJust before tip: ${summary.atTip.groups.map(g => `${g.name}: ${g.win}-${g.loss}`).join(', ')}.`);
  for (const set of summary.sets.filter(s => !s.name.includes(', rules '))) { // Those are on the page
    const o = set.overall;
    out.push(`\n${set.name}: ${o.win}-${o.loss}${o.rate === null ? '' : ` (${pct(o.rate)})`}, ${o.push} pushes, ${voidText(o)}, ${o.open} not graded yet.`);
    out.push(`  ${verdict(o, summary.breakEvens)}`);
    const c = set.closing;
    out.push(c.looks ? `  Closing look: the books' chance on our side moved ${c.mean >= 0 ? '+' : ''}${(c.mean * 100).toFixed(2)} points on average (give or take ${(c.error * 200).toFixed(2)}), toward us ${c.toward} times, away ${c.away}, from ${c.looks} looks.` : '  Closing look: none saved yet.');
  }
  out.push(`\nBreak-even per pick: ${summary.breakEvens.map(b => `${b.entry} ${pct(b.rate)}`).join(', ')}. From ${PAYOUTS.source}; lineups with players from the same game can pay less.`);
  if (summary.regraded) out.push(`${summary.regraded} picks were regraded. Every grade line is kept.`);
  return out.join('\n');
}

const escape = value => String(value).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function html(summary) {
  const row = g => `<tr${g.enough ? '' : ' class="few"'}><td>${escape(g.name)}</td><td>${g.decided}</td><td>${g.win}-${g.loss}</td><td>${pct(g.rate)}</td><td>${rangeText(g.range)}</td><td>${g.push}</td><td>${g.void}</td><td>${g.open}</td><td>${g.decided ? (g.enough ? '' : 'Too few to mean anything') : 'None decided yet'}</td></tr>`;
  const head = '<tr><th>Group</th><th>Decided</th><th>W-L</th><th>Win rate</th><th>95% range</th><th>Pushes</th><th title="Did not play, left in the first half, or game not played">Void</th><th title="Not graded yet">Open</th><th></th></tr>';
  const totals = summary.totals.map(t => `<tr><td>${escape(t.name)}</td><td>${t.posted}</td><td>${t.win}-${t.loss}</td><td><b>${pct(t.rate)}</b></td><td>${t.push}</td><td>${t.void}</td><td>${t.open}</td></tr>`).join('');
  const books = (from, to) => (to === null || to === from ? `${from}` : `${from} → ${to}`);
  const moved = summary.atTip.picks.map(p => `<tr><td>${escape(p.day.slice(5))}</td><td>${escape(p.player)}</td><td>${escape(`${p.stat} ${p.side} ${p.line}`)}</td><td>${p.kind === 'good' ? 'Good' : 'Best'}</td><td>${tipPercent(p.before)} → ${p.after === null ? 'no price' : tipPercent(p.after)}</td><td>${books(p.books_line, p.tip_books_line)}</td><td>${p.at_tip === TIP_STATUS.against.name ? '🔻 Against it' : '🔸 Under the bar'}</td><td>${escape(p.result)}${p.actual === null ? '' : ` (${p.actual})`}</td></tr>`).join('');
  const sets = summary.sets.map(set => {
    const c = set.closing;
    return `<section><h2>${escape(set.name)}</h2>
<p class="big">${set.overall.win}-${set.overall.loss} <span>${pct(set.overall.rate)}</span></p>
<p>${escape(verdict(set.overall, summary.breakEvens))}</p>
<p>${c.looks ? `Closing look: the books' chance on our side moved ${c.mean >= 0 ? '+' : ''}${(c.mean * 100).toFixed(2)} points on average (give or take ${(c.error * 200).toFixed(2)}), toward us ${c.toward} times and away ${c.away}, from ${c.looks} looks. A steady move toward our side would be an early sign the rule finds real value, well before wins and losses can show it.` : 'No closing looks saved yet.'}</p>
<p>${escape(voidText(set.overall))}.</p>
<table>${head}${row({ name: 'All', ...set.overall })}</table>
${set.splits.map(s => `<h3>${escape(s.name)}</h3><table>${head}${s.groups.map(row).join('')}</table>`).join('\n')}
</section>`;
  }).join('\n');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>LineGap pick record</title>
<style>
body{font:15px/1.45 system-ui,sans-serif;max-width:980px;margin:24px auto;padding:0 16px;color:#1b1f24;background:#fff}
h1{font-size:22px;margin:0 0 4px} h2{font-size:19px;margin:32px 0 6px;border-top:1px solid #d0d7de;padding-top:16px} h3{font-size:15px;margin:18px 0 4px}
.totals{font-size:17px} .totals th:nth-child(n),.totals td:nth-child(n){width:auto} .totals tr:last-child td{font-weight:600}
table{border-collapse:collapse;width:100%;table-layout:fixed;font-variant-numeric:tabular-nums} th:first-child,td:first-child{width:20%} th:nth-child(5),td:nth-child(5){width:13%} th:last-child,td:last-child{width:21%} td,th{white-space:nowrap;overflow:hidden;text-overflow:ellipsis} th,td{text-align:left;padding:4px 8px;border-bottom:1px solid #eaeef2} th{font-weight:600;color:#57606a;font-size:13px}
tr.few td{color:#6e7781} .note{color:#57606a} summary{cursor:pointer;font-weight:600} .moved th:nth-child(n),.moved td:nth-child(n){width:auto} .moved{table-layout:auto} .big{font-size:28px;font-weight:600;margin:4px 0} .big span{font-size:18px;color:#57606a}
@media (prefers-color-scheme:dark){body{background:#0d1117;color:#e6edf3} th,.note,.big span{color:#9198a1} tr.few td{color:#7d8590} td,th{border-color:#30363d} h2{border-color:#30363d}}
</style></head><body>
<h1>LineGap pick record</h1>
<p class="note">Current rules version ${escape(summary.rules.version)}, the strongest pick from each game plus any other at ${summary.rules.extraChance * 100}% or higher.${summary.first ? ` Games from ${escape(summary.first)}${summary.last !== summary.first ? ` to ${escape(summary.last)}` : ''}.` : ''} Experimental, not betting advice. Pushes and voids are shown apart and never count as losses. A pick is void when the player did not play, when the game was not played, or when a losing More pick's player left in the first half and did not return. The last one is our reading of PrizePicks' reboot rule from the box score; PrizePicks makes its own call. Open means not graded yet. Groups under ${ENOUGH} decided picks are greyed out: they are too small to mean anything.</p>
<h3>Totals</h3>
<table class="totals"><tr><th>Picks</th><th>Posted</th><th>W-L</th><th>Win rate</th><th>Pushes</th><th>Void</th><th>Open</th></tr>${totals}</table>
<p class="note">Win rate is wins out of wins and losses. A pick posted as both good and best at the same line counts once in "Both together".</p>
<h3>Where the books stood just before tip</h3>
<table>${head}${summary.atTip.groups.map(row).join('')}</table>
<p class="note">At the last look before tip, about 10 minutes out for most games. The bar is ${RULES.minChance * 100}% for best picks and ${GOOD_RULES.minChance * 100}% for good picks. "Under the bar" means the books still leaned our way but not enough to post the pick again. "Books went against it" means below 50%, or their line crossed ours with no price left at our number. These picks all still count in the record.</p>
${moved ? `<details><summary>The ${summary.atTip.picks.length} picks that slipped under the bar or had the books go against them</summary>
<table class="moved"><tr><th>Day</th><th>Player</th><th>Pick</th><th>Tier</th><th>Books' chance</th><th>Books' line</th><th>At tip</th><th>Result</th></tr>${moved}</table></details>` : ''}
<h3>Break-even win rate per pick</h3>
<table><tr><th>Entry</th><th>Break-even</th></tr>${summary.breakEvens.map(b => `<tr><td>${escape(b.entry)}</td><td>${pct(b.rate)}</td></tr>`).join('')}</table>
<p class="note">From ${escape(PAYOUTS.source)}. Assumes picks win or lose independently; PrizePicks pays less on some lineups, such as several players from the same game.${summary.regraded ? ` ${summary.regraded} picks were regraded; every grade line is kept.` : ''}</p>
${sets}
</body></html>`;
}

/** Builds the page from the saved files and writes it beside them. Returns the summary and the page's path. */
function writeResults(files) {
  const db = build(files);
  let summary;
  try { summary = summarizeDb(db); } finally { db.close(); }
  const file = path.join(path.dirname(files.picks), 'results.html');
  fs.writeFileSync(file, html(summary));
  return { summary, file };
}

module.exports = { ENOUGH, PAYOUTS, SPLITS, breakEven, breakEvens, html, range, summarize, text, verdict, writeResults };
