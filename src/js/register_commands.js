// Adds the slash commands to the server that holds CHANNEL_ID. Run once, and again when a command changes.
// Other commands already on the server are left alone.
require('dotenv').config({ quiet: true });
const { REST, Routes } = require('discord.js');
const { definition: prop } = require('./prop_command');
const { definition: results } = require('./results_command');

async function register({ rest, channelId, definitions = [prop, results] }) {
  const application = await rest.get(Routes.currentApplication());
  const channel = await rest.get(Routes.channel(channelId));
  if (!channel.guild_id) throw new Error('CHANNEL_ID must be a channel in a server');
  for (const command of definitions) await rest.post(Routes.applicationGuildCommands(application.id, channel.guild_id), { body: command.toJSON() });
  return definitions.map(command => `/${command.name}`);
}

async function main() {
  const { DISCORD_TOKEN, CHANNEL_ID } = process.env;
  if (!DISCORD_TOKEN || !CHANNEL_ID) throw new Error('DISCORD_TOKEN and CHANNEL_ID are required in .env');
  const added = await register({ rest: new REST({ version: '10' }).setToken(DISCORD_TOKEN), channelId: CHANNEL_ID });
  console.log(`[register] Ready: ${added.join(', ')}`);
}

if (require.main === module) main().catch(error => { console.error('[register]', error.message); process.exitCode = 1; });
module.exports = { register };
