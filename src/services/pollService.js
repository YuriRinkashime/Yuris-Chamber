import { Mutex } from '../utils/mutex.js';
import { trackTask } from '../utils/taskTimers.js';
import { isServerAdmin } from '../utils/permissionGuard.js';
import { getBotOwners } from '../config/bot.js';
import {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} from 'discord.js';
import {
  buildV2Payload,
  createContainer,
  isLegacyV2EditError,
  isLegacyV2Message,
  renderProgressBar,
  separator,
  textDisplay,
  truncateText,
} from '../utils/componentsV2.js';
import { logger } from '../utils/logger.js';

const ACTIVE_KEY = 'polls:active';
const ENDED_KEY = 'polls:ended';

function pollKey(pollId) {
  return `poll:${pollId}`;
}

function bar(pct, width = 10) {
  return renderProgressBar(pct, 100, width, { filledChar: '▰', emptyChar: '▱' });
}

export function getPollStats(poll) {
  const options = (poll?.options || []).map((o) => ({
    label: o.label,
    votes: (o.votes || []).length,
  }));
  const total = options.reduce((s, o) => s + o.votes, 0);
  const max = Math.max(0, ...options.map((o) => o.votes));
  const winners =
    max === 0 ? [] : options.filter((o) => o.votes === max).map((o) => o.label);
  return { options, total, max, winners };
}

export async function savePoll(client, poll) {
  const key = pollKey(poll.id);
  const created = await client.db.updateAtomic(key, current => current ? undefined : poll);
  if (!created) throw new Error('Duplicate poll ID');
  try {
    await client.db.updateAtomic(ACTIVE_KEY, ids => [...new Set([...(ids ?? []), poll.id])]);
  } catch (error) {
    await client.db.delete(key);
    throw error;
  }
}

export async function getPoll(client, pollId) {
  return client.db.get(pollKey(pollId));
}

export function removeActive(client, pollId) {
  return client.db.updateAtomic(ACTIVE_KEY, ids => (ids ?? []).filter(id => id !== pollId));
}

function pushEnded(client, pollId) {
  return client.db.updateAtomic(ENDED_KEY, ids =>
    [pollId, ...(ids ?? []).filter(id => id !== pollId)].slice(0, 80));
}

function removeEnded(client, pollId) {
  return client.db.updateAtomic(ENDED_KEY, ids => (ids ?? []).filter(id => id !== pollId));
}

export async function listActivePolls(client, { verifyDiscord = false } = {}) {
  if (!client?.db) return [];
  const ids = (await client.db.get(ACTIVE_KEY, [])) || [];
  const out = [];
  const loaded = [];
  for (const id of ids) {
    const p = await getPoll(client, id);
    if (!p) {
      await removeActive(client, id);
      continue;
    }
    if (p.ended) {
      if (p.deliveryPending) continue;
      await pushEnded(client, id);
      await removeActive(client, id);
      continue;
    }
    loaded.push(p);
  }
  if (verifyDiscord && client.channels && loaded.length) {
    const checks = await Promise.all(
      loaded.map(async (p) => {
        const exists = await discordPollMessageExists(client, p);
        if (!exists) {
          await deletePoll(client, p.id);
          return null;
        }
        return p;
      }),
    );
    for (const p of checks) if (p) out.push(p);
  } else {
    out.push(...loaded);
  }
  return out.sort((a, b) => (a.endsAt || 0) - (b.endsAt || 0));
}

export async function listEndedPolls(client, { verifyDiscord = false } = {}) {
  if (!client?.db) return [];
  const ids = (await client.db.get(ENDED_KEY, [])) || [];
  const loaded = [];
  for (const id of ids) {
    const p = await getPoll(client, id);
    if (!p) {
      await removeEnded(client, id);
      continue;
    }
    loaded.push(p);
  }
  const out = [];
  if (verifyDiscord && client.channels && loaded.length) {
    const checks = await Promise.all(
      loaded.map(async (p) => {
        const exists = await discordPollMessageExists(client, p);
        if (!exists) {
          await deletePoll(client, p.id);
          return null;
        }
        return p;
      }),
    );
    for (const p of checks) if (p) out.push(p);
  } else {
    out.push(...loaded);
  }
  return out.sort(
    (a, b) => (b.endedAt || b.endsAt || 0) - (a.endedAt || a.endsAt || 0),
  );
}

