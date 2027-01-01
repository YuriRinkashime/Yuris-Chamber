import {
  ActionRowBuilder,
  ButtonBuilder,
  ComponentType,
  ContainerBuilder,
  MessageFlags,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  ThumbnailBuilder,
} from 'discord.js';

/**
 * BANORANT CAFE / Yuri's Chamber dark accent palette for Components V2 containers.
 */
export const V2_COLORS = Object.freeze({
  valorant: 0xff4655,
  yuri: 0x7c2e71,
  music: 0x1f8b9c,
  success: 0x2ecc71,
  warning: 0xfaa61a,
  giveaway: 0xf1c40f,
  danger: 0xed4245,
  error: 0xed4245,
  muted: 0x5c6470,
  info: 0x3498db,
});

export const V2_LIMITS = Object.freeze({
  MAX_COMPONENTS: 40,
  MAX_TEXT_DISPLAY_CHARS: 4000,
  MAX_LABEL_CHARS: 45,
  MAX_CUSTOM_ID_CHARS: 100,
  MAX_DESCRIPTION_CHARS: 100,
  MAX_SELECT_OPTIONS: 25,
  MAX_ACTION_ROW_ITEMS: 5,
  MAX_SECTION_TEXTS: 3,
  MAX_URL_CHARS: 2048,
});

export function resolveAccentColor(color = 'valorant') {
  if (typeof color === 'number' && Number.isInteger(color) && color >= 0x000000 && color <= 0xffffff) {
    return color;
  }
  if (typeof color === 'string') {
    const trimmed = color.trim();
    if (trimmed in V2_COLORS) {
      return V2_COLORS[trimmed];
    }
    if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
      return parseInt(trimmed.slice(1), 16);
    }
  }
  return V2_COLORS.valorant;
}

export function isValidHttpsUrl(url) {
  if (typeof url !== 'string' || !url || url.length > V2_LIMITS.MAX_URL_CHARS) {
    return false;
  }
  if (!/^https:\/\//i.test(url)) {
    return false;
  }
  return URL.canParse(url);
}

export function truncateText(text, maxLength = 1000, fallback = '—') {
  const clean = String(text ?? '').trim();
  if (!clean) return fallback;
  if (!Number.isInteger(maxLength) || maxLength < 1) return clean;
  if (clean.length <= maxLength) return clean;
  if (maxLength === 1) return '…';
  return `${clean.slice(0, maxLength - 1).trimEnd()}…`;
}

/**
 * Render a deterministic Unicode progress bar for XP, polls, and metrics.
 */
export function renderProgressBar(current, max, width = 12, { filledChar = '▰', emptyChar = '▱' } = {}) {
  const safeWidth = Number.isInteger(width) ? Math.max(1, Math.min(40, width)) : 12;
  const cur = Number(current);
  const total = Number(max);
  if (!Number.isFinite(cur) || !Number.isFinite(total) || total <= 0 || cur <= 0) {
    return emptyChar.repeat(safeWidth);
  }
  const ratio = Math.max(0, Math.min(1, cur / total));
  const filled = Math.max(0, Math.min(safeWidth, Math.round(ratio * safeWidth)));
  return filledChar.repeat(filled) + emptyChar.repeat(safeWidth - filled);
}

export function textDisplay(content, maxLength = V2_LIMITS.MAX_TEXT_DISPLAY_CHARS) {
  return new TextDisplayBuilder().setContent(truncateText(content, maxLength));
}

export function separator({ divider = true, spacing = SeparatorSpacingSize.Small } = {}) {
  return new SeparatorBuilder().setDivider(Boolean(divider)).setSpacing(spacing);
}

export function thumbnail(url, description = null) {
  if (!isValidHttpsUrl(url)) {
    throw new Error('Thumbnail URL must be a valid HTTPS URL.');
  }
  const builder = new ThumbnailBuilder().setURL(url);
  if (description) {
    builder.setDescription(truncateText(description, V2_LIMITS.MAX_DESCRIPTION_CHARS));
  }
  return builder;
}

