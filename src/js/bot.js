// Answers slash commands. Runs on its own, apart from prop collection and alerts.
require('dotenv').config({ quiet: true });
const { Client, Events, GatewayIntentBits } = require('discord.js');
const { getReport, listPlayers } = require('./player_report');
const { createPropCommand } = require('./prop_command');

const PLAYER_REFRESH_MS = 12 * 3600 * 1000;
let players = [];

async function refreshPlayers() {
  try {
    players = await listPlayers();
    console.log(`[bot] ${players.length} players ready.`);
  } catch (error) {
    console.error('[bot] Could not load the player list:', error.message);
  }
}

async function main() {
  if (!process.env.DISCORD_TOKEN) throw new Error('DISCORD_TOKEN is missing from .env');
  const commands = new Map([createPropCommand({ getReport, getPlayers: () => players })].map(command => [command.definition.name, command]));
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  client.once(Events.ClientReady, () => console.log(`[bot] Online as ${client.user.tag}. Press Ctrl+C to stop.`));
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
}

if (require.main === module) main().catch(error => { console.error('[bot]', error.message); process.exitCode = 1; });
