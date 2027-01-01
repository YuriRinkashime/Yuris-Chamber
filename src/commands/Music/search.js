import { ActionRowBuilder, InteractionContextType, SlashCommandBuilder, StringSelectMenuBuilder } from 'discord.js';
import { prepareMusicCommand, checkQueueAccess, searchNode } from '../../music/helpers.js';
import { formatTrackDuration } from '../../music/controlPanel.js';
import { buildErrorCard, buildV2Payload, createContainer, textDisplay, truncateText } from '../../utils/componentsV2.js';
import { ExpiringMap } from '../../utils/expiringMap.js';

export const searches = new ExpiringMap(250);

export default {
  slashOnly: true,
  data: new SlashCommandBuilder().setName('search').setDescription('Pick one of five tracks to queue in voice')
    .setContexts(InteractionContextType.Guild)
    .addStringOption(o => o.setName('query').setDescription('Track or artist').setRequired(true).setMaxLength(300)),

  async execute(i) {
    if (!await prepareMusicCommand(i)) return;
    const check = await checkQueueAccess(i);
    if (!check.ok) return i.editReply(buildErrorCard('Search unavailable', check.reason, 'Check your voice channel and retry /search.'));
    const { music, voiceChannelId } = check;
    const node = searchNode(music, i.guildId);
    if (!node) return i.editReply(buildErrorCard('No audio node', 'Music is offline.', 'Try /search again in a moment.'));
    const query = i.options.getString('query', true).trim();
    const result = await music.searchWithFallback(node, query, i.user);
    const tracks = result?.tracks?.slice(0, 5);
    if (!tracks?.length) return i.editReply(buildErrorCard('No matches', 'No playable tracks were found.', 'Search by title and artist.'));
    const menu = new StringSelectMenuBuilder().setCustomId(`music_search:${i.id}`)
      .setPlaceholder('Choose a track to queue').addOptions(tracks.map(({ info }, index) => ({
        label: truncateText(info?.title, 45, 'Untitled'),
        value: String(index),
        description: `${truncateText(info?.author, 72, 'Unknown artist')} · ${info?.isStream ? 'LIVE' : formatTrackDuration(info?.duration)}`.slice(0, 100),
      })));
    const card = createContainer({ accentColor: 'music', components: [
      textDisplay(`### Search · ${truncateText(query, 100)}\nPick one track in the next 60 seconds.`),
      new ActionRowBuilder().addComponents(menu),
    ] });
    searches.set(i.id, { guildId: i.guildId, userId: i.user.id, voiceChannelId, tracks, expiresAt: Date.now() + 60_000 });
    return i.editReply(buildV2Payload(card, { edit: true, allowedMentions: { parse: [] } }));
  },
};