/**
 * Create a SectionBuilder with 1-3 TextDisplay blocks and a required accessory
 * (ThumbnailBuilder or ButtonBuilder). If no valid accessory is supplied,
 * returns an array of TextDisplayBuilders for direct container insertion.
 */
export function section(texts, accessory) {
  const textList = (Array.isArray(texts) ? texts : [texts])
    .filter((entry) => entry !== null && entry !== undefined && String(entry).trim().length > 0)
    .slice(0, V2_LIMITS.MAX_SECTION_TEXTS)
    .map((entry) => (entry instanceof TextDisplayBuilder ? entry : textDisplay(entry)));

  if (textList.length === 0) {
    textList.push(textDisplay('—'));
  }

  if (!accessory) {
    return textList;
  }

  const builder = new SectionBuilder().addTextDisplayComponents(...textList);
  if (accessory instanceof ThumbnailBuilder) {
    builder.setThumbnailAccessory(accessory);
  } else if (accessory instanceof ButtonBuilder) {
    builder.setButtonAccessory(accessory);
  } else if (typeof accessory === 'string' && isValidHttpsUrl(accessory)) {
    builder.setThumbnailAccessory(thumbnail(accessory));
  } else {
    return textList;
  }
  return builder;
}

/**
 * Create a SectionBuilder with a ThumbnailBuilder ONLY when url is a valid HTTPS URL;
 * otherwise returns TextDisplayBuilder(s) directly so ContainerBuilder never errors.
 */
export function safeThumbnailSection(texts, url, description = null) {
  if (isValidHttpsUrl(url)) {
    return section(texts, thumbnail(url, description));
  }
  return section(texts, null);
}

/**
 * Detect whether an existing Discord message was posted in legacy (pre-V2) format.
 */
export function isLegacyV2Message(message) {
  if (!message || typeof message !== 'object') return false;
  if (typeof message.flags?.has === 'function') {
    return !message.flags.has(MessageFlags.IsComponentsV2);
  }
  if (typeof message.flags === 'number') {
    return (message.flags & MessageFlags.IsComponentsV2) === 0;
  }
  if (typeof message.flags?.bitfield === 'number' || typeof message.flags?.bitfield === 'bigint') {
    return (BigInt(message.flags.bitfield) & BigInt(MessageFlags.IsComponentsV2)) === 0n;
  }
  return Array.isArray(message.embeds) && message.embeds.length > 0;
}

function toJsonNode(component) {
  return typeof component?.toJSON === 'function' ? component.toJSON() : component;
}

/**
 * Recursively count every component node in a Components V2 payload tree,
 * including containers, sections, text displays, thumbnails, separators,
 * action rows, buttons, and select menus.
 */
export function countV2Components(components) {
  const list = Array.isArray(components) ? components : components ? [components] : [];
  let total = 0;

  const walk = (raw) => {
    const node = toJsonNode(raw);
    if (!node || typeof node !== 'object') return;
    total += 1;
    if (node.accessory) {
      walk(node.accessory);
    }
    if (Array.isArray(node.components)) {
      for (const child of node.components) {
        walk(child);
      }
    }
    if (Array.isArray(node.items)) {
      for (const item of node.items) {
        if (item?.components) {
          for (const child of item.components) walk(child);
        }
      }
    }
  };

  for (const item of list) {
    walk(item);
  }
  return total;
}

/**
 * Sum the character lengths of all TextDisplay components in a component tree.
 */
export function countV2TextChars(components) {
  const list = Array.isArray(components) ? components : components ? [components] : [];
  let total = 0;

  const walk = (raw) => {
    const node = toJsonNode(raw);
    if (!node || typeof node !== 'object') return;
    if (node.type === ComponentType.TextDisplay && typeof node.content === 'string') {
      total += node.content.length;
    }
    if (Array.isArray(node.components)) {
      for (const child of node.components) walk(child);
    }
    if (Array.isArray(node.items)) {
      for (const item of node.items) {
        if (Array.isArray(item?.components)) {
          for (const child of item.components) walk(child);
        }
      }
    }
  };

  for (const item of list) walk(item);
  return total;
}