export function buildOwnerPollCard(poll, { note = null } = {}) {
  const { options, total, winners, max } = getPollStats(poll);
  const lines = options.map((o, i) => {
    const pct = total ? Math.round((o.votes / total) * 100) : 0;
    return `**${i + 1}.** ${o.label}\n\`${bar(pct)}\` **${o.votes}** (${pct}%)`;
  });

  let result = '';
  if (poll.ended) {
    if (max === 0) result = '\n\n**Result:** No votes.';
    else if (winners.length === 1)
      result = `\n\n🏆 **Winner:** ${winners[0]} (${max})`;
    else result = `\n\n🤝 **Tie:** ${winners.join(', ')} (${max} each)`;
  }

  const status = poll.ended
    ? 'Ended'
    : poll.endsAt
      ? `Ends <t:${Math.floor(poll.endsAt / 1000)}:R> (<t:${Math.floor(poll.endsAt / 1000)}:f>)`
      : '—';

  return new EmbedBuilder()
    .setColor(poll.ended ? 0x2ecc71 : 0xff4655)
    .setTitle(
      poll.ended
        ? `📊 Poll ended · ${poll.question}`
        : `📊 Poll · ${poll.question}`,
    )
    .setDescription((note ? `*${note}*\n\n` : '') + lines.join('\n\n') + result)
    .addFields(
      { name: 'Status', value: status, inline: true },
      { name: 'Total votes', value: String(total), inline: true },
      { name: 'Channel', value: `<#${poll.channelId}>`, inline: true },
    )
    .setFooter({ text: 'Owner card · edits in place (not a new DM each vote)' })
    .setTimestamp();
}

export function buildOwnerControlButtons(poll) {
  if (poll.ended) return [];
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`poll_edit:${poll.id}`)
        .setLabel('Edit poll')
        .setStyle(ButtonStyle.Secondary)
        .setEmoji('✏️'),
      new ButtonBuilder()
        .setCustomId(`poll_end:${poll.id}`)
        .setLabel('End poll')
        .setStyle(ButtonStyle.Danger)
        .setEmoji('⏹️'),
    ),
  ];
}

export function buildOwnerPollV2Payload(poll, { note = null, edit = false } = {}) {
  const { options, total, winners, max } = getPollStats(poll);
  const lines = options.map((o, i) => {
    const pct = total ? Math.round((o.votes / total) * 100) : 0;
    return `**${i + 1}.** ${o.label}\n\`${bar(pct)}\` **${o.votes}** (${pct}%)`;
  });

  let result = '';
  if (poll.ended) {
    if (max === 0) result = '\n\n**Result:** No votes.';
    else if (winners.length === 1) result = `\n\n🏆 **Winner:** ${winners[0]} (${max})`;
    else result = `\n\n🤝 **Tie:** ${winners.join(', ')} (${max} each)`;
  }

  const status = poll.ended
    ? '🔒 Closed'
    : poll.endsAt
      ? `⏱️ Ends <t:${Math.floor(poll.endsAt / 1000)}:R>`
      : '🗳️ Open';

  const parts = [
    textDisplay(
      `### ${poll.ended ? '🔒 Poll Ended' : '📊 Owner Poll Live View'} · ${truncateText(poll.question, 200)}${note ? `\n*${truncateText(note, 120)}*` : ''}`,
      360,
    ),
    separator(),
    textDisplay(`${lines.join('\n\n')}${result}`, 2600),
    textDisplay(`${status}  ·  🗳️ **${total}** total vote${total === 1 ? '' : 's'}  ·  <#${poll.channelId}>`, 240),
  ];

  const controls = buildOwnerControlButtons(poll);
  if (controls.length) {
    parts.push(separator(), ...controls);
  }
  parts.push(textDisplay('-# Owner card · updates in place', 100));

  const container = createContainer({
    accentColor: poll.ended ? 'success' : 'valorant',
    components: parts,
  });

  return buildV2Payload(container, { edit, allowedMentions: { parse: [] } });
}

export function upsertOwnerPollCard(client, poll, options = {}) {
  return Mutex.runExclusive('poll-card:' + poll.id, async () => {
    const latest = await getPoll(client, poll.id);
    if (latest) await updateCard(client, latest, options);
  });
}

