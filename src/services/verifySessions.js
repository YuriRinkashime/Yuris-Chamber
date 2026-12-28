import { ExpiringMap } from '../utils/expiringMap.js';

const pending = new ExpiringMap(2048);
const keyOf = interaction => interaction.guildId + ':' + interaction.user.id;
setInterval(() => pending.sweep(), 60_000).unref();

export function getPending(interaction) {
  return pending.get(keyOf(interaction)) ?? {};
}

export function setPending(interaction, changes) {
  const current = getPending(interaction);
  if (!current.expiresAt && !changes.age) return {};
  const next = { ...current, ...changes, expiresAt: Date.now() + 15 * 60_000 };
  pending.set(keyOf(interaction), next);
  return next;
}

export function clearPending(interaction) {
  pending.delete(keyOf(interaction));
}
