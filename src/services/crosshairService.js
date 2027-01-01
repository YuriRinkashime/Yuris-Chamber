import { MediaGalleryBuilder } from 'discord.js';
import { canManageServer } from '../utils/permissionGuard.js';
import { getCrosshairKey } from '../utils/database/keys.js';
import { getValorantApi } from './valorantApi.js';
import {
  buildV2Payload,
  createContainer,
  separator,
  textDisplay,
  truncateText,
} from '../utils/componentsV2.js';

export function validCrosshair(code) {
  return typeof code === 'string' && code.length <= 256 &&
    /^0;[PsASpc](?:;(?:[01]?[a-zA-Z]|[\da-fA-F]{8}|-?\d+(?:\.\d+)?)){2,}$/.test(code);
}

const canEdit = (i, scope) => scope === 'personal' || canManageServer(i);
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

export function buildCrosshairListPayload(scope, entries) {
  const scopeLabel = scope === 'server' ? 'Server' : 'Personal';
  const cap = scope === 'server' ? 40 : 15;
  const body = entries.length
    ? entries.map((e, idx) => `**${idx + 1}.** ${truncateText(e.name, 40)}`).join('\n')
    : 'No saved codes yet. Use `/crosshair save` to store one.';

  const container = createContainer({
    accentColor: entries.length ? 'valorant' : 'muted',
    components: [
      textDisplay(`### 🎯 ${scopeLabel} Crosshairs\n**${entries.length} / ${cap}** saved profiles`, 240),
      separator(),
      textDisplay(body, 2600),
      separator(),
      textDisplay('-# Use /crosshair get <name> to copy a code and render a preview.', 160),
    ],
  });

  return buildV2Payload(container, { edit: true, allowedMentions: { parse: [] } });
}

export function buildCrosshairGetPayload(scope, entry, files = null) {
  const scopeLabel = scope === 'server' ? 'Server' : 'Personal';
  const container = createContainer({
    accentColor: 'valorant',
    components: [
      textDisplay(`### 🎯 ${truncateText(entry.name, 60)}\nLibrary: **${scopeLabel}**`, 240),
      separator(),
      textDisplay(`\`\`\`\n${entry.code}\n\`\`\``, 400),
      textDisplay('-# Copy the profile code above into VALORANT → Settings → Crosshair → Import Profile', 180),
    ],
  });

  const components = [container];
  if (files?.length) {
    components.push(new MediaGalleryBuilder().addItems(item =>
      item.setURL(`attachment://${files[0].name}`).setDescription('Crosshair preview')));
  }
  return buildV2Payload(components, {
    edit: true,
    allowedMentions: { parse: [] },
    files: files && files.length ? files : undefined,
  });
}

export async function crosshairAction(i) {
  const action = i.options.getSubcommand();
  const input = i.options.getString('name')?.trim() ?? '';
  const selected = input.match(/^(personal|server):(.+)$/);
  const name = selected?.[2] ?? input;
  let scope = selected?.[1] ?? i.options.getString('scope') ?? 'personal';
  if (action === 'list') {
    const entries = await read(i, scope);
    return buildCrosshairListPayload(scope, entries);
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
  let files = null;
  const api = i.client.valorantApi ?? getValorantApi();
  if (api.configured) {
    const attachment = await api.preview(entry.code).catch(() => null);
    if (attachment) files = [{ attachment, name: 'crosshair.png' }];
  }
  return buildCrosshairGetPayload(scope, entry, files);
}