/**
 * Collect all TextDisplay contents in display order from a payload or component array.
 */
export function extractV2Text(payloadOrComponents) {
  const components = Array.isArray(payloadOrComponents)
    ? payloadOrComponents
    : payloadOrComponents?.components ?? [];
  const chunks = [];

  const walk = (raw) => {
    const node = toJsonNode(raw);
    if (!node || typeof node !== 'object') return;
    if (node.type === ComponentType.TextDisplay && typeof node.content === 'string') {
      chunks.push(node.content);
    }
    if (Array.isArray(node.components)) {
      for (const child of node.components) walk(child);
    }
  };

  for (const item of components) walk(item);
  return chunks.join('\n');
}

/**
 * Collect all interactive components (buttons, select menus) recursively from a payload or tree.
 */
export function extractV2InteractiveComponents(payloadOrComponents) {
  const components = Array.isArray(payloadOrComponents)
    ? payloadOrComponents
    : payloadOrComponents?.components ?? [];
  const interactive = [];

  const walk = (raw) => {
    const node = toJsonNode(raw);
    if (!node || typeof node !== 'object') return;
    if (
      node.type === ComponentType.Button
      || node.type === ComponentType.StringSelect
      || node.type === ComponentType.UserSelect
      || node.type === ComponentType.RoleSelect
      || node.type === ComponentType.MentionableSelect
      || node.type === ComponentType.ChannelSelect
    ) {
      interactive.push(node);
    }
    if (node.accessory) walk(node.accessory);
    if (Array.isArray(node.components)) {
      for (const child of node.components) walk(child);
    }
  };

  for (const item of components) walk(item);
  return interactive;
}

function collectTextDisplayBuilders(node, out = []) {
  if (!node) return out;
  if (node instanceof TextDisplayBuilder) {
    out.push(node);
    return out;
  }
  if (Array.isArray(node.components)) {
    for (const child of node.components) {
      collectTextDisplayBuilders(child, out);
    }
  }
  return out;
}

/**
 * Ensure combined TextDisplay content inside a ContainerBuilder fits within
 * Discord's 4000-character message limit by trimming the longest blocks first.
 */
export function enforceTextBudget(container, maxChars = V2_LIMITS.MAX_TEXT_DISPLAY_CHARS) {
  const textBuilders = collectTextDisplayBuilders(container);
  if (textBuilders.length === 0) return container;

  const getLen = (b) => (typeof b.data?.content === 'string' ? b.data.content.length : 0);
  let total = textBuilders.reduce((sum, b) => sum + getLen(b), 0);

  if (total <= maxChars) return container;

  // Trim from the largest blocks downward so short headers/footers stay intact.
  const ordered = [...textBuilders].sort((a, b) => getLen(b) - getLen(a));
  let excess = total - maxChars;

  for (const builder of ordered) {
    if (excess <= 0) break;
    const current = String(builder.data?.content || '');
    const minKeep = Math.min(current.length, 16);
    const reducible = Math.max(0, current.length - minKeep);
    if (reducible === 0) continue;

    const cut = Math.min(reducible, excess);
    const nextLength = Math.max(1, current.length - cut);
    builder.setContent(truncateText(current, nextLength));
    excess -= cut;
  }

  // Final hard pass if many tiny blocks still exceeded maxChars
  total = textBuilders.reduce((sum, b) => sum + getLen(b), 0);
  if (total > maxChars) {
    let remaining = total - maxChars;
    for (let i = textBuilders.length - 1; i >= 0 && remaining > 0; i--) {
      const builder = textBuilders[i];
      const current = String(builder.data?.content || '');
      if (current.length <= 1) continue;
      const cut = Math.min(current.length - 1, remaining);
      builder.setContent(truncateText(current, current.length - cut));
      remaining -= cut;
    }
  }

  return container;
}

