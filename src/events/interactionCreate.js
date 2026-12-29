import { prepareMusicCommand } from '../music/helpers.js';
import { channelAllows } from '../utils/channelLocks.js';
import { checkChannelRules } from '../services/channelRules.js';
import { Events, MessageFlags } from 'discord.js';
import { logger } from '../utils/logger.js';
import { getGuildConfig } from '../services/config/guildConfig.js';
import {
  getBotMessage,
  isOwner,
  isCommandCategoryEnabled,
  isMaintenanceMode } from '../config/bot.js';
import botConfig from '../config/bot.js';
import { handleInteractionError, createError, ErrorTypes, ErrorCodes } from '../utils/errorHandler.js';
import { InteractionHelper } from '../utils/interactionHelper.js';
import { createInteractionTraceContext, runWithTraceContext } from '../utils/logger.js';
import { validateChatInputPayloadOrThrow } from '../utils/commandInputValidation.js';
import { enforceAbuseProtection, formatCooldownDuration } from '../utils/abuseProtection.js';
import { isCommandEnabledInConfig, isProtectedCommand } from '../services/commandAccessService.js';
import { resolveSlashAccessKey } from '../utils/messageAdapter.js';
import { ResponseCoordinator } from '../utils/responseCoordinator.js';
import { enforceDefaultCommandPermissions } from '../utils/permissionGuard.js';
import { getMaintenanceMessage } from '../services/runtimeSettings.js';

const PRIVATE_DEFER = new Set([
  'ban', 'kick', 'setroles', 'usernotes', 'cases', 'warnings', 'birthday',
  'serveraudit', 'tempvc', 'ranklink', 'valostats', 'crosshair', 'channelrules',
]);

const COMMAND_ERROR_SUBTYPES = {
  warn: 'warn_failed',
  kick: 'kick_failed',
  ban: 'ban_failed',
  unban: 'unban_failed',
  timeout: 'timeout_failed',
  untimeout: 'untimeout_failed',
  warnings: 'warnings_view_failed',
  giveaway: 'giveaway_failed',
};

function withTraceContext(context = {}, traceContext = {}) {
  return {
    traceId: traceContext.traceId,
    guildId: context.guildId || traceContext.guildId,
    userId: context.userId || traceContext.userId,
    command: context.commandName || traceContext.command,
    ...context };
}

// The dispatcher owns the single response, even if the node answers late.
async function dispatchAutocomplete(interaction, client) {
  let timer;
  let choices = [];
  try {
    const command = client.commands.get(interaction.commandName);
    const remaining = 2400 - Math.max(0, Date.now() - (interaction.createdTimestamp ?? Date.now()));
    if (remaining > 0 && command?.autocomplete && (!isMaintenanceMode() || isOwner(interaction.user?.id))) {
      choices = await Promise.race([
        command.autocomplete(interaction, client),
        new Promise(resolve => { timer = setTimeout(() => resolve([]), remaining); }),
      ]);
    }
  } catch (error) {
    logger.debug('Autocomplete failed:', error?.message);
  } finally {
    clearTimeout(timer);
  }
  if (!interaction.responded) {
    try {
      await interaction.respond(Array.isArray(choices) ? choices : []);
    } catch (error) {
      logger.debug('Autocomplete response unavailable:', error?.message);
    }
  }
}

