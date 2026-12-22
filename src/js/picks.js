// The pick rules. They were fixed on December 20, 2026 from the props board's saved results. Change them only with a new start date,
// so the record before and after a change is never mixed.
// 2026-12-20: first version, 5 picks a day. 2026-12-22: 7 picks a day, nothing else changed.
const RULES = Object.freeze({
  version: '2026-12-22',
  minMainBooks: 2, // At least two books set their own main line
  minChance: 0.52, // Books' fair chance of the chosen side at the PrizePicks line
  maxPerDay: 7,
  lockMinutes: 40, // Picks are final at the last pull before tip. Pulls are 30 minutes apart.
});

// Good picks go out through the day. They follow the same rules at any pull, with a higher bar on the books' price: on the props board's
// saved lines (Dec 1 to 20, 2026), picks more than 40 minutes before tip went 93-85 at 52% and 46-27 at 53%. Small sample; the bar was
// chosen on those same nights.
const GOOD_RULES = Object.freeze({ version: '2026-12-22', minMainBooks: 2, minChance: 0.53, maxPerDay: 12, maxPerPull: 3 });

const DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
/** The NBA's game date, which is Eastern time. */
const gameDay = time => DAY.format(new Date(time));

/**
 * Where the books put their own line away from PrizePicks: take the books' side, one prop per player.
 * Each entry says whether it is a pick, so the record can also show the rule without the price check.
 */
function findCandidates(props, rules = RULES) {
  const best = new Map();
  for (const prop of props) {
    if (prop.booksLine === null || prop.mainBooks < rules.minMainBooks || prop.booksLine === prop.line || !(prop.line > 0)) continue;
    const size = Math.abs(prop.booksLine - prop.line) / prop.line;
    const id = `${gameDay(prop.tip)}|${prop.playerId}`;
    if (!best.has(id) || size > best.get(id).size) best.set(id, { prop, size });
  }
  return [...best.values()].map(({ prop }) => {
    const side = prop.booksLine > prop.line ? 'More' : 'Less';
    const sideChance = prop.chance === null ? null : side === 'More' ? prop.chance : 1 - prop.chance;
    return {
      ...prop, day: gameDay(prop.tip), side, sideChance,
      pick: prop.priceBooks >= 1 && sideChance !== null && sideChance >= rules.minChance,
    };
  });
}

const idOf = item => `${item.day}|${item.playerId}|${item.stat}`;

/**
 * Lock the games starting before the next pull. Returns new records only; games already locked are skipped.
 * Picks are numbered in tip order and stop at the daily cap. The rest are kept as "tracked" for the record.
 */
function lockGames(props, { now = Date.now(), locked = new Set(), pickedToday = new Map(), rules = RULES } = {}) {
  const soon = props.filter(prop => !locked.has(prop.eventId) && Date.parse(prop.tip) - now <= rules.lockMinutes * 60000);
  const events = [...new Set(soon.map(prop => prop.eventId))];
  const records = findCandidates(soon, rules)
    .sort((a, b) => a.tip.localeCompare(b.tip) || (b.sideChance ?? 0) - (a.sideChance ?? 0) || a.player.localeCompare(b.player))
    .map(item => {
      let kind = 'tracked';
      if (item.pick && (pickedToday.get(item.day) || 0) < rules.maxPerDay) {
        pickedToday.set(item.day, (pickedToday.get(item.day) || 0) + 1);
        kind = 'pick';
      }
      const { pick, ...rest } = item;
      return { id: idOf(item), kind, ...rest, rules: rules.version, lockedAt: new Date(now).toISOString() };
    });
  return { events, records };
}

/**
 * New good picks among today's games that have not started: strongest price first, a few per pull so they spread over the day.
 * `taken` holds "day|player" for everyone already posted today in either tier.
 */
function goodPicks(props, { now = Date.now(), taken = new Set(), postedToday = 0, rules = GOOD_RULES } = {}) {
  return findCandidates(props.filter(prop => Date.parse(prop.tip) > now), rules)
    .filter(item => item.pick && !taken.has(`${item.day}|${item.playerId}`))
    .sort((a, b) => b.sideChance - a.sideChance || a.player.localeCompare(b.player))
    .slice(0, Math.max(0, Math.min(rules.maxPerPull, rules.maxPerDay - postedToday)))
    .map(({ pick, ...rest }) => ({ id: `${idOf(rest)}|good`, kind: 'good', ...rest, rules: rules.version, lockedAt: new Date(now).toISOString() }));
}

/** Wins and losses, counting only finished picks. Pushes and voids are shown apart. */
function tally(records, grades) {
  const result = { win: 0, loss: 0, push: 0, void: 0 };
  for (const record of records) {
    const grade = grades.get(record.id);
    if (grade) result[grade.result] += 1;
  }
  return result;
}

module.exports = { GOOD_RULES, RULES, findCandidates, gameDay, goodPicks, lockGames, tally };
