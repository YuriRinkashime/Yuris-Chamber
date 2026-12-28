/**
 * Command category metadata for the command access manager.
 */

export const CATEGORY_ICONS = {
  Birthday: '🎂',
  Community: '👥',
  Core: 'ℹ️',
  Economy: '💰',
  Fun: '🎮',
  Giveaway: '🎉',
  JoinToCreate: '🔌',
  Leveling: '📊',
  Logging: '📝',
  Moderation: '🛡️',
  Music: '🎵',
  Search: '🔍',
  Tools: '🛠️',
  Utility: '🔧',
  Verification: '✅',
  Welcome: '👋',
};

/** Categories restricted strictly to slash commands (never prefix). */
export const SLASH_ONLY_CATEGORIES = new Set(['Music']);

/** Help & discovery metadata for command categories. */
export const CATEGORY_METADATA = {
  Music: {
    name: 'Music',
    icon: CATEGORY_ICONS.Music,
    slashOnly: true,
    description: 'Lavalink v4 music playback, filters, lyrics, playlists, and 24/7 voice.',
  },
};

/** Commands that always stay available so bot owners can recover access. */
export const PROTECTED_COMMANDS = new Set(['owner']);

export function normalizeCategoryKey(category) {
  return String(category || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
}

export function formatCategoryName(rawCategory) {
  return String(rawCategory || '')
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

export function getCategoryIcon(category) {
  return CATEGORY_ICONS[category] || CATEGORY_ICONS[formatCategoryName(category)] || '📁';
}