export default {
  name: Events.InteractionCreate,
  async execute(interaction, client) {
    const interactionTraceContext = createInteractionTraceContext(interaction);
    interaction.traceContext = interactionTraceContext;
    interaction.traceId = interactionTraceContext.traceId;

    return runWithTraceContext(interactionTraceContext, async () => {
      try {
        InteractionHelper.patchInteractionResponses(interaction);
        ResponseCoordinator.attach(interaction);

        if (interaction.isAutocomplete()) return dispatchAutocomplete(interaction, client);

        if (isMaintenanceMode() && !isOwner(interaction.user?.id)) {
          await interaction.reply({
            content: getMaintenanceMessage(),
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
          });
          return;
        }

        if (interaction.isChatInputCommand()) {
          try {
            logger.info(`Command executed: /${interaction.commandName} by ${interaction.user.tag}`, {
              event: 'interaction.command.received',
              traceId: interactionTraceContext.traceId,
              guildId: interaction.guildId,
              userId: interaction.user?.id,
              command: interaction.commandName });

            validateChatInputPayloadOrThrow(
              interaction,
              withTraceContext(
                {
                  type: 'command_input_validation',
                  commandName: interaction.commandName },
                interactionTraceContext,
              ),
            );

            const command = client.commands.get(interaction.commandName);

            if (!command) {
              throw createError(
                `No command matching ${interaction.commandName} was found.`,
                ErrorTypes.CONFIGURATION,
                'Sorry, that command does not exist.',
                withTraceContext(
                  { commandName: interaction.commandName },
                  interactionTraceContext,
                ),
              );
            }

            // ===== Custom error: server commands in DMs =====
            if (!interaction.guildId) {
              const DM_ALLOWED = new Set([
                'help',
                'botstatus',
              ]);
              if (!DM_ALLOWED.has(interaction.commandName)) {
                throw createError(
                  `Command ${interaction.commandName} used in DM`,
                  ErrorTypes.CONFIGURATION,
                  "❌ **Server only**\n\nThis command can't be used in DMs.\nOpen a server where **Yuri's Chamber** is online and run it there.",
                  withTraceContext(
                    {
                      commandName: interaction.commandName,
                      subtype: 'dm_blocked' },
                    interactionTraceContext,
                  ),
                );
              }
            }

            if (!isCommandCategoryEnabled(command.category)) {
              throw createError(
                `Feature disabled for category ${command.category}`,
                ErrorTypes.CONFIGURATION,
                getBotMessage('commandDisabled'),
                withTraceContext(
                  {
                    commandName: interaction.commandName,
                    category: command.category },
                  interactionTraceContext,
                ),
              );
            }

            if (command.category === 'Music' && !await prepareMusicCommand(interaction)) return;

            if (PRIVATE_DEFER.has(interaction.commandName) &&
                !await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral })) return;

            const defaultCooldownSec =
              Number(botConfig.commands?.defaultCooldown) || 0;
            if (defaultCooldownSec > 0 && !isOwner(interaction.user.id)) {
              const cooldownKey = `${interaction.user.id}:${interaction.commandName}`;
              const expiresAt = client.cooldowns.get(cooldownKey);

              if (expiresAt && Date.now() < expiresAt) {
                const remainingSec = Math.ceil((expiresAt - Date.now()) / 1000);
                throw createError(
                  `Default command cooldown active for ${interaction.commandName}`,
                  ErrorTypes.RATE_LIMIT,
                  getBotMessage('cooldownActive', { time: `${remainingSec}s` }),
                  withTraceContext(
                    {
                      commandName: interaction.commandName,
                      remainingSec },
                    interactionTraceContext,
                  ),
                );
              }

              client.cooldowns.set(
                cooldownKey,
                Date.now() + defaultCooldownSec * 1000,
              );
            }

            const abuseProtection = await enforceAbuseProtection(
              interaction,
              command,
              interaction.commandName,
            );
            if (!abuseProtection.allowed) {
              const formattedCooldown = formatCooldownDuration(
                abuseProtection.remainingMs,
              );
              throw createError(
                `Risky command cooldown active for ${interaction.commandName}`,
                ErrorTypes.RATE_LIMIT,
                `This command is on cooldown. Please wait ${formattedCooldown} before trying again.`,
                withTraceContext(
                  {
                    commandName: interaction.commandName,
                    subtype: 'command_cooldown',
                    expected: true,
                    cooldownMs: abuseProtection.remainingMs,
                    cooldownWindowMs: abuseProtection.policy?.windowMs,
                    cooldownMaxAttempts: abuseProtection.policy?.maxAttempts },
                  interactionTraceContext,
                ),
              );
            }

            let guildConfig = null;
            // Owner recovery actions must still work when guild settings are unavailable.
            if (interaction.guild && !isProtectedCommand(interaction.commandName)) {
              const [allowed, ruleCheck, settings] = await Promise.all([
                channelAllows(client, interaction.guildId, interaction.channel ?? { id: interaction.channelId },
                  interaction.member, interaction.commandName),
                checkChannelRules(client, interaction, command),
                getGuildConfig(client, interaction.guild.id, interactionTraceContext),
              ]);
              if (!allowed) {
                const content = 'This command is not allowed in this channel.';
                if (interaction.deferred) await interaction.editReply({ content });
                else await interaction.reply({ content, flags: MessageFlags.Ephemeral });
                return;
              }
              if (!ruleCheck.allowed) {
                const redirectPayload = {
                  content: ruleCheck.message,
                  allowedMentions: { parse: [] },
                };
                const isPublicMusicDefer = command.category === 'Music'
                  && !['pause', 'resume', 'dj'].includes(interaction.commandName)
                  && !(interaction.commandName === 'playlist' && interaction.options?.getSubcommand?.(false) !== 'load');
                if (!interaction.deferred) {
                  await interaction.reply({ ...redirectPayload, flags: MessageFlags.Ephemeral });
                } else if (isPublicMusicDefer && typeof interaction.deleteReply === 'function' && typeof interaction.followUp === 'function') {
                  await interaction.deleteReply().catch(() => {});
                  await interaction.followUp({ ...redirectPayload, flags: MessageFlags.Ephemeral });
                } else {
                  await interaction.editReply(redirectPayload);
                }
                return;
              }
              guildConfig = settings;
              const accessKey = resolveSlashAccessKey(interaction);
              if (!isCommandEnabledInConfig(guildConfig, accessKey, command.category)) {
                throw createError(
                  `Command ${accessKey} is disabled in this guild`,
                  ErrorTypes.CONFIGURATION,
                  'This command has been disabled for this server.',
                  withTraceContext(
                    {
                      commandName: accessKey,
                      guildId: interaction.guild.id },
                    interactionTraceContext,
                  ),
                );
              }
            }

            const permissionAllowed =
              await enforceDefaultCommandPermissions(interaction, command, {
                source: 'interactionCreate',
                guildConfig });
            if (!permissionAllowed) {
              return;
            }

            await command.execute(interaction, guildConfig, client);
          } catch (error) {
            await handleInteractionError(
              interaction,
              error,
              withTraceContext(
                {
                  type: 'command',
                  commandName: interaction.commandName,
                  subtype:
                    COMMAND_ERROR_SUBTYPES[interaction.commandName] ||
                    error?.context?.subtype },
                interactionTraceContext,
              ),
            );
          }
        } else if (interaction.isButton()) {
          const [customId, ...args] = interaction.customId.split(':');
          const button = client.buttons.get(customId);

          if (!button) {
            if (!interaction.customId.includes(':')) {
              return;
            }

            throw createError(
              `No button handler found for ${customId}`,
              ErrorTypes.CONFIGURATION,
              'This button is not available.',
              withTraceContext({ customId }, interactionTraceContext),
            );
          }

          try {
            await button.execute(interaction, client, args);
          } catch (error) {
            await handleInteractionError(
              interaction,
              error,
              withTraceContext(
                {
                  type: 'button',
                  customId: interaction.customId,
                  handler: 'general' },
                interactionTraceContext,
              ),
            );
          }
        } else if (interaction.isStringSelectMenu()) {
          const [customId, ...args] = interaction.customId.split(':');
          const selectMenu = client.selectMenus.get(customId);

          if (!selectMenu) {
            if (!interaction.customId.includes(':')) {
              return;
            }

            throw createError(
              `No select menu handler found for ${customId}`,
              ErrorTypes.CONFIGURATION,
              'This select menu is not available.',
              withTraceContext({ customId }, interactionTraceContext),
            );
          }

          try {
            await selectMenu.execute(interaction, client, args);
          } catch (error) {
            await handleInteractionError(
              interaction,
              error,
              withTraceContext(
                {
                  type: 'select_menu',
                  customId: interaction.customId },
                interactionTraceContext,
              ),
            );
          }
        } else if (interaction.isModalSubmit()) {
          const [customId, ...args] = interaction.customId.split(':');
          const modal = client.modals.get(customId);

          if (!modal) {
            if (!interaction.customId.includes(':')) {
              return;
            }

            throw createError(
              `No modal handler found for ${customId}`,
              ErrorTypes.CONFIGURATION,
              'This form is not available.',
              withTraceContext({ customId }, interactionTraceContext),
            );
          }

          try {
            await modal.execute(interaction, client, args);
          } catch (error) {
            await handleInteractionError(
              interaction,
              error,
              withTraceContext(
                {
                  type: 'modal',
                  customId: interaction.customId,
                  handler: 'general' },
                interactionTraceContext,
              ),
            );
          }
        }
      } catch (error) {
        logger.error('Unhandled error in interactionCreate:', {
          event: 'interaction.unhandled_error',
          errorCode: ErrorCodes.INTERACTION_UNHANDLED,
          error,
          traceId: interactionTraceContext.traceId,
          interactionId: interaction.id,
          guildId: interaction.guildId,
          userId: interaction.user?.id });

        try {
          await handleInteractionError(
            interaction,
            error,
            withTraceContext(
              {
                type: 'interaction',
                commandName: interaction.commandName,
                customId: interaction.customId,
                source: 'interactionCreate.unhandled' },
              interactionTraceContext,
            ),
          );
        } catch (replyError) {
          logger.error('Failed to send fallback error response:', {
            event: 'interaction.error_response_failed',
            errorCode: ErrorCodes.INTERACTION_RESPONSE_FAILED,
            error: replyError,
            traceId: interactionTraceContext.traceId });
        }
      }
    });
  },
};
