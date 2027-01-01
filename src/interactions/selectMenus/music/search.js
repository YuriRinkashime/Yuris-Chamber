import { searches } from '../../../commands/Music/search.js';
import { checkQueueAccess } from '../../../music/helpers.js';
import { buildErrorCard, buildV2Payload, createContainer, textDisplay, truncateText } from '../../../utils/componentsV2.js';

export default {
  name: 'music_search',
  async execute(i, client, [id]) {
    const session = searches.get(id);
    const index = i.values?.[0];
    const track = /^[0-4]$/.test(index) && session?.tracks[index];
    if (!track || session.guildId !== i.guildId || session.userId !== i.user.id) {
      return i.reply(buildErrorCard('Selection unavailable', 'This menu expired or belongs to another member.', 'Run /search for a fresh list.', { ephemeral: true }));
    }
    // Consume before the first await so a double click cannot queue twice.
    searches.delete(id);
    await i.deferUpdate();
    const check = await checkQueueAccess(i);
    if (!check.ok || check.voiceChannelId !== session.voiceChannelId) {
      return i.editReply(buildErrorCard('Cannot queue track', check.reason ?? 'Your voice channel changed.', 'Run /search in your current voice channel.'));
    }
    const player = await check.music.getOrCreatePlayer({
      guildId: i.guildId, voiceChannelId: check.voiceChannelId, textChannelId: i.channelId,
    });
    const started = await check.music.enqueue(player, track, check.guildMusicConfig);
    const card = createContainer({ accentColor: 'music', components: [
      textDisplay(`### ${started ? 'Playing' : 'Queued'}\n${truncateText(track.info?.title, 120, 'Untitled')}`),
    ] });
    return i.editReply(buildV2Payload(card, { edit: true, allowedMentions: { parse: [] } }));
  },
};
