// Where the books stood on a pick at the check just before tip, against the chance that pick needed to be posted.
// It is only a label for the recap and /results: it never changes a pick, a grade or the record.
const { GOOD_RULES, RULES } = require('./picks');

const TIP_STATUS = Object.freeze({
  met: { name: 'Still met the bar', mark: '' },
  under: { name: 'Under the bar', mark: '🔸' }, // The books still leaned our way, but not enough to post it again
  against: { name: 'Books went against it', mark: '🔻' }, // Below 50%, or their own line crossed ours and no price is left at our number
  unknown: { name: 'No price to check', mark: '' },
});

const barFor = kind => (kind === 'good' ? GOOD_RULES : RULES).minChance;

function tipStatus({ kind, side, line }, close) {
  const chance = close?.sideChance;
  if (typeof chance === 'number') return chance < 0.5 ? 'against' : chance < barFor(kind) ? 'under' : 'met';
  const ahead = typeof close?.booksLine === 'number' ? (close.booksLine - line) * (side === 'More' ? 1 : -1) : 0;
  return ahead < 0 ? 'against' : 'unknown';
}

/** One decimal, rounded down, so a chance just under the bar never reads as if it met it. */
const tipPercent = chance => `${(Math.floor(chance * 1000 + 1e-6) / 10).toFixed(1)}%`;

module.exports = { TIP_STATUS, tipPercent, tipStatus };
