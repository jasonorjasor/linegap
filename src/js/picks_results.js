// The record, overall and split by each detail saved with the picks. Every record ever saved is counted; nothing is dropped or regraded here.
const fs = require('fs');
const path = require('path');
const { RULES } = require('./picks');

const FIRST_RULES = '2026-12-20';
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

function count(rows) {
  const c = { win: 0, loss: 0, push: 0, void: 0, open: 0 };
  const voids = {};
  for (const row of rows) {
    c[row.grade?.result || 'open'] += 1;
    if (row.grade?.result !== 'void') continue;
    const reason = VOID_REASONS[row.grade.reason] ? row.grade.reason : 'did_not_play'; // Grades from before reasons were saved
    voids[reason] = (voids[reason] || 0) + 1;
  }
  const decided = c.win + c.loss;
  return { ...c, voids, decided, rate: decided ? c.win / decided : null, range: range(c.win, decided), enough: decided >= ENOUGH };
}

const bucket = (value, edges, labels) => {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'unknown';
  const i = edges.findIndex(edge => value < edge);
  return labels[i === -1 ? labels.length - 1 : i];
};
const easternHour = tip => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(new Date(tip)));
const yesNo = value => (value === true ? 'yes' : value === false ? 'no' : 'unknown');

// Each split: a name, how to label one row, and whether it needs the details saved since December 21, 2026.
// Rows saved before details existed fall under "no details saved" in those splits.
const split = (name, of, details = true) => ({ name, of, details });
const SPLITS = [
  split('Tip time (Eastern)', r => bucket(easternHour(r.tip), [19, 21], ['before 7 p.m.', '7 to 8:59 p.m.', '9 p.m. or later']), false),
  split('Minutes before tip when locked', r => bucket(r.details.timing.minutesToTip, [20, 30, 120, 240, 480], ['under 20', '20 to 29', '30 min to 2 hours', '2 to 4 hours', '4 to 8 hours', '8 hours or more'])),
  split('Lineup when locked', r => r.details.lineup.status),
  split('Listed as a starter when locked', r => r.details.lineup.role || 'not listed'),
  split('Own injury status', r => (r.details.injuries.known ? r.details.injuries.own?.status || 'not listed' : 'unknown')),
  split('20+ minute teammate out or doubtful', r => (r.details.injuries.bigOut === null ? 'unknown' : r.details.injuries.bigOut ? 'yes' : 'no')),
  split('20+ minute teammate questionable', r => (r.details.injuries.bigInDoubt === null ? 'unknown' : r.details.injuries.bigInDoubt ? 'yes' : 'no')),
  split("Books' newest line move", r => bucket(r.details.prices.newestMoveMinutes, [30, 120], ['within 30 min', '30 min to 2 hours', 'over 2 hours'])),
  split('Books setting their own line', r => bucket(r.mainBooks, [4, 6], ['2 or 3', '4 or 5', '6 or 7']), false),
  split('Gap size (share of the line)', r => bucket(Math.abs(r.booksLine - r.line) / r.line, [0.05, 0.1, 0.2], ['under 5%', '5 to 10%', '10 to 20%', '20% or more']), false),
  split("Books' chance on our side", r => bucket(r.sideChance, [0.52, 0.55, 0.58], ['under 52%', '52 to 55%', '55 to 58%', '58% or more']), false),
  split("Point spread (player's team)", r => bucket(r.details.game.teamSpread === null ? null : Math.abs(r.details.game.teamSpread), [5, 10], ['under 5', '5 to 9.5', '10 or more'])),
  split('Game total', r => bucket(r.details.game.total, [220, 232], ['under 220', '220 to 231.5', '232 or more'])),
  split('Back-to-back', r => (r.details.game.backToBack === null ? 'unknown'
    : r.details.game.backToBack.team ? "player's team" : r.details.game.backToBack.opponent ? 'opponent only' : 'neither')),
  split('Stat type', r => r.details.stat.group),
  split('Side', r => r.side, false),
  split('Picks from the same game', r => (r.details.sameGame?.picks >= 2 ? '2 or more' : '1')),
  split("Closing-line value (books' chance)", r => (!r.close || r.close.missing || r.close.clv.chance === null ? 'no closing look'
    : r.close.clv.chance > 0.005 ? 'moved toward our side' : r.close.clv.chance < -0.005 ? 'moved away' : 'about the same'), false),
  split('PrizePicks moved its line before tip', r => (!r.close || r.close.missing ? 'no closing look' : yesNo(r.close.prizepicksMoved)), false),
  split('Started the game', r => (r.grade ? yesNo(r.grade.started) : 'not graded yet'), false),
  split('Game went to overtime', r => (r.grade ? yesNo(r.grade.overtime) : 'not graded yet'), false),
];

function groupsOf(rows, { of, details }) {
  const groups = new Map();
  for (const row of rows) {
    const name = (details && !row.details ? 'no details saved' : of(row)) ?? 'unknown';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(row);
  }
  return [...groups].map(([name, members]) => ({ name, ...count(members) })).sort((a, b) => b.decided - a.decided || a.name.localeCompare(b.name));
}