async function updateCard(client, poll, { note = null }) {
  const ids = getBotOwners();
  if (!ids.length || !client?.users) return;

  poll.ownerNotify = poll.ownerNotify || {};
  const original = JSON.stringify(poll.ownerNotify);

  for (const ownerId of ids) {
    try {
      const user = await client.users.fetch(ownerId).catch(() => null);
      if (!user) continue;

      const existingId = poll.ownerNotify[ownerId];
      if (existingId) {
        const dm = await user.createDM().catch(() => null);
        const msg = dm
          ? await dm.messages.fetch(existingId).catch(() => null)
          : null;
        if (msg) {
          if (isLegacyV2Message(msg)) {
            await msg.edit({
              embeds: [buildOwnerPollCard(poll, { note })],
              components: buildOwnerControlButtons(poll),
            });
          } else {
            try {
              await msg.edit(buildOwnerPollV2Payload(poll, { note, edit: true }));
            } catch (error) {
              if (!isLegacyV2EditError(error, msg)) throw error;
              await msg.edit({
                embeds: [buildOwnerPollCard(poll, { note })],
                components: buildOwnerControlButtons(poll),
              });
            }
          }
          continue;
        }
        delete poll.ownerNotify[ownerId];
      }

      const sent = await user
        .send(buildOwnerPollV2Payload(poll, { note }))
        .catch(() => null);
      if (sent) poll.ownerNotify[ownerId] = sent.id;
    } catch (e) {
      logger.debug(`owner poll card ${ownerId}:`, e?.message || e);
    }
  }

  if (JSON.stringify(poll.ownerNotify) === original) return;
  await client.db.updateAtomic(pollKey(poll.id), current =>
    current ? { ...current, ownerNotify: poll.ownerNotify } : undefined);
}

/** Legacy public poll embed (kept for safe editing of pre-V2 poll messages) */
export function buildPollEmbed(poll, { final = false } = {}) {
  const { options, total, winners, max } = getPollStats(poll);
  const reveal = final || poll.ended === true;
  const showCounts = reveal || poll.showCounts === true;

  let lines;
  if (showCounts) {
    lines = options.map((o, i) => {
      const pct = total ? Math.round((o.votes / total) * 100) : 0;
      let medal = `**${i + 1}.** `;
      if (reveal && max > 0 && o.votes === max) {
        if (poll.resolvedWinner && poll.resolvedWinner === o.label) medal = '🏆 ';
        else if (winners.length === 1) medal = '🏆 ';
        else medal = '🤝 ';
      }
      return `${medal}**${o.label}**\n\`${bar(pct)}\` **${o.votes}** · ${pct}%`;
    });
  } else {
    lines = options.map((o, i) => `**${i + 1}.** ${o.label}`);
  }

  let winnerLine = '';
  if (reveal) {
    if (max === 0) winnerLine = '\n\n**Result:** No votes cast.';
    else if (poll.resolvedWinner) {
      winnerLine = `\n\n🏆 **Winner: ${poll.resolvedWinner}** (${max} vote${max === 1 ? '' : 's'}${poll.tieBreakApplied ? ' · tie-break' : ''})`;
    } else if (winners.length === 1)
      winnerLine = `\n\n🏆 **Winner: ${winners[0]}** (${max} vote${max === 1 ? '' : 's'})`;
    else
      winnerLine = `\n\n🤝 **Tie:** ${winners.join(' · ')} (${max} each)`;
  }

  const ends = poll.endsAt
    ? `<t:${Math.floor(poll.endsAt / 1000)}:R>\n<t:${Math.floor(poll.endsAt / 1000)}:f>`
    : '—';

  const footerLive = showCounts
    ? "Yuri's Chamber · live vote counts"
    : "Yuri's Chamber · votes hidden until end · change vote anytime";

  return new EmbedBuilder()
    .setColor(reveal ? 0x2ecc71 : 0xff4655)
    .setTitle(reveal ? `Poll closed · ${poll.question}` : `📊 ${poll.question}`)
    .setDescription(lines.join('\n\n') + winnerLine)
    .addFields(
      {
        name: reveal ? 'Closed' : '⏱ Ends',
        value: reveal
          ? poll.endedAt
            ? `<t:${Math.floor(poll.endedAt / 1000)}:f>`
            : 'Closed'
          : ends,
        inline: true,
      },
      {
        name: reveal || showCounts ? 'Total votes' : 'Options',
        value: reveal || showCounts ? `**${total}**` : `**${options.length}** choices`,
        inline: true,
      },
      {
        name: 'Status',
        value: reveal ? '🔒 Closed' : '🗳️ Open',
        inline: true,
      },
    )
    .setFooter({ text: reveal ? "Yuri's Chamber · results" : footerLive })
    .setTimestamp(reveal ? new Date(poll.endedAt || Date.now()) : new Date());
}

