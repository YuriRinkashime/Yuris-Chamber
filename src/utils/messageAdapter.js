// messageAdapter.js

import { mapArgumentsToOptions } from './prefixParser.js';
import { handleInteractionError } from './errorHandler.js';
import { InteractionHelper } from './interactionHelper.js';
import { isPrefixRestrictedCommand } from '../config/commands/prefixRestrictions.js';
import { getCommandPrefix } from '../config/bot.js';
import { ResponseCoordinator, buildPrefixUsage } from './responseCoordinator.js';
import { enforceDefaultCommandPermissions } from './permissionGuard.js';

export { buildPrefixUsage };

function getCommandJson(commandData) {
  return commandData?.toJSON ? commandData.toJSON() : commandData;
}

export function resolveSlashAccessKey(interaction) {
  const subcommandGroup = interaction.options.getSubcommandGroup(false);
  const subcommand = interaction.options.getSubcommand(false);

  if (subcommandGroup && subcommand) {
    return `${interaction.commandName} ${subcommandGroup} ${subcommand}`;
  }

  if (subcommand) {
    return `${interaction.commandName} ${subcommand}`;
  }

  return interaction.commandName;
}

export function resolvePrefixAccessKey(commandData, args) {
  const options = mapArgumentsToOptions(args, commandData);
  const subcommand = options.getSubcommand();
  const subcommandGroup = options.getSubcommandGroup();
  const commandName = getCommandJson(commandData)?.name;

  if (!commandName) {
    return null;
  }

  if (subcommandGroup && subcommand) {
    return `${commandName} ${subcommandGroup} ${subcommand}`;
  }

  if (subcommand) {
    return `${commandName} ${subcommand}`;
  }

  return commandName;
}

export async function createMockInteraction(message, commandData, args) {
  const options = mapArgumentsToOptions(args, commandData);
  const commandStartTime = Date.now();

  const resolved = new Map();
  const validation = options.validateRequired();
  for (const opt of validation.optionDefs ?? []) {
    const raw = options.get(opt.name);
    const kind = { 6: 'members', 7: 'channels', 8: 'roles' }[opt.type];
    if (!kind || raw == null) continue;
    const mention = { 6: /^<@!?(\d+)>$/, 7: /^<#(\d+)>$/, 8: /^<@&(\d+)>$/ }[opt.type];
    const id = mention.exec(raw)?.[1] ?? raw;
    const manager = message.guild?.[kind];
    if (/^\d{17,20}$/.test(id) && manager) {
      const item = manager.cache?.get(id) ?? await manager.fetch(id).catch(() => null);
      if (item?.id === id && (!opt.channel_types || opt.channel_types.includes(item.type))) {
        resolved.set(opt.name, item);
        continue;
      }
    }
    validation.valid = false;
    validation.missing.push(opt);
  }

  const mockInteraction = {
    user: message.author,
    member: message.member,
    get memberPermissions() {
      return message.member?.permissions ?? null;
    },

    channel: message.channel,
    guild: message.guild,
    inGuild: () => Boolean(message.guild),
    guildId: message.guild?.id,

    commandName: commandData?.name || null,
    commandId: message.id,
    id: message.id,

    options: {
      get: (name) => options.get(name),
      getString: (name) => options.getString(name),
      getUser: name => resolved.get(name)?.user ?? null,
      getMember: name => resolved.get(name) ?? null,
      getChannel: name => resolved.get(name) ?? null,
      getRole: name => resolved.get(name) ?? null,
      getAttachment: () => null,
      getInteger: (name) => options.getInteger(name),
      getBoolean: (name) => options.getBoolean(name),
      getSubcommand: () => options.getSubcommand(),
      getSubcommandGroup: () => options.getSubcommandGroup(),
      validateRequired: () => validation,
      _hoistedOptions: args.map((arg, index) => ({
        name: commandData?.options?.[index]?.name || `arg${index}`,
        value: arg,
        type: 3 })) },

    createdTimestamp: message.createdTimestamp,
    createdAt: message.createdAt,
    _commandStartTime: commandStartTime,
    _isPrefixCommand: true,

    client: message.client,

    deferred: false,
    replied: false,
    _replyMessage: null,

    deleteReply: async () => {
      const replyMessage = coordinator.getReplyMessage();
      if (replyMessage?.deletable) {
        return replyMessage.delete();
      }
      if (message.deletable) {
        return message.delete();
      }
    },

    fetchReply: async () => coordinator.getReplyMessage() || message,
    webhook: null };

  const coordinator = ResponseCoordinator.attach(mockInteraction, { message });

  mockInteraction.reply = (payload) => coordinator.respond(payload);
  mockInteraction.editReply = (payload) => coordinator.edit(payload);
  mockInteraction.followUp = (payload) => coordinator.followUp(payload);
  mockInteraction.deferReply = () => coordinator.deferLocal();

  InteractionHelper.patchInteractionResponses(mockInteraction);

  return mockInteraction;
}

export function supportsPrefixExecution(command) {
  return !isPrefixRestrictedCommand(command) && Boolean(command.prefixExecute || command.execute);
}

export async function executePrefixCommand(command, message, args, client, prefixOverride = null, guildConfig = null) {
  if (!supportsPrefixExecution(command)) return;
  const mockInteraction = await createMockInteraction(message, command.data, args);
  const coordinator = mockInteraction._responseCoordinator;
  const prefix = prefixOverride || getCommandPrefix();

  try {
    const permissionAllowed = await enforceDefaultCommandPermissions(mockInteraction, command, {
      source: 'messageAdapter.executePrefixCommand',
      guildConfig });
    if (!permissionAllowed) {
      return;
    }

    const validation = mockInteraction.options.validateRequired();
    if (!validation.valid) {
      await coordinator.respondUsageFromCommand(prefix, command.data, validation);
      return;
    }

    if (command.prefixExecute) {
      await command.prefixExecute(mockInteraction, guildConfig, client);
    } else {
      await command.execute(mockInteraction, guildConfig, client);
    }
  } catch (error) {
    await handleInteractionError(mockInteraction, error, {
      type: 'prefix_command',
      command: command.data?.name,
      source: 'messageAdapter.executePrefixCommand' });
  }
}