/** Closing-line value: on average, did the books move toward our side between the lock and the closing look? */
function closingValue(rows) {
  const moves = rows.map(r => r.close?.clv?.chance).filter(Number.isFinite);
  if (!moves.length) return { looks: 0 };
  const mean = moves.reduce((a, b) => a + b, 0) / moves.length;
  const sd = Math.sqrt(moves.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(moves.length - 1, 1));
  return { looks: moves.length, mean, error: sd / Math.sqrt(moves.length), toward: moves.filter(m => m > 0.005).length, away: moves.filter(m => m < -0.005).length };
}

/** Joins picks, grades and closing looks. The newest grade counts; older grade lines stay in the file, and a changed result is counted as a regrade. */
function gather({ picks, grades, closes }) {
  const graded = new Map();
  const regraded = new Set();
  for (const g of grades) { if (graded.has(g.id) && graded.get(g.id).result !== g.result) regraded.add(g.id); graded.set(g.id, g); }
  const closed = new Map(closes.map(c => [c.id, c]));
  return { rows: picks.map(p => ({ ...p, grade: graded.get(p.id) || null, close: closed.get(p.id) || null })), regraded: regraded.size };
}

function summarize(data) {
  const { rows, regraded } = gather(data);
  // Each tier first, then the best picks under each rules version on its own, newest first.
  const picks = rows.filter(r => r.kind === 'pick');
  const older = [...new Set(picks.map(r => r.rules || FIRST_RULES))].filter(v => v !== RULES.version).sort().reverse();
  const sets = [['Best picks', picks], ['Good picks', rows.filter(r => r.kind === 'good')], ...[RULES.version, ...older].map(v => [`Best picks, rules ${v}${v === RULES.version ? ' (current)' : ''}`, picks.filter(r => (r.rules || FIRST_RULES) === v)]), ['All line gaps before tip (best picks and the rest)', rows.filter(r => r.kind !== 'good')]];
  return {
    rules: RULES, regraded, breakEvens: breakEvens(), first: rows[0]?.day || null, last: rows.at(-1)?.day || null,
    sets: sets.map(([name, members]) => ({ name, overall: count(members), closing: closingValue(members), splits: SPLITS.map(s => ({ name: s.name, groups: groupsOf(members, s) })) })),
  };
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
  const out = [`Rules ${summary.rules.version}. Experimental, not betting advice.`];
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
table{border-collapse:collapse;width:100%;table-layout:fixed;font-variant-numeric:tabular-nums} th:first-child,td:first-child{width:20%} th:nth-child(5),td:nth-child(5){width:13%} th:last-child,td:last-child{width:21%} td,th{white-space:nowrap;overflow:hidden;text-overflow:ellipsis} th,td{text-align:left;padding:4px 8px;border-bottom:1px solid #eaeef2} th{font-weight:600;color:#57606a;font-size:13px}
tr.few td{color:#6e7781} .note{color:#57606a} .big{font-size:28px;font-weight:600;margin:4px 0} .big span{font-size:18px;color:#57606a}
@media (prefers-color-scheme:dark){body{background:#0d1117;color:#e6edf3} th,.note,.big span{color:#9198a1} tr.few td{color:#7d8590} td,th{border-color:#30363d} h2{border-color:#30363d}}
</style></head><body>
<h1>LineGap pick record</h1>
<p class="note">Current rules version ${escape(summary.rules.version)}, at most ${summary.rules.maxPerDay} picks a day.${summary.first ? ` Games from ${escape(summary.first)}${summary.last !== summary.first ? ` to ${escape(summary.last)}` : ''}.` : ''} Experimental, not betting advice. Pushes and voids are shown apart and never count as losses. A pick is void when the player did not play, when the game was not played, or when a losing More pick's player left in the first half and did not return. The last one is our reading of PrizePicks' reboot rule from the box score; PrizePicks makes its own call. Open means not graded yet. Groups under ${ENOUGH} decided picks are greyed out: they are too small to mean anything.</p>
<h3>Break-even win rate per pick</h3>
<table><tr><th>Entry</th><th>Break-even</th></tr>${summary.breakEvens.map(b => `<tr><td>${escape(b.entry)}</td><td>${pct(b.rate)}</td></tr>`).join('')}</table>
<p class="note">From ${escape(PAYOUTS.source)}. Assumes picks win or lose independently; PrizePicks pays less on some lineups, such as several players from the same game.${summary.regraded ? ` ${summary.regraded} picks were regraded; every grade line is kept.` : ''}</p>
${sets}
</body></html>`;
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
}

/** Builds the page from the saved files and writes it beside them. Returns the summary and the page's path. */
function writeResults(files) {
  const summary = summarize({ picks: readJsonl(files.picks), grades: readJsonl(files.grades), closes: readJsonl(files.closes) });
  const file = path.join(path.dirname(files.picks), 'results.html');
  fs.writeFileSync(file, html(summary));
  return { summary, file };
}

module.exports = { ENOUGH, PAYOUTS, SPLITS, breakEven, breakEvens, html, range, summarize, text, verdict, writeResults };
