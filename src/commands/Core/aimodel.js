import {
  SlashCommandBuilder,
  MessageFlags,
} from 'discord.js';
import {
  listAiModels,
  findAiModel,
  getUserAiPrefs,
  saveUserAiPrefs,
  resolveUserModel,
  getAiConfig,
  reloadAiModels,
} from '../../services/aiService.js';

export default {
  data: new SlashCommandBuilder()
    .setName('aimodel')
    .setDescription('View or set YOUR AI model (keeps the same chat history)')
    .addStringOption((o) =>
      o
        .setName('model')
        .setDescription('Model to use (type to search, or leave empty for list)')
        .setRequired(false)
        .setAutocomplete(true),
    ),

  category: 'utility',

  async autocomplete(interaction) {
    try {
      await reloadAiModels(interaction.client).catch(() => null);
      const focused = interaction.options.getFocused(true);
      const q = String(focused.value || '').toLowerCase();
      const models = listAiModels().filter((m) => !m.maintenance);
      let choices = models.map((m) => ({
        name: `${m.label}`.slice(0, 100),
        value: m.id,
      }));
      choices.unshift({ name: '⭐ Server default (reset)', value: 'default' });
      if (q) {
        choices = choices.filter(
          (c) =>
            c.name.toLowerCase().includes(q) ||
            c.value.toLowerCase().includes(q),
        );
      }
      await interaction.respond(choices.slice(0, 25));
    } catch (_) {
      await interaction.respond([]).catch(() => null);
    }
  },

  async execute(interaction) {
    const client = interaction.client;
    await reloadAiModels(client).catch(() => null);
    const guildId = interaction.guildId || process.env.GUILD_ID;
    const userId = interaction.user.id;
    const pick = interaction.options.getString('model');
    const server = await getAiConfig(client, guildId);
    const serverModel =
      findAiModel(server.modelId) || findAiModel(server.model) || null;
    const serverLabel = serverModel
      ? `${serverModel.label} (\`${serverModel.id}\`)`
      : `\`${server.modelId || server.model || 'none'}\``;

    if (pick) {
      if (pick === 'default') {
        await saveUserAiPrefs(client, guildId, userId, { modelId: null });
        return interaction.reply({
          content:
            `✅ Using **server default**: ${serverLabel}\n` +
            `_Chat history is kept — only the model changes._`,
          flags: MessageFlags.Ephemeral,
        });
      }
      const m = findAiModel(pick);
      if (!m || m.enabled === false) {
        return interaction.reply({
          content: 'Unknown or disabled model. Use `/aimodel` to list available ones.',
          flags: MessageFlags.Ephemeral,
        });
      }
      if (m.maintenance) {
        return interaction.reply({
          content: `⚠ **${m.label}** is under maintenance. Pick another model or use server default.`,
          flags: MessageFlags.Ephemeral,
        });
      }
      await saveUserAiPrefs(client, guildId, userId, { modelId: m.id });
      return interaction.reply({
        content:
          `✅ Your AI model is now **${m.label}** (\`${m.id}\`).\n` +
          `${m.vision ? '👁 Vision' : '📝 Text'} · ${m.note || m.provider}\n` +
          `**Server default:** ${serverLabel}\n` +
          `_Same conversation history — only the engine changes._`,
        flags: MessageFlags.Ephemeral,
      });
    }

    const current = await resolveUserModel(client, guildId, userId);
    const prefs = await getUserAiPrefs(client, guildId, userId);
    const lines = listAiModels()
      .map((m) => {
        const tags = [];
        if (m.id === current.id) tags.push('**you**');
        if (m.id === server.modelId) tags.push('**server default**');
        if (m.maintenance) tags.push('_maintenance_');
        const tag = tags.length ? ` ← ${tags.join(', ')}` : '';
        return `• **${m.label}** — \`${m.id}\`${tag}${m.note ? `\n  _${m.note}_` : ''}`;
      })
      .join('\n');

    return interaction.reply({
      content:
        `**Your AI model:** ${current.label} (\`${current.id}\`)\n` +
        `Source: ${prefs.modelId ? 'your override' : '⭐ server default'}\n` +
        `**Server default:** ${serverLabel}\n\n` +
        `**Available models**\n${lines || '_none enabled_'}\n\n` +
        `Switch: \`/aimodel model:\` · Reset: \`/aimodel model: Server default\``,
      flags: MessageFlags.Ephemeral,
    });
  },
};
