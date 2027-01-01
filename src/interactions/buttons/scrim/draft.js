import { PermissionFlagsBits } from 'discord.js';
import { drafts, draftCard, draftTeams, coinflip } from '../../../commands/valorant/scrim.js';
import { COMP_MAPS, pick } from '../../../config/valorant.js';
import { buildErrorCard } from '../../../utils/componentsV2.js';

export default {
  name: 'scrim',
  async execute(i, client, [action, id]) {
    const draft = drafts.get(id);
    const deny = (detail, hint) => i.reply(buildErrorCard('Draft unavailable', detail, hint, { ephemeral: true }));
    if (!draft || draft.guildId !== i.guildId) return deny('This draft has expired.', 'Start a new draft with /scrim teams.');
    if (i.user.id !== draft.creator && !i.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      return deny('Only the creator or a member with Manage Server can edit teams.', 'Ask the host to make the change.');
    }
    if (draft.busy) return deny('Another edit is in progress.', 'Wait for the teams to update.');
    const next = { ...draft };
    if (action === 'reroll') {
      next.teams = draftTeams(draft.players, draft.ranked);
      // Preserve the balance even when distinct rank weights force the same split.
      if (next.teams[0].every(id => draft.teams[0].includes(id))) next.teams.reverse();
    } else if (action === 'map') next.map = pick(COMP_MAPS);
    else if (action === 'flip') next.sides = coinflip();
    else return deny('Unknown draft control.', 'Use the buttons on the latest draft.');
    draft.busy = true;
    try {
      await i.update(draftCard(next));
      Object.assign(draft, next);
    } finally {
      draft.busy = false;
    }
  },
};
