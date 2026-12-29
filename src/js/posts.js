// What the bot posts to Discord: best picks, good picks and the nightly recap, and which channel each one goes to.
const { EmbedBuilder } = require('discord.js');
const { TIP_STATUS, tipPercent } = require('./tip_status');

const ZONE = 'America/Los_Angeles';
const DISCLAIMER = 'Experimental, not betting advice.';
// A channel is found by its ID if one is set, then by name in the same server, then CHANNEL_ID takes the post.
const CHANNELS = {
  best: { env: 'BEST_CHANNEL_ID', names: ['prizepick-best-picks', 'best-picks'] },
  good: { env: 'GOOD_CHANNEL_ID', names: ['prizepick-good-picks', 'good-picks'] },
  recap: { env: 'RECAP_CHANNEL_ID', names: ['prizepicks-results', 'pick-results'] },
};
const VOID_WHY = { did_not_play: 'did not play', left_first_half: 'left in the first half', game_not_played: 'game not played' };
const MARKS = { win: '✅', loss: '❌', push: '➖', void: '⚪', open: '⏳' };

const PER_POST = 10; // Discord limits a post's length, so a long list is split

const percent = value => `${Math.round(value * 100)}%`;
const wins = record => `${record.win}-${record.loss}`;
const rate = ({ win, loss }) => (win + loss ? ` (${((win / (win + loss)) * 100).toFixed(1)}%)` : '');

function gameOf(pick) {
  const { team, opponent, side } = pick.details?.game || {};
  return team && opponent ? `${team} ${side === 'home' ? 'vs' : '@'} ${opponent}` : pick.game;
}

/** `early` holds the good picks already posted today, by player, so a best pick can say it was posted before. */
function pickLines(picks, early = new Map()) {
  return picks.map(pick => {
    const before = early.get(pick.playerId);
    const unix = Math.floor(Date.parse(pick.tip) / 1000); // Discord shows this in each reader's own time zone
    return `**${pick.player}** ${pick.stat} **${pick.side} ${pick.line}**\n`
      + `${gameOf(pick)}, <t:${unix}:t> (<t:${unix}:R>)\n`
      + `Books' line ${pick.booksLine} (${pick.mainBooks} books). Books give ${pick.side} ${percent(pick.sideChance)} at ${pick.line}.`
      + (before ? `\nPosted earlier in good picks: ${before.stat} ${before.side} ${before.line}.` : '');
  }).join('\n\n');
}

function buildPicksEmbed(tier, picks, record, early) {
  const best = tier === 'best';
  const tip = new Date(picks[0].tip).toLocaleTimeString('en-US', { timeZone: ZONE, hour: 'numeric', minute: '2-digit' });
  const note = best ? 'Checked again right before tip.' : 'Early look. Lines move, so only use a pick if PrizePicks still shows this line.';
  return new EmbedBuilder()
    .setColor(best ? 0x2ea043 : 0x338ced)
    .setTitle(best ? `Best picks: ${tip} PT games` : 'Good picks')
    .setDescription(`${note}\n\n${pickLines(picks, early)}`)
    .setFooter({ text: `${best ? 'Best' : 'Good'} picks so far: ${wins(record)}. ${DISCLAIMER}` });
}

/** One post for good picks that turned bad since they went out. The picks still count in the record. */
function buildUpdateEmbed(updates) {
  const lines = updates.map(({ record: pick, why, chance, booksLine, prizepicksLine }) => {
    const unix = Math.floor(Date.parse(pick.tip) / 1000);
    const now = [
      typeof chance === 'number' ? `Books now give ${pick.side} ${percent(chance)} at ${pick.line} (was ${percent(pick.sideChance)}).` : '',
      booksLine !== null && booksLine !== undefined && booksLine !== pick.booksLine ? `Books' line is now ${booksLine} (was ${pick.booksLine}).` : '',
      prizepicksLine !== null && prizepicksLine !== undefined && prizepicksLine !== pick.line ? `PrizePicks is now at ${prizepicksLine}.` : '',
    ].filter(Boolean).join(' ');
    return `**${pick.player}** ${pick.stat} **${pick.side} ${pick.line}**\n${gameOf(pick)}, <t:${unix}:t> (<t:${unix}:R>)\n`
      + (why === 'gone' ? '⚠️ PrizePicks and the books took this player\'s lines down. The player may be out, so check the injury report.' : `⚠️ The books no longer favor this pick. ${now}`);
  });
  return new EmbedBuilder()
    .setColor(0xd29922)
    .setTitle('Good picks update')
    .setDescription(`If you haven't used these yet, skip them.\n\n${lines.join('\n\n')}`)
    .setFooter({ text: `These picks still count in the record. ${DISCLAIMER}` });
}

const FLAGS = {
  gone: '⚠️ **Update:** PrizePicks and the books took this player\'s lines down. The player may be out.',
  turned: '⚠️ **Update:** the books no longer favor this pick.',
};