/**
 * Validate a Components V2 container or component list against Discord and AGENTS.md limits.
 */
export function validateV2Components(components) {
  const list = Array.isArray(components) ? components : components ? [components] : [];
  const totalComponents = countV2Components(list);
  if (totalComponents > V2_LIMITS.MAX_COMPONENTS) {
    throw new Error(`Components V2 payload exceeds ${V2_LIMITS.MAX_COMPONENTS} total components (got ${totalComponents}).`);
  }

  const totalTextChars = countV2TextChars(list);
  if (totalTextChars > V2_LIMITS.MAX_TEXT_DISPLAY_CHARS) {
    throw new Error(`Components V2 payload exceeds ${V2_LIMITS.MAX_TEXT_DISPLAY_CHARS} total TextDisplay characters (got ${totalTextChars}).`);
  }

  const validateNode = (raw) => {
    const node = toJsonNode(raw);
    if (!node || typeof node !== 'object') return;

    if (node.type === ComponentType.ActionRow) {
      const children = node.components ?? [];
      if (children.length > V2_LIMITS.MAX_ACTION_ROW_ITEMS) {
        throw new Error(`ActionRow cannot contain more than ${V2_LIMITS.MAX_ACTION_ROW_ITEMS} components.`);
      }
    }

    if (node.type === ComponentType.Section) {
      const children = node.components ?? [];
      if (!Array.isArray(children) || children.length < 1 || children.length > V2_LIMITS.MAX_SECTION_TEXTS
          || children.some(child => child?.type !== ComponentType.TextDisplay)) {
        throw new Error(`Section must contain 1-${V2_LIMITS.MAX_SECTION_TEXTS} TextDisplay components.`);
      }
      if (![ComponentType.Thumbnail, ComponentType.Button].includes(node.accessory?.type)) {
        throw new Error('Section must include a thumbnail or button accessory.');
      }
    }

    if (node.type === ComponentType.TextDisplay) {
      if (typeof node.content !== 'string' || node.content.length === 0) {
        throw new Error('TextDisplay content must be a non-empty string.');
      }
    }

    if (typeof node.label === 'string' && node.label.length > V2_LIMITS.MAX_LABEL_CHARS) {
      throw new Error(`Component label exceeds ${V2_LIMITS.MAX_LABEL_CHARS} chars: ${node.label}`);
    }

    if (typeof node.custom_id === 'string' && node.custom_id.length > V2_LIMITS.MAX_CUSTOM_ID_CHARS) {
      throw new Error(`Component customId exceeds ${V2_LIMITS.MAX_CUSTOM_ID_CHARS} chars: ${node.custom_id}`);
    }

    if (Array.isArray(node.options)) {
      if (node.options.length > V2_LIMITS.MAX_SELECT_OPTIONS) {
        throw new Error(`Select menu exceeds ${V2_LIMITS.MAX_SELECT_OPTIONS} options.`);
      }
      for (const option of node.options) {
        if (option.label && option.label.length > V2_LIMITS.MAX_LABEL_CHARS) {
          throw new Error(`Option label exceeds ${V2_LIMITS.MAX_LABEL_CHARS} chars: ${option.label}`);
        }
        if (option.value && String(option.value).length > V2_LIMITS.MAX_CUSTOM_ID_CHARS) {
          throw new Error(`Option value exceeds ${V2_LIMITS.MAX_CUSTOM_ID_CHARS} chars: ${option.value}`);
        }
        if (option.description && option.description.length > V2_LIMITS.MAX_DESCRIPTION_CHARS) {
          throw new Error(`Option description exceeds ${V2_LIMITS.MAX_DESCRIPTION_CHARS} chars: ${option.description}`);
        }
      }
    }

    if (node.accessory) validateNode(node.accessory);
    if (Array.isArray(node.components)) {
      for (const child of node.components) validateNode(child);
    }
  };

  for (const item of list) validateNode(item);
  return list;
}

