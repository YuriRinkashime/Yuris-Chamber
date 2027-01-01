import { isServerAdmin, denyAdmin } from '../../utils/permissionGuard.js';
import { MessageFlags, SlashCommandBuilder, PermissionFlagsBits, PermissionsBitField, ChannelType } from 'discord.js';
import { createEmbed, successEmbed, infoEmbed, warningEmbed } from '../../utils/embeds.js';
import { logEvent } from '../../utils/moderation.js';
import { logger } from '../../utils/logger.js';
import { getColor } from '../../config/bot.js';

import { InteractionHelper } from '../../utils/interactionHelper.js';
import { replyUserError, ErrorTypes } from '../../utils/errorHandler.js';
export default {
    data: new SlashCommandBuilder()
        .setName("unlock")
        .setDescription(
            "Restore the previous @everyone send permission in this channel.",
        )
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
    category: "moderation",

    async execute(interaction, config, client) {
        if (!isServerAdmin(interaction)) return denyAdmin(interaction);
        const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
        if (!deferSuccess) {
            logger.warn(`Unlock interaction defer failed`, {
                userId: interaction.user.id,
                guildId: interaction.guildId,
                commandName: 'unlock'
            });
            return;
        }

        const channel = interaction.channel;
        const everyoneRole = interaction.guild.roles.everyone;

        try {
            const key = 'guild:' + interaction.guildId + ':sendLock:' + channel.id;
            const saved = await client.db.get(key);
            const overwrite = channel.permissionOverwrites.cache?.get(everyoneRole.id);
            if (channel.permissionOverwrites.cache && !overwrite?.deny.has(PermissionFlagsBits.SendMessages)) {
                return replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'No explicit lock to remove.' });
            }
            await channel.permissionOverwrites.edit(
                everyoneRole,
                { SendMessages: saved?.previous ?? null },
                {
                    type: 0,
                    reason: `Channel unlocked by ${interaction.user.tag}`,
                },
            );
            if (saved) await client.db.delete(key);

            await logEvent({
                client,
                guild: interaction.guild,
                event: {
                    action: "Channel Unlocked",
                    target: channel.toString(),
                    executor: `${interaction.user.tag} (${interaction.user.id})`,
                    metadata: {
                        channelId: channel.id,
                        category: channel.parent?.name || 'None'
                    }
                }
            });

            await InteractionHelper.safeEditReply(interaction, {
                embeds: [
                    successEmbed(
                        `🔓 **Channel Unlocked**`,
                        `${channel} has its previous send permission restored.`,
                    ),
                ],
            });
        } catch (error) {
            logger.error('Unlock command error:', error);
            await replyUserError(interaction, { type: ErrorTypes.PERMISSION, message: 'An unexpected error occurred while trying to unlock the channel. Check my permissions (I need \'Manage Channels\').' });
        }
    }
};