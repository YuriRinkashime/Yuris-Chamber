import { InteractionContextType, MediaGalleryBuilder, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { crosshairAction, crosshairChoices } from '../../services/crosshairService.js';

const scope = o => o.setName('scope').setDescription('Library (defaults to personal)')
  .addChoices({ name: 'Personal', value: 'personal' }, { name: 'Server', value: 'server' });
const name = o => o.setName('name').setDescription('Crosshair name').setRequired(true).setAutocomplete(true);

export default {
  data: new SlashCommandBuilder().setName('crosshair').setDescription('Manage VALORANT crosshair codes')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand(s => s.setName('save').setDescription('Save or replace a crosshair')
      .addStringOption(o => o.setName('name').setDescription('Crosshair name').setRequired(true).setMaxLength(32))
      .addStringOption(o => o.setName('code').setDescription('VALORANT profile code').setRequired(true).setMaxLength(256))
      .addStringOption(scope))
    .addSubcommand(s => s.setName('get').setDescription('Copy a saved code and see its preview').addStringOption(name))
    .addSubcommand(s => s.setName('list').setDescription('List saved crosshairs').addStringOption(scope))
    .addSubcommand(s => s.setName('delete').setDescription('Remove a saved crosshair').addStringOption(name)),
  autocomplete: crosshairChoices,
  async execute(i) {
    if (!i.deferred) await i.deferReply({ flags: MessageFlags.Ephemeral });
    const { files, ...text } = await crosshairAction(i);
    const payload = { ...text, allowedMentions: { parse: [] } };
    if (files) {
      try {
        return await i.editReply({ ...payload, files });
      } catch (error) {
        if (![40005, 50013, 50035].includes(error.code)) throw error;
        payload.components = payload.components.filter(component => !(component instanceof MediaGalleryBuilder));
      }
    }
    return i.editReply(payload);
  },
};