export function buildPollText(poll, { final = false } = {}) {
  const { options, total, winners, max } = getPollStats(poll);
  const reveal = final || poll.ended === true;
  const showCounts = reveal || poll.showCounts === true;
  const lines = options.map((o, i) => {
    if (showCounts) {
      const pct = total ? Math.round((o.votes / total) * 100) : 0;
      return `**${i + 1}.** ${o.label} — **${o.votes}** (${pct}%)`;
    }
    return `**${i + 1}.** ${o.label}`;
  });
  let head = reveal ? `**Poll closed:** ${poll.question}` : `**📊 ${poll.question}**`;
  if (!reveal && poll.endsAt) head += `\nEnds <t:${Math.floor(poll.endsAt / 1000)}:R>`;
  let foot = '';
  if (reveal) {
    if (poll.resolvedWinner) foot = `\n\n🏆 **Winner: ${poll.resolvedWinner}**`;
    else if (winners.length === 1) foot = `\n\n🏆 **Winner: ${winners[0]}**`;
    else if (winners.length > 1) foot = `\n\n🤝 **Tie:** ${winners.join(' · ')}`;
    else foot = '\n\nNo votes.';
  }
  return `${head}\n\n${lines.join('\n')}${foot}`.slice(0, 2000);
}

/** Legacy (pre-V2) poll message payload used strictly as fallback when editing old messages. */
export function buildLegacyPollMessagePayload(poll, { final = false, disabled = false } = {}) {
  const style = (poll.displayStyle || 'embed').toLowerCase();
  const components = buildPollButtons(poll, disabled || poll.ended === true);
  if (style === 'text') {
    return { content: buildPollText(poll, { final }), embeds: [], components };
  }
  if (style === 'both') {
    return {
      content: buildPollText(poll, { final }),
      embeds: [buildPollEmbed(poll, { final })],
      components,
    };
  }
  return { content: null, embeds: [buildPollEmbed(poll, { final })], components };
}

