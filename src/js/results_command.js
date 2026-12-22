// /results: the pick record so far, with the full page attached. Only the person who asks sees the reply.
const { AttachmentBuilder, MessageFlags, SlashCommandBuilder } = require('discord.js');
const { text, writeResults } = require('./picks_results');

const definition = new SlashCommandBuilder()
  .setName('results')
  .setDescription('The experimental picks\' record so far, split by each saved detail');

function createResultsCommand({ files, write = writeResults, log = console.error }) {
  return {
    definition,
    async execute(interaction) {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral }); // Discord allows 3 seconds for a first answer
      try {
        const { summary, file } = write(files);
        await interaction.editReply({
          content: text(summary).slice(0, 1900),
          files: [new AttachmentBuilder(file, { name: 'pick-record.html' })],
          allowedMentions: { parse: [] },
        });
      } catch (error) {
        log('[results]', error.message);
        await interaction.editReply({ content: 'The record could not be read right now.' });
      }
    },
  };
}

module.exports = { createResultsCommand, definition };
