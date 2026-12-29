import { envFlag } from '../config/env.js';

const KEY = 'bot:runtime';

function settingsFrom(data) {
  return {
    maintenanceMode: typeof data?.maintenanceMode === 'boolean'
      ? data.maintenanceMode
      : envFlag(process.env.MAINTENANCE_MODE),
    maintenanceMessage: (typeof data?.maintenanceMessage === 'string' && data.maintenanceMessage.trim())
      || process.env.MAINTENANCE_MESSAGE?.trim()
      || 'The bot is under maintenance. Please try again later.',
  };
}

const state = { ...settingsFrom(), startedAt: Date.now() };

export function getBotStartedAt() {
  return state.startedAt;
}

export function formatUptime(ms = Date.now() - state.startedAt) {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (h || d) parts.push(`${h}h`);
  if (m || h || d) parts.push(`${m}m`);
  parts.push(`${sec}s`);
  return parts.join(' ');
}

export function isMaintenanceModeRuntime() {
  return Boolean(state.maintenanceMode);
}

export function getMaintenanceMessage() {
  return state.maintenanceMessage;
}

export async function loadRuntimeSettings(client) {
  const saved = await client.db.get(KEY, null);
  Object.assign(state, settingsFrom(saved));
  return { ...state };
}

export async function saveRuntimeSettings(client, partial) {
  const next = settingsFrom({ ...state, ...partial });
  const saved = await client.db.set(KEY, { ...next, updatedAt: Date.now() });
  if (saved === false) throw new Error('Failed to persist maintenance settings');
  Object.assign(state, next);
  return { ...state };
}
