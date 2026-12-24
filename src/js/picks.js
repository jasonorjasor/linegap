// The pick rules. They were fixed on December 20, 2026 from the props board's saved results. Change them only with a new start date,
// so the record before and after a change is never mixed.
// 2026-12-20: first version, 5 picks a day. 2026-12-22: 7 picks a day, nothing else changed.
// 2026-12-24: no daily cap. Each game's strongest pick, plus any other in that game at 53% or higher. The cap filled in tip order, so early
// games used it up. On saved lines (Dec 1 to 21) this went 45-27 and the cap 48-27: about the same, but late games are never shut out.
const RULES = Object.freeze({
  version: '2026-12-24',
  minMainBooks: 2, // At least two books set their own main line
  minChance: 0.52, // Books' fair chance of the chosen side at the PrizePicks line
  extraChance: 0.53, // The bar for every pick after a game's strongest
  lockMinutes: 40, // Picks are final at the last pull before tip. Pulls are 30 minutes apart.
});

// Good picks go out through the day. They follow the same rules at any pull, with a higher bar on the books' price: on the props board's
// saved lines (Dec 1 to 20, 2026), picks more than 40 minutes before tip went 93-85 at 52% and 46-27 at 53%. Small sample; the bar was
// chosen on those same nights.
const GOOD_RULES = Object.freeze({ version: '2026-12-22', minMainBooks: 2, minChance: 0.53 });

// A private test, started December 22, 2026. The rules above take each player's biggest gap and then check its price, so a player is dropped when
// the books have no price at that number. This checks prices first. On saved lines (Dec 1 to 21) the picks it adds went 43-36, about break-even.
// They are saved as "test", with no daily limit, and graded. They are never posted and never part of the record.
const TEST_RULES = Object.freeze({ ...RULES, version: '2026-12-22-prices-first' });

const DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
/** The NBA's game date, which is Eastern time. */
const gameDay = time => DAY.format(new Date(time));

/** Our side of one line gap, the books' chance of it, and whether the price check passes. */
function rate(prop, rules) {
  const side = prop.booksLine > prop.line ? 'More' : 'Less';
  const sideChance = prop.chance === null ? null : side === 'More' ? prop.chance : 1 - prop.chance;
  return { side, sideChance, pick: prop.priceBooks >= 1 && sideChance !== null && sideChance >= rules.minChance };
}

/**
 * Where the books put their own line away from PrizePicks: take the books' side, one prop per player.
 * Each entry says whether it is a pick, so the record can also show the rule without the price check.
 * With `pricesFirst`, only props that pass the price check compete to be the player's prop.
 */
function findCandidates(props, rules = RULES, { pricesFirst = false } = {}) {
  const best = new Map();
  for (const prop of props) {
    if (prop.booksLine === null || prop.mainBooks < rules.minMainBooks || prop.booksLine === prop.line || !(prop.line > 0)) continue;
    if (pricesFirst && !rate(prop, rules).pick) continue;
    const size = Math.abs(prop.booksLine - prop.line) / prop.line;
    const id = `${gameDay(prop.tip)}|${prop.playerId}`;
    if (!best.has(id) || size > best.get(id).size) best.set(id, { prop, size });
  }
  return [...best.values()].map(({ prop }) => ({ ...prop, day: gameDay(prop.tip), ...rate(prop, rules) }));
}

const idOf = item => `${item.day}|${item.playerId}|${item.stat}`;

/**
 * Lock the games starting before the next pull. Returns new records only; games already locked are skipped.
 * Each game gives its strongest pick, plus any other at the higher bar. The rest are kept as "tracked" for the record.
 * `tests` holds the private test's extra picks: players whose biggest gap fails the price check but who have another prop that passes.
 */
function lockGames(props, { now = Date.now(), locked = new Set(), rules = RULES } = {}) {
  const soon = props.filter(prop => !locked.has(prop.eventId) && Date.parse(prop.tip) - now <= rules.lockMinutes * 60000);
  const events = [...new Set(soon.map(prop => prop.eventId))];
  const candidates = findCandidates(soon, rules);
  const passed = new Set(candidates.filter(item => item.pick).map(item => `${item.day}|${item.playerId}`));
  const tests = findCandidates(soon, TEST_RULES, { pricesFirst: true })
    .filter(item => !passed.has(`${item.day}|${item.playerId}`))
    .map(({ pick, ...rest }) => ({ id: `${idOf(rest)}|test`, kind: 'test', ...rest, rules: TEST_RULES.version, lockedAt: new Date(now).toISOString() }));
  const picked = new Set(); // Games that have their strongest pick
  const records = candidates
    .sort((a, b) => a.tip.localeCompare(b.tip) || (b.sideChance ?? 0) - (a.sideChance ?? 0) || a.player.localeCompare(b.player))
    .map(item => {
      let kind = 'tracked';
      if (item.pick && (!picked.has(item.eventId) || item.sideChance >= rules.extraChance)) { // Strongest first within each game
        picked.add(item.eventId);
        kind = 'pick';
      }
      const { pick, ...rest } = item;
      return { id: idOf(item), kind, ...rest, rules: rules.version, lockedAt: new Date(now).toISOString() };
    });
  return { events, records, tests };
}

/**
 * Every new good pick among today's games that have not started, strongest price first. There is no limit per pull or per day.
 * `taken` holds "day|player" for everyone already posted today in either tier.
 */
function goodPicks(props, { now = Date.now(), taken = new Set(), rules = GOOD_RULES } = {}) {
  return findCandidates(props.filter(prop => Date.parse(prop.tip) > now), rules)
    .filter(item => item.pick && !taken.has(`${item.day}|${item.playerId}`))
    .sort((a, b) => b.sideChance - a.sideChance || a.player.localeCompare(b.player))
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

module.exports = { GOOD_RULES, RULES, TEST_RULES, findCandidates, gameDay, goodPicks, lockGames, tally };
