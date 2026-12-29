import { PermissionFlagsBits } from 'discord.js';
import { getCrosshairKey } from '../utils/database/keys.js';
import { getValorantApi } from './valorantApi.js';

export function validCrosshair(code) {
  return typeof code === 'string' && code.length <= 256 &&
    /^0;[PsASpc](?:;(?:[01]?[a-zA-Z]|[\da-fA-F]{8}|-?\d+(?:\.\d+)?)){2,}$/.test(code);
}

const canEdit = (i, scope) => scope === 'personal' || i.memberPermissions.has(PermissionFlagsBits.ManageGuild);
const key = (i, scope) => getCrosshairKey(i.guildId, i.user.id, scope);
const read = (i, scope) => i.client.db.get(key(i, scope), []);
const matches = (entry, name) => entry.name.toLowerCase() === name.toLowerCase();

export async function crosshairChoices(i) {
  if (!i.guildId) return [];
  const query = i.options.getFocused().toLowerCase();
  const scopes = ['personal', 'server'].filter(s => i.options.getSubcommand() === 'get' || canEdit(i, s));
  const choices = await Promise.all(scopes.map(async scope =>
    (await read(i, scope)).filter(e => e.name.toLowerCase().includes(query))
      .map(e => ({ name: `${e.name} (${scope})`, value: `${scope}:${e.name}` }))));
  return choices.flat().slice(0, 25);
}

export async function crosshairAction(i) {
  const action = i.options.getSubcommand();
  const input = i.options.getString('name')?.trim() ?? '';
  const selected = input.match(/^(personal|server):(.+)$/);
  const name = selected?.[2] ?? input;
  let scope = selected?.[1] ?? i.options.getString('scope') ?? 'personal';
  if (action === 'list') {
    const entries = await read(i, scope);
    return { content: `**${scope} crosshairs**\n${entries.map(e => e.name).join('\n') || 'No saved codes.'}` };
  }
  if ((action === 'save' && selected) || !/^[\p{L}\p{N} _-]{1,32}$/u.test(name)) {
    return { content: 'Use 1–32 letters, numbers, spaces, underscores or hyphens for the name.' };
  }
  if (action === 'save') {
    if (!canEdit(i, scope)) return { content: 'Manage Server is required to save a server crosshair.' };
    const code = i.options.getString('code').trim();
    if (!validCrosshair(code)) return { content: 'Invalid VALORANT code. Use a profile like 0;P;c;1 (up to 256 characters).' };
    const cap = scope === 'personal' ? 15 : 40;
    const saved = await i.client.db.updateAtomic(key(i, scope), current => {
      const others = (current ?? []).filter(e => !matches(e, name));
      if (others.length < cap) return [...others, { name, code }];
    });
    return { content: saved ? `Saved **${name}** (${scope}).` : `The ${scope} library is full (${cap} codes).` };
  }
  let entry = (await read(i, scope)).find(e => matches(e, name));
  if (!entry && !selected) {
    scope = 'server';
    entry = (await read(i, scope)).find(e => matches(e, name));
  }
  if (!entry) return { content: 'Crosshair not found.' };
  if (action === 'delete') {
    if (!canEdit(i, scope)) return { content: 'Manage Server is required to delete a server crosshair.' };
    await i.client.db.updateAtomic(key(i, scope), current => current?.filter(e => !matches(e, name)));
    return { content: `Deleted **${entry.name}** (${scope}).` };
  }
  const result = { content: `**${entry.name}** (${scope})\n\`\`\`\n${entry.code}\n\`\`\`` };
  const api = i.client.valorantApi ?? getValorantApi();
  if (api.configured) {
    const attachment = await api.preview(entry.code).catch(() => null);
    if (attachment) result.files = [{ attachment, name: 'crosshair.png' }];
  }
  return result;
}