/** Primary Components V2 public poll card payload. */
export function buildPollMessagePayload(poll, { final = false, disabled = false, edit = false } = {}) {
  const { options, total, winners, max } = getPollStats(poll);
  const reveal = final || poll.ended === true;
  const showCounts = reveal || poll.showCounts === true;

  const optionLines = options.map((o, i) => {
    const pct = total ? Math.round((o.votes / total) * 100) : 0;
    if (showCounts) {
      let prefix = `**${i + 1}.**`;
      if (reveal && max > 0 && o.votes === max) {
        if (poll.resolvedWinner && poll.resolvedWinner === o.label) prefix = '🏆';
        else if (winners.length === 1) prefix = '🏆';
        else prefix = '🤝';
      }
      return `${prefix} **${truncateText(o.label, 80)}**\n\`${bar(pct)}\` **${o.votes}** · ${pct}%`;
    }
    return `**${i + 1}.** ${truncateText(o.label, 80)}`;
  });

  let resultLine = '';
  if (reveal) {
    if (max === 0) {
      resultLine = '\n\n**Result:** No votes cast.';
    } else if (poll.resolvedWinner) {
      resultLine = `\n\n🏆 **Winner: ${poll.resolvedWinner}** (${max} vote${max === 1 ? '' : 's'}${poll.tieBreakApplied ? ' · tie-break' : ''})`;
    } else if (winners.length === 1) {
      resultLine = `\n\n🏆 **Winner: ${winners[0]}** (${max} vote${max === 1 ? '' : 's'})`;
    } else {
      resultLine = `\n\n🤝 **Tie:** ${winners.join(' · ')} (${max} each)`;
    }
  }

  const timeMeta = reveal
    ? (poll.endedAt ? `🔒 Closed <t:${Math.floor(poll.endedAt / 1000)}:f>` : '🔒 Closed')
    : (poll.endsAt
      ? `⏱️ Ends <t:${Math.floor(poll.endsAt / 1000)}:R> (<t:${Math.floor(poll.endsAt / 1000)}:f>)`
      : '🗳️ Open');

  const voteMeta = `🗳️ **${total}** total vote${total === 1 ? '' : 's'}`;
  const statusMeta = reveal ? 'Status: **Closed**' : (showCounts ? 'Mode: **Live counts**' : 'Mode: **Hidden until close**');

  const voteRows = buildPollButtons(poll, disabled || reveal);
  const controlRows = reveal ? [] : buildOwnerControlButtons(poll);

  const footerText = reveal
    ? 'BANORANT CAFE Polls · Final results'
    : showCounts
      ? 'BANORANT CAFE Polls · Live vote counts · Click any option to vote or change vote'
      : 'BANORANT CAFE Polls · Votes hidden until close · Change vote anytime';

  const container = createContainer({
    accentColor: reveal ? 'success' : 'valorant',
    components: [
      textDisplay(
        `### ${reveal ? '🔒 Poll Closed' : '📊 Poll'} · ${truncateText(poll.question, 200)}`,
        260,
      ),
      separator(),
      textDisplay(`${optionLines.join('\n\n')}${resultLine}`, 2600),
      textDisplay(`${timeMeta}\n${voteMeta}  ·  ${statusMeta}`, 300),
      separator(),
      ...voteRows,
      ...controlRows,
      textDisplay(`-# ${footerText}`, 160),
    ],
  });

  return buildV2Payload(container, { edit, allowedMentions: { parse: [] } });
}

export function buildPollButtons(poll, disabled = false) {
  const rows = [];
  let row = new ActionRowBuilder();
  const { max } = getPollStats(poll);
  const reveal = disabled || poll.ended === true;

  poll.options.forEach((o, i) => {
    if (i > 0 && i % 5 === 0) {
      rows.push(row);
      row = new ActionRowBuilder();
    }
    const n = o.votes?.length || 0;
    const show = reveal || poll.showCounts === true;
    const label = show
      ? `${String(o.label).slice(0, 36)} (${n})`.slice(0, 45)
      : String(o.label).slice(0, 45);

    let style = ButtonStyle.Secondary;
    if (reveal && max > 0 && n === max) style = ButtonStyle.Success;
    else if (!reveal) style = ButtonStyle.Primary;

    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`poll_vote:${poll.id}:${o.id ?? i}`)
        .setLabel(label || `Option ${i + 1}`)
        .setStyle(style)
        .setDisabled(disabled),
    );
  });
  if (row.components.length) rows.push(row);
  return rows;
}

function permanentlyMissing(error) {
  return error?.code === 10003 || error?.code === 10008;
}

async function editPollMessageSafe(msg, poll, { final = false } = {}) {
  if (isLegacyV2Message(msg)) {
    return msg.edit(buildLegacyPollMessagePayload(poll, { final }));
  }
  try {
    return await msg.edit(buildPollMessagePayload(poll, { final, edit: true }));
  } catch (error) {
    if (!isLegacyV2EditError(error, msg)) throw error;
    return msg.edit(buildLegacyPollMessagePayload(poll, { final }));
  }
}

// False means confirmed deletion. Other errors leave the record retryable.
export async function syncPollMessage(client, poll) {
  if (!poll?.channelId || !poll?.messageId) return true;
  try {
    const channel = await client.channels.fetch(poll.channelId);
    if (!channel?.isTextBased?.()) throw new Error('Poll channel unavailable');
    const msg = await channel.messages.fetch(poll.messageId);
    await editPollMessageSafe(msg, poll, { final: poll.ended });
    return true;
  } catch (error) {
    if (permanentlyMissing(error)) return false;
    throw error;
  }
}

