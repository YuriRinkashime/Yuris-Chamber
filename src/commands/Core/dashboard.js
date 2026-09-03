import {
  SlashCommandBuilder,
  MessageFlags,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} from 'discord.js';

function ownerIds() {
  return String(process.env.OWNER_IDS || process.env.OWNER_ID || '')
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export default {
  data: new SlashCommandBuilder()
    .setName('dashboard')
    .setDescription('Owner only — open the bot web dashboard'),

  category: 'Core',

  async execute(interaction) {
    const owners = ownerIds();
    if (!owners.length || !owners.includes(interaction.user.id)) {
      return interaction.reply({
        content: '❌ Owner only.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const base =
      process.env.DASHBOARD_PUBLIC_URL ||
      process.env.DASHBOARD_URL ||
      process.env.PANEL_URL ||
      process.env.WEB_URL ||
      'https://yurischamber.apps.bot-hosting.cloud';
    const url = String(base).replace(/\/$/, '') + '/panel/login';

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setLabel('Open dashboard')
        .setStyle(ButtonStyle.Link)
        .setURL(url),
    );

    return interaction.reply({
      content: `🛠 **Yuri's Chamber Dashboard**\n\`${url}\``,
      components: [row],
      flags: MessageFlags.Ephemeral,
    });
  },
};