/** The same post with one pick crossed out and the reason under it. Everything else in the post stays as it was. */
function markEmbed(embed, pick, why) {
  const title = `**${pick.player}** ${pick.stat} **${pick.side} ${pick.line}**`;
  const blocks = embed.description.split('\n\n').map(block => {
    const first = block.split('\n')[0];
    if ((first !== title && first !== `~~${title}~~`) || block.includes(FLAGS[why])) return block;
    return `~~${title}~~${block.slice(first.length)}\n${FLAGS[why]}`;
  });
  return { ...embed, description: blocks.join('\n\n') };
}

/** " 🔻 48.0% at tip" for a pick that slipped under its bar or that the books went against. Nothing for the rest. */
function tipMark({ status, chance } = {}) {
  const mark = TIP_STATUS[status]?.mark;
  return mark ? ` ${mark}${typeof chance === 'number' ? ` ${tipPercent(chance)} at tip` : ''}` : '';
}

function resultLine({ pick, grade, atTip }) {
  const result = grade?.result || 'open';
  const why = result === 'open' ? 'not graded yet' : result === 'void' ? `void, ${VOID_WHY[grade.reason] || VOID_WHY.did_not_play}` : String(grade.actual);
  return `${MARKS[result]} **${pick.player}** ${pick.stat} ${pick.side} ${pick.line} (${why})${tipMark(atTip)}`;
}

/**
 * `tiers` is [{ name, rows: [{ pick, grade }], day: tally }]. Tiers without a pick that day are left out.
 * `totals` is [{ name, posted, all: tally }], the record since the first pick.
 * `atTip` is [{ status, day: tally, all: tally }]: how picks did by where the books stood just before tip. The same bet counts once.
 */
function buildRecapEmbed(day, tiers, totals, atTip = []) {
  const extras = t => [t.push && `${t.push} push`, t.void && `${t.void} void`].filter(Boolean).map(x => `, ${x}`).join('');
  const date = new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' });
  const stood = atTip.filter(t => Object.values(t.day).some(Boolean))
    .map(t => `${TIP_STATUS[t.status].mark} ${TIP_STATUS[t.status].name}: **${wins(t.day)}**, all time ${wins(t.all)}`.trim());
  return new EmbedBuilder()
    .setColor(0x8957e5)
    .setTitle(`Recap: ${date}`)
    .setDescription(tiers.filter(t => t.rows.length).map(t => `**${t.name}: ${wins(t.day)}**${extras(t.day)}\n${t.rows.map(resultLine).join('\n')}`).join('\n\n').slice(0, 4000))
    .addFields(stood.length ? [{ name: 'Where the books stood just before tip', value: stood.join('\n') }] : [])
    .addFields({ name: 'All time', value: totals.map(t => `${t.name}: **${wins(t.all)}**${rate(t.all)}, ${t.posted} posted`).join('\n') })
    .setFooter({ text: `Pushes and voids don't count in the win rate. ${DISCLAIMER}` });
}

async function channelFor(client, kind, env = process.env) {
  const { env: name, names } = CHANNELS[kind];
  if (env[name]) return client.channels.fetch(env[name]);
  const main = await client.channels.fetch(env.PICKS_CHANNEL_ID || env.CHANNEL_ID);
  const all = main.guild ? await main.guild.channels.fetch() : new Map(); // Looked up each time, so a new channel works without a restart
  const list = [...all.values()].filter(c => c?.isTextBased?.() && !c.isThread?.());
  return names.map(n => list.find(c => c.name === n)).find(Boolean) || main;
}

/** The posting functions the picks service calls. */
function createPosts(client, env = process.env) {
  const send = async (kind, embed) => (await channelFor(client, kind, env)).send({ embeds: [embed], allowedMentions: { parse: [] } });
  return {
    // `onSent` gets each message as it goes out, so it can be edited later
    picks: async (tier, picks, record, early, onSent = () => {}) => {
      for (let i = 0; i < picks.length; i += PER_POST) {
        const some = picks.slice(i, i + PER_POST);
        const embed = buildPicksEmbed(tier, some, record, early);
        const message = await send(tier, embed);
        if (message?.id) onSent({ channel: message.channelId, message: message.id, picks: some.map(p => p.id), embed: embed.toJSON() });
      }
    },
    edit: async ({ channel, message, embed }) => (await client.channels.fetch(channel)).messages.edit(message, { embeds: [embed], allowedMentions: { parse: [] } }),
    updates: async updates => {
      for (let i = 0; i < updates.length; i += PER_POST) await send('good', buildUpdateEmbed(updates.slice(i, i + PER_POST)));
    },
    recap: (...args) => send('recap', buildRecapEmbed(...args)),
  };
}

module.exports = { buildPicksEmbed, buildRecapEmbed, buildUpdateEmbed, channelFor, createPosts, markEmbed };