export async function deletePoll(client, pollId) {
  const poll = await getPoll(client, pollId);
  if (!poll) {
    await removeActive(client, pollId);
    await removeEnded(client, pollId);
    return { ok: true, missing: true };
  }

  // Delete owner DM cards
  if (poll.ownerNotify && client?.users) {
    for (const [ownerId, msgId] of Object.entries(poll.ownerNotify)) {
      try {
        const user = await client.users.fetch(ownerId).catch(() => null);
        if (!user) continue;
        const dm = await user.createDM().catch(() => null);
        const m = dm ? await dm.messages.fetch(msgId).catch(() => null) : null;
        if (m) await m.delete().catch(() => {});
      } catch (_) {}
    }
  }

  await client.db.delete(pollKey(pollId));
  await removeActive(client, pollId);
  await removeEnded(client, pollId);

  return { ok: true };
}

export async function discordPollMessageExists(client, poll) {
  if (!poll?.messageId || !poll?.channelId || !client?.channels) return true;
  try {
    const channel = await client.channels.fetch(poll.channelId);
    await channel?.messages?.fetch(poll.messageId);
    return true;
  } catch (error) {
    return !permanentlyMissing(error);
  }
}

/** Remove poll data when Discord message is gone */
export async function purgePollIfMessageMissing(client, poll) {
  if (!poll?.id) return false;
  if (!poll.messageId || !poll.channelId) return false;
  const exists = await discordPollMessageExists(client, poll);
  if (exists) return false;
  await deletePoll(client, poll.id);
  return true;
}

/** Check if member can manage this poll */
export function canManagePoll(interaction) {
  return isServerAdmin(interaction);
}

/** Apply edits from the Discord modal */
export function applyPollEdit(client, poll, changes) {
  return Mutex.runExclusive(pollKey(poll.id), async () => {
    let result;
    const updated = await client.db.updateAtomic(pollKey(poll.id), current => {
      result = editOptions(current, changes);
      if (result.ok) return current;
    });
    if (!updated) return result;
    if (!await syncPollMessage(client, updated)) {
      await deletePoll(client, updated.id);
      return { ok: false, error: 'Poll message deleted.' };
    }
    await upsertOwnerPollCard(client, updated, { note: 'Poll edited' }).catch(() => {});
    return result;
  });
}

function editOptions(poll, {
  question,
  optionsText,
  minutes,
  seconds,
  totalSeconds,
} = {}) {
  if (!poll || poll.ended) return { ok: false, error: 'Poll already ended' };

  if (question && String(question).trim()) {
    poll.question = String(question).trim().slice(0, 200);
  }

  if (optionsText != null && String(optionsText).trim()) {
    const labels = String(optionsText)
      .split(/\r?\n|\|/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 20);
    if (labels.length < 2) {
      return { ok: false, error: 'Need at least 2 options' };
    }
    // Match unchanged lines once, then rename remaining options in order.
    // Never recycle removed IDs or discard a voted option implicitly.
    const remaining = poll.options.map((o, i) => ({ ...o, id: o.id ?? i }));
    let nextId = poll.nextOptionId ?? Math.max(-1, ...remaining.map(o => Number(o.id))) + 1;
    const matches = labels.map(label => {
      const index = remaining.findIndex(o => o.label === label);
      return index < 0 ? null : remaining.splice(index, 1)[0];
    });
    poll.options = labels.map((label, i) => ({
      ...(matches[i] ?? remaining.shift() ?? { id: nextId++, votes: [] }),
      label: label.slice(0, 80),
    }));
    if (remaining.some(o => o.votes?.length)) {
      return { ok: false, error: 'Cannot remove options that have votes.' };
    }
    poll.nextOptionId = nextId;
  }

  let addMs = null;
  if (totalSeconds != null && String(totalSeconds).trim() !== '') {
    const sec = parseInt(totalSeconds, 10);
    if (!Number.isFinite(sec) || sec < 10 || sec > 10080 * 60) {
      return { ok: false, error: 'Duration must be 10 seconds – 7 days' };
    }
    addMs = sec * 1000;
  } else {
    const m =
      minutes != null && String(minutes).trim() !== ''
        ? parseInt(minutes, 10)
        : 0;
    const s =
      seconds != null && String(seconds).trim() !== ''
        ? parseInt(seconds, 10)
        : 0;
    if (m || s) {
      if (!Number.isFinite(m) || m < 0 || m > 10080) {
        return { ok: false, error: 'Minutes must be 0–10080' };
      }
      if (!Number.isFinite(s) || s < 0 || s > 59) {
        return { ok: false, error: 'Seconds must be 0–59' };
      }
      const total = m * 60 + s;
      if (total < 10) {
        return { ok: false, error: 'Minimum duration is 10 seconds' };
      }
      addMs = total * 1000;
    }
  }
  if (addMs != null) {
    poll.endsAt = Date.now() + addMs;
  }

  return { ok: true, poll };
}

