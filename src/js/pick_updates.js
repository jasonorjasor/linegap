// Good picks go out hours before tip, so each later check looks at them again. An update is posted when one turns bad:
// - gone: PrizePicks and the books took down every line for the player, which usually means the player is out
// - turned: the books' own line crossed to the other side of the pick's line, or sits on it and their prices no longer favor our side
// The pick itself never changes. It is still graded and still counts in the record.
const { MARKET_OF, lookAt, playersListed } = require('./propline');

const MIN_OTHERS = 5; // Lines for this many other players in the game must still be up, so a half-empty answer is never read as "out"
const MIN_BOOKS = 2; // Books that must set their own line before a crossed line counts

/** What is wrong with one pick now, or null. */
function problemWith(record, events, now) {
  const event = events.find(e => String(e.id) === String(record.eventId));
  if (!event || !MARKET_OF[record.stat]) return null;
  const listed = playersListed(event);
  if (!listed.has(String(record.playerId))) return listed.size >= MIN_OTHERS ? { why: 'gone' } : null;
  const look = lookAt([event], record, now);
  const more = record.side === 'More';
  const chance = look.atPickLine.chance === null ? null : more ? look.atPickLine.chance : 1 - look.atPickLine.chance;
  // How far the books' own line sits on our side of the pick's line. One odd price never outweighs a line that is still on our side.
  const ahead = look.mainBooks >= MIN_BOOKS ? (look.booksLine - record.line) * (more ? 1 : -1) : 0;
  if (ahead > 0 || (ahead === 0 && (chance === null || chance >= 0.5))) return null;
  return { why: 'turned', chance, booksLine: look.booksLine, prizepicksLine: look.prizepicksLine };
}

/** Updates not posted before, for good picks whose game has not started. `sent` is every update so far. */
function findUpdates(saved, events, now, sent = []) {
  const before = new Map();
  for (const { id, why } of sent) before.set(id, [...(before.get(id) || []), why]);
  return saved.filter(r => r.kind === 'good' && Date.parse(r.tip) > now && !before.get(r.id)?.includes('gone')).flatMap(record => {
    const problem = problemWith(record, events, now);
    return problem && !before.get(record.id)?.includes(problem.why) ? [{ record, ...problem }] : [];
  });
}

module.exports = { findUpdates, problemWith };
