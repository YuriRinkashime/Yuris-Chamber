import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Collection, Routes } from 'discord.js';
import { logger } from '../../utils/logger.js';

const commandsPath = fileURLToPath(new URL('../../commands/', import.meta.url));
const loadedNames = new WeakMap();

export const COMMAND_CATEGORY_WHITELIST = new Set([
  'Core',
  'Fun',
  'Moderation',
  'Music',
  'Roles',
  'Utility',
  'valorant',
  'Verification',
  'Welcome',
]);

function validateDefinition(definition, label) {
  const { name, description, options = [] } = definition;
  if (typeof name !== 'string' || !/^[-_\p{L}\p{N}]{1,32}$/u.test(name) || name !== name.toLowerCase()) {
    throw new Error(`Invalid command or option name in ${label}`);
  }
  if (typeof description !== 'string' || !description.trim() || description.length > 100) {
    throw new Error(`Invalid description for ${label} / ${name}`);
  }
  const names = new Set();
  for (const option of options) {
    validateDefinition(option, name);
    if (names.has(option.name)) throw new Error(`Duplicate option in ${name}: ${option.name}`);
    names.add(option.name);
  }
}

function serialize(command, label) {
  if (typeof command?.data?.toJSON !== 'function' || typeof command.execute !== 'function') {
    throw new Error(`Missing command data or execute in ${label}`);
  }
  const payload = command.data.toJSON();
  validateDefinition(payload, label);
  if (payload.name !== command.data.name) throw new Error(`Command name mismatch in ${label}`);
  return payload;
}

async function readCommand(filePath, reload = false) {
  const url = pathToFileURL(filePath);
  if (reload) url.searchParams.set('t', String(Date.now()));
  const module = await import(url.href);
  const command = module.default ?? module;
  serialize(command, filePath);
  return { ...command, category: path.basename(path.dirname(filePath)), filePath };
}

export async function loadCommands(client) {
  loadedNames.delete(client);
  const commands = new Collection();
  const entries = await readdir(commandsPath, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
    const fullPath = path.join(entry.parentPath, entry.name);
    const topCategory = path.relative(commandsPath, fullPath).split(path.sep)[0];
    if (!COMMAND_CATEGORY_WHITELIST.has(topCategory)) {
      logger.warn(`Skipping command outside category whitelist: ${topCategory}/${entry.name}`);
      continue;
    }
    const command = await readCommand(fullPath);
    const { name } = command.data;
    if (commands.has(name)) throw new Error(`Duplicate command: ${name}`);
    commands.set(name, command);
  }
  if (!commands.size || commands.size > 100) throw new Error(`Invalid command count: ${commands.size}`);

  // Publish only after every module has loaded and serialized successfully.
  client.commands = commands;
  loadedNames.set(client, [...commands.keys()]);
  logger.info(`Loaded ${commands.size} commands`);
  return commands;
}

export async function registerCommands(client, { clientId } = {}) {
  if (!clientId) throw new Error('CLIENT_ID is required');
  const names = loadedNames.get(client);
  if (!names || names.length !== client.commands.size) throw new Error('Incomplete command registry');
  const body = names.map(name => {
    const payload = serialize(client.commands.get(name), name);
    if (payload.name !== name) throw new Error(`Command changed during registration: ${name}`);
    return payload;
  });
  await client.rest.put(Routes.applicationCommands(clientId), { body });
  logger.info(`Registered ${body.length} global commands`);
}

export async function reloadCommand(client, commandName) {
  const command = client.commands.get(commandName);
  if (!command) return { success: false, message: `Command "${commandName}" not found` };
  try {
    const next = await readCommand(command.filePath, true);
    if (next.data.name !== commandName) throw new Error('Reload cannot rename commands');
    client.commands.set(commandName, next);
    return { success: true, message: `Successfully reloaded command "${commandName}"` };
  } catch (error) {
    return { success: false, message: `Error reloading command: ${error.message}` };
  }
}
