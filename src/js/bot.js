// Answers slash commands. Runs on its own, apart from prop collection and alerts.
require('dotenv').config({ quiet: true });
const { Client, Events, GatewayIntentBits } = require('discord.js');
const { getReport, listPlayers, refreshMatchups } = require('./player_report');
const { createPropCommand } = require('./prop_command');
const { createPosts } = require('./posts');
const { createLineArchive } = require('./line_archive');
const { createPicksService, files } = require('./picks_service');
const { createResultsCommand } = require('./results_command');

const PLAYER_REFRESH_MS = 12 * 3600 * 1000;
const TABLE_RETRY_MS = 3600 * 1000;
let players = [];

async function refreshPlayers() {
  try {
    players = await listPlayers();
    console.log(`[bot] ${players.length} players ready.`);
  } catch (error) {
    // On a cloud server this usually means NBA.com is not answering that server. /prop then needs another stats source.
    console.error('[bot] Could not load the player list from NBA.com:', error.message);
  }
}

/** Tables for the matchup section of /prop. Anything that failed is tried again in an hour. */
async function refreshTables() {
  let failed;
  try {
    failed = Object.entries(await refreshMatchups()).filter(([, result]) => result !== 'ok').map(([name, result]) => `${name} (${result})`);
  } catch (error) { failed = [error.message]; }
  if (failed.length) console.error('[bot] Matchup tables not loaded:', failed.join('; '));
  else console.log('[bot] Matchup tables ready.');
  setTimeout(refreshTables, failed.length ? TABLE_RETRY_MS : PLAYER_REFRESH_MS).unref();
}

async function main() {
  if (!process.env.DISCORD_TOKEN) throw new Error('DISCORD_TOKEN is missing from .env');
  const commands = new Map([createPropCommand({ getReport, getPlayers: () => players }), createResultsCommand({ files })].map(command => [command.definition.name, command]));
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  client.once(Events.ClientReady, () => {
    console.log(`[bot] Online as ${client.user.tag}. Press Ctrl+C to stop.`);
    if (!process.env.PROPLINE_API_KEY) { console.log('[picks] Off: PROPLINE_API_KEY is not set.'); return; }
    // Posting stays off unless POST_PICKS=true. Picks are still locked and graded, so the record builds either way.
    const posts = process.env.POST_PICKS === 'true' ? createPosts(client) : null;
    // Line history is off unless SAVE_LINES=true. It uses the same responses and can never stop a pick.
    const lineArchive = process.env.SAVE_LINES === 'true' ? createLineArchive({ folder: files.lines }) : null;
    if (lineArchive) console.log('[lines] Saving each check for later.');
    createPicksService({ posts, lineArchive }).start();
  });
  client.on(Events.Error, error => console.error('[bot] Discord error:', error.message));
  client.on(Events.InteractionCreate, async interaction => {
    const command = commands.get(interaction.commandName);
    if (!command) return;
    try {
      if (interaction.isAutocomplete()) await command.autocomplete(interaction);
      else if (interaction.isChatInputCommand()) await command.execute(interaction);
    } catch (error) { // For example, the reply was deleted before it was filled in.
      console.error('[bot] Command failed:', error.message);
    }
  });
  await refreshPlayers();
  setInterval(refreshPlayers, PLAYER_REFRESH_MS).unref();
  await client.login(process.env.DISCORD_TOKEN);
  refreshTables();
}

if (require.main === module) main().catch(error => { console.error('[bot]', error.message); process.exitCode = 1; });
