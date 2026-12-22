// The /prop command: how a player has done against a line the user types in.
const { AttachmentBuilder, EmbedBuilder, SlashCommandBuilder } = require('discord.js');
const { MARKET_NAMES, canonicalStatType } = require('./stat_markets');
const { UserError } = require('./player_report');

const UNAVAILABLE = new Set(['Blocked Attempts', 'Fouls Drawn']); // Not in the NBA game log.
const STATS = MARKET_NAMES.filter(name => !UNAVAILABLE.has(name));
const MAX_LINE = 200;
const MAX_CHOICES = 25; // Discord's limit
const COOLDOWN_MS = 5000;

const definition = new SlashCommandBuilder()
  .setName('prop')
  .setDescription('See how a player has done against a line')
  .addStringOption(option => option.setName('player').setDescription('Player name').setRequired(true).setMaxLength(60).setAutocomplete(true))
  .addStringOption(option => option.setName('stat').setDescription('Stat, such as Points').setRequired(true).setMaxLength(40).setAutocomplete(true))
  .addNumberOption(option => option.setName('line').setDescription('The line, such as 25.5').setRequired(true).setMinValue(0).setMaxValue(MAX_LINE));

const plain = text => String(text).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/-/g, ' ').replace(/[^a-z0-9+ ]/g, '').trim();

/** Every typed word must start a word in the name. Names that begin with the text come first. */
function search(typed, items, label) {
  const wanted = plain(typed);
  const parts = wanted.split(/\s+/).filter(Boolean);
  return items
    .filter(item => parts.every(part => plain(label(item)).split(/[\s+]+/).concat(plain(label(item))).some(word => word.startsWith(part))))
    .sort((a, b) => plain(label(b)).startsWith(wanted) - plain(label(a)).startsWith(wanted))
    .slice(0, MAX_CHOICES);
}

function suggestions(focused, players) {
  if (focused.name === 'stat') return search(focused.value, STATS, name => name).map(name => ({ name, value: name }));
  return search(focused.value, players, player => player.name)
    .map(player => ({ name: player.team ? `${player.name} (${player.team})` : player.name, value: String(player.id) }));
}

function record({ games, over, under, tie }) {
  const tied = tie ? `, ${tie} tied` : '';
  return `**${over}** over, **${under}** under${tied}\n${Math.round((over / games) * 100)}% over in ${games} game${games === 1 ? '' : 's'}`;
}

function buildPropEmbed(report) {
  const season = report.windows.at(-1);
  const note = report.currentSeason ? '' : `\nNo games yet this season. These are from ${report.season}.`;
  return new EmbedBuilder()
    .setColor(0x338ced)
    .setTitle(`${report.player.name}${report.player.team ? ` (${report.player.team})` : ''}: ${report.stat} ${report.line}`)
    .setDescription(`Averages **${season.average}** in **${season.minutes}** minutes. Median **${season.median}**.${note}`)
    .addFields(
      ...report.windows.map(window => ({ name: window.label, value: `${record(window)}\nAverage ${window.average}`, inline: true })),
      ...report.splits.map(split => ({ name: split.label, value: `${record(split)}\nAverage ${split.average}`, inline: true })),
    )
    .setImage('attachment://report.png')
    .setFooter({ text: 'Past games only, not a prediction. Source: NBA.com' })
    .setTimestamp(new Date(report.fetchedAt));
}

const ordinal = n => `${n}${n % 100 >= 10 && n % 100 <= 20 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th')}`;

/** Count from the nearer end: 4th fewest, or 3rd most. */
function place([, rank, teams]) {
  const low = rank <= (teams + 1) / 2;
  const number = low ? rank : teams + 1 - rank;
  return `${number === 1 ? '' : `${ordinal(number)} `}${low ? 'fewest' : 'most'}`;
}

/** The next opponent, or null when there is nothing to show. */
function buildMatchupEmbed(report, hasShots) {
  const { game, defense, position, plays = [] } = report.matchup || {};
  if (!hasShots && !defense) return null;
  const embed = new EmbedBuilder().setColor(0x338ced).setFooter({ text: 'This season\'s games. Context, not a prediction. Source: NBA.com' });
  if (game) embed.setTitle(`Next: ${game.home ? 'vs' : '@'} ${game.opponent}`).setDescription(`<t:${Math.floor(Date.parse(game.start) / 1000)}:f>`);
  else embed.setTitle('Shot chart');
  if (defense) {
    const lines = [`**${defense[0].toFixed(1)}** a game to all players, ${place(defense)}`];
    if (position) lines.push(`**${position.allows[0].toFixed(1)}** per 36 minutes to ${position.label}, ${place(position.allows)}`);
    embed.addFields({ name: `${report.stat} ${game.opponent} allows`, value: lines.join('\n') });
  }
  if (plays.length) {
    embed.addFields({ name: 'Main play types', value: plays.map(play => {
      const against = play.allows ? ` ${game.opponent} allows ${play.allows[0].toFixed(2)}, ${place(play.allows)}.` : '';
      return `**${play.label}** (${Math.round(play.share * 100)}% of plays): ${play.points.toFixed(2)} points each.${against}`;
    }).join('\n') });
  }
  if (hasShots) embed.setImage('attachment://shots.png');
  return embed;
}

function createPropCommand({ getReport, getPlayers, log = console.error, now = Date.now }) {
  const lastUse = new Map();
  return {
    definition,
    async autocomplete(interaction) {
      try {
        await interaction.respond(suggestions(interaction.options.getFocused(true), getPlayers()));
      } catch (error) {
        log('[prop] Suggestions failed:', error.message); // The user can still type a full name.
      }
    },
    async execute(interaction) {
      const user = interaction.user.id;
      const wait = COOLDOWN_MS - (now() - (lastUse.get(user) ?? -Infinity));
      if (wait > 0) {
        await interaction.reply({ content: `Try again in ${Math.ceil(wait / 1000)} seconds.`, flags: 64 }); // 64: only they see it
        return;
      }
      for (const [id, time] of lastUse) if (now() - time > COOLDOWN_MS) lastUse.delete(id);
      lastUse.set(user, now());
      await interaction.deferReply(); // Discord allows 3 seconds for a first answer. NBA.com can take longer.
      try {
        const stat = canonicalStatType(interaction.options.getString('stat', true));
        if (!stat || UNAVAILABLE.has(stat)) throw new UserError('That stat is not supported. Pick one from the list.');
        const { report, chart, shots } = await getReport({
          player: interaction.options.getString('player', true), stat, line: interaction.options.getNumber('line', true),
        });
        const text = `${report.player.name}'s last ${report.games.length} games against a line of ${report.line}: ${report.games.map(game => game.value).join(', ')} (newest first)`;
        const files = [new AttachmentBuilder(chart, { name: 'report.png', description: text })];
        if (shots) files.push(new AttachmentBuilder(shots, { name: 'shots.png', description: `Where ${report.player.name} shoots from this season` }));
        await interaction.editReply({
          embeds: [buildPropEmbed(report), buildMatchupEmbed(report, Boolean(shots))].filter(Boolean),
          files,
          allowedMentions: { parse: [] },
        });
      } catch (error) {
        if (!(error instanceof UserError)) log('[prop] Failed:', error.message);
        const content = error instanceof UserError ? error.message : 'NBA stats are not responding. Try again in a few minutes.';
        await interaction.editReply({ content, allowedMentions: { parse: [] } });
      }
    },
  };
}

module.exports = { STATS, buildMatchupEmbed, buildPropEmbed, createPropCommand, definition, suggestions };
