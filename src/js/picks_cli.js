// See today's picks or the record from a terminal. Nothing is posted to Discord.
//   npm run picks:preview   One PropLine request. Shows what the rules would pick from today's lines. Saves nothing.
//   npm run picks:record    No requests. Shows the saved record.
//   npm run picks:results   No requests. Writes the results page (record split by each saved detail) beside the saved picks.
//   npm run picks:sql       No requests. Runs a SQL query on the record: npm run picks:sql -- "SELECT ..."
require('dotenv').config({ quiet: true });
const { fetchLines, readLines } = require('./propline');
const { RULES, findCandidates } = require('./picks');
const { files, readJsonl } = require('./picks_service');
const { text, writeResults } = require('./picks_results');
const { query } = require('./picks_db');

const EXAMPLE = `SELECT kind, by_gap AS gap, SUM(result = 'win') AS wins, SUM(result = 'loss') AS losses
FROM pick_labels GROUP BY kind, by_gap ORDER BY kind, wins + losses DESC`;

async function preview() {
  const { events, remaining } = await fetchLines({ key: process.env.PROPLINE_API_KEY });
  const props = readLines(events);
  const gaps = findCandidates(props);
  const picks = gaps.filter(g => g.pick).sort((a, b) => a.tip.localeCompare(b.tip) || b.sideChance - a.sideChance);
  console.log(`${events.length} games, ${props.length} PrizePicks lines, ${gaps.length} line gaps (one per player), ${picks.length} meet the rules. ${remaining ?? '?'} requests left today.`);
  console.log(`Rules ${RULES.version}: ${RULES.minMainBooks}+ books set their own line away from PrizePicks; take their side; books give that side ${RULES.minChance * 100}%+ at the PrizePicks line; the strongest from each game, plus any other at ${RULES.extraChance * 100}%+.\n`);
  const zone = { timeZone: 'America/Los_Angeles', weekday: 'short', hour: 'numeric', minute: '2-digit' };
  for (const pick of picks) {
    console.log(`${new Date(pick.tip).toLocaleString('en-US', zone).padEnd(14)} ${pick.player} ${pick.stat} ${pick.side} ${pick.line} | books' line ${pick.booksLine} (${pick.mainBooks}), ${(pick.sideChance * 100).toFixed(1)}% from ${pick.priceBooks} book${pick.priceBooks === 1 ? '' : 's'}`);
  }
}

function record() {
  const grades = new Map(readJsonl(files.grades).map(g => [g.id, g]));
  for (const [kind, name] of [['pick', 'Best picks'], ['good', 'Good picks'], ['tracked', 'Other line gaps'], ['test', 'Private test (prices first, never posted)']]) {
    const count = { win: 0, loss: 0, push: 0, void: 0, open: 0 };
    for (const r of readJsonl(files.picks).filter(r => r.kind === kind)) count[grades.get(r.id)?.result || 'open'] += 1;
    const rate = count.win + count.loss ? ` (${((count.win / (count.win + count.loss)) * 100).toFixed(1)}%)` : '';
    console.log(`${name}: ${count.win}-${count.loss}${rate}, ${count.push} pushes, ${count.void} void, ${count.open} not graded yet`);
  }
}

const command = process.argv[2];
if (command === 'preview') preview().catch(error => { console.error(error.message); process.exitCode = 1; });
else if (command === 'record') record();
else if (command === 'results') { const { summary, file } = writeResults(files); console.log(`${text(summary)}\n\nPage: ${file}`); }
else if (command === 'sql') {
  const sql = process.argv.slice(3).join(' ') || EXAMPLE;
  try { console.log(`${sql}\n`); console.table(query(files, sql)); } catch (error) { console.error(error.message); process.exitCode = 1; }
} else { console.error('Use: preview, record, results or sql'); process.exitCode = 1; }