/**
 * Build a validated ContainerBuilder with an accent color and ordered child components.
 */
export function createContainer({ accentColor = 'valorant', components = [] } = {}) {
  const container = new ContainerBuilder().setAccentColor(resolveAccentColor(accentColor));

  const flat = components.flatMap((entry) => (Array.isArray(entry) ? entry : [entry]));
  for (const item of flat) {
    if (!item) continue;
    if (typeof item === 'string') {
      container.addTextDisplayComponents(textDisplay(item));
    } else if (item instanceof TextDisplayBuilder) {
      container.addTextDisplayComponents(item);
    } else if (item instanceof SectionBuilder) {
      container.addSectionComponents(item);
    } else if (item instanceof SeparatorBuilder) {
      container.addSeparatorComponents(item);
    } else if (item instanceof ActionRowBuilder) {
      container.addActionRowComponents(item);
    } else {
      throw new Error(`Unsupported component type passed to createContainer: ${item?.constructor?.name || typeof item}`);
    }
  }

  enforceTextBudget(container);
  validateV2Components([container]);
  return container;
}

/**
 * Wrap a Components V2 container into a Discord send or edit payload.
 * Visibility is fixed by the initial reply or defer. Pure V2 edits omit legacy fields.
 */
export function buildV2Payload(container, {
  ephemeral = false,
  edit = false,
  allowedMentions,
  files,
  nonce,
  enforceNonce,
} = {}) {
  const containerList = Array.isArray(container) ? container : [container];
  for (const c of containerList) {
    if (c instanceof ContainerBuilder) {
      enforceTextBudget(c);
    }
  }
  validateV2Components(containerList);

  const flags = ephemeral && !edit
    ? (MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral)
    : MessageFlags.IsComponentsV2;

  const payload = { components: containerList, flags };

  if (allowedMentions !== undefined) {
    payload.allowedMentions = allowedMentions;
  }
  if (Array.isArray(files) && files.length > 0) {
    payload.files = files;
  }
  if (nonce !== undefined) {
    payload.nonce = nonce;
  }
  if (enforceNonce !== undefined) {
    payload.enforceNonce = enforceNonce;
  }

  return payload;
}

export function buildErrorCard(title, detail, hint, { ephemeral = false } = {}) {
  const safe = (value, limit, fallback) => {
    if (typeof value !== 'string' || /\n\s*at\s+/.test(value)) return fallback;
    return truncateText(value, limit, fallback);
  };
  return buildV2Payload(createContainer({
    accentColor: 'danger',
    components: [
      textDisplay('### ' + safe(title, 80, 'Request failed') + '\n' + safe(detail, 600, 'The request could not be completed.')),
      textDisplay('-# ' + safe(hint, 240, 'Run the command again from /help.')),
    ],
  }), { ephemeral, allowedMentions: { parse: [] } });
}

/**
 * Detect Discord API errors caused by trying to edit a legacy (pre-V2) message
 * with Components V2 flags or vice versa.
 */
export function isLegacyV2EditError(error, original) {
  if (!error) return false;
  // Invalid Form Body alone does not mean the original can accept embeds.
  if (original?.flags != null && !isLegacyV2Message(original)) return false;
  if (original?.components?.some(c => c.type === ComponentType.Container)) return false;
  const code = Number(error.code);
  if (code === 50035 || code === 50006) return true;
  const message = String(error.message || '').toLowerCase();
  return message.includes('components_v2')
    || message.includes('is_components_v2')
    || message.includes('cannot send')
    || message.includes('cannot edit')
    || message.includes('legacy')
    || message.includes('embeds');
}

export {
  ActionRowBuilder,
  ButtonBuilder,
  ComponentType,
  ContainerBuilder,
  MessageFlags,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  ThumbnailBuilder,
};