export function votePoll(client, pollId, optionId, interaction) {
  return Mutex.runExclusive(pollKey(pollId), async () => {
    let error;
    const poll = await client.db.updateAtomic(pollKey(pollId), current => {
      if (!current || (current.guildId && current.guildId !== interaction.guildId) ||
          (interaction.message && current.messageId !== interaction.message.id)) {
        error = 'This poll no longer exists.';
        return;
      }
      if (current.ended || Date.now() >= (current.endsAt ?? Infinity)) {
        error = 'This poll has ended.';
        return;
      }
      const option = current.options.find((o, i) => String(o.id ?? i) === String(optionId));
      if (!option) {
        error = 'That option is gone.';
        return;
      }
      for (const o of current.options) {
        o.votes = (o.votes ?? []).filter(id => id !== interaction.user.id);
      }
      option.votes.push(interaction.user.id);
      return current;
    });
    if (!poll) return error;
    if (!client.stopping) trackTask(client, upsertOwnerPollCard(client, poll)).catch(() => {});
    try {
      if (isLegacyV2Message(interaction.message)) {
        await interaction.editReply(buildLegacyPollMessagePayload(poll));
      } else {
        try {
          await interaction.editReply(buildPollMessagePayload(poll, { edit: true }));
        } catch (v2Error) {
          if (!isLegacyV2EditError(v2Error, interaction.message)) throw v2Error;
          await interaction.editReply(buildLegacyPollMessagePayload(poll));
        }
      }
    } catch (failure) {
      logger.warn('Poll display update failed', { code: failure.code });
      return 'Vote saved. The display could not be refreshed.';
    }
  });
}

function closePoll(poll) {
  poll.ended = true;
  poll.deliveryPending = true;
  poll.endedAt = Date.now();
  const { winners, max } = getPollStats(poll);
  const mode = String(poll.tieBreak || 'keep').toLowerCase();
  if (winners.length > 1 && max > 0 && (mode === 'random' || mode === 'gamble')) {
    poll.resolvedWinner = winners[Math.floor(Math.random() * winners.length)];
    poll.tieBreakApplied = true;
  } else if (winners.length === 1) {
    poll.resolvedWinner = winners[0];
  }
  return poll;
}

export function endPoll(client, poll, { scheduled = false } = {}) {
  const key = pollKey(poll.id);
  return Mutex.runExclusive(key, async () => {
    const closed = await client.db.updateAtomic(key, current => {
      if (!current || current.ended) return;
      if (scheduled && (!current.endsAt || current.endsAt > Date.now())) return;
      return closePoll(current);
    }) ?? await getPoll(client, poll.id);
    if (!closed?.ended) return closed;
    if (closed.deliveryPending) {
      try {
        if (!await syncPollMessage(client, closed)) {
          await deletePoll(client, closed.id);
          return null;
        }
      } catch (error) {
        logger.warn('Poll close delivery pending', { code: error.code });
        return closed;
      }
      await upsertOwnerPollCard(client, closed, { note: 'Poll closed' }).catch(() => {});
      await client.db.updateAtomic(key, current =>
        current?.ended ? { ...current, deliveryPending: false } : undefined);
      closed.deliveryPending = false;
    }
    await pushEnded(client, closed.id);
    await removeActive(client, closed.id);
    return closed;
  });
}

export async function checkPolls(client) {
  const ids = await client.db.get(ACTIVE_KEY, []);
  for (const id of ids) {
    try {
      const poll = await getPoll(client, id);
      if (!poll) await removeActive(client, id);
      else if (poll.ended || (poll.endsAt && Date.now() >= poll.endsAt)) {
        await endPoll(client, poll, { scheduled: true });
      }
    } catch (error) {
      logger.warn('Poll check failed', { code: error.code });
    }
  }
}
