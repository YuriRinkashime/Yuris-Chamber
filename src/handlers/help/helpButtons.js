import { createAllCommandsMenu } from './helpSelectMenus.js';
import { createInitialHelpMenu } from '../../commands/Core/help.js';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { logger } from '../../utils/logger.js';
import {
    buildV2Payload,
    createContainer,
    separator,
    textDisplay,
} from '../../utils/componentsV2.js';

const BACK_BUTTON_ID = "help-back-to-main";
const PAGINATION_PREFIX = "help-page";
const BUG_REPORT_BUTTON_ID = "help-bug-report";

export const helpBackButton = {
    name: BACK_BUTTON_ID,
    async execute(interaction, client) {
        try {
            if (!interaction.deferred && !interaction.replied) {
                await interaction.deferUpdate();
            }

            const payload = await createInitialHelpMenu(client, { edit: true });
            await interaction.editReply(payload);
        } catch (error) {
            if (error?.code === 40060 || error?.code === 10062) {
                logger.warn('Help back button interaction already acknowledged or expired.', {
                    event: 'interaction.help.button.unavailable',
                    errorCode: String(error.code),
                    customId: interaction.customId,
                    interactionId: interaction.id,
                });
                return;
            }

            throw error;
        }
    },
};

export const helpBugReportButton = {
    name: BUG_REPORT_BUTTON_ID,
    async execute(interaction) {
        const githubButton = new ButtonBuilder()
            .setLabel('🐛 Report Bug on GitHub')
            .setStyle(ButtonStyle.Link)
            .setURL('https://github.com/codebymitch/YurisChamber/issues');

        const bugRow = new ActionRowBuilder().addComponents(githubButton);

        const bugContainer = createContainer({
            accentColor: 'danger',
            components: [
                textDisplay(
                    [
                        '### 🐛 Bug Report',
                        'Found a bug? Please report it on our GitHub Issues page!',
                        '',
                        '**When reporting a bug, please include:**',
                        '• Detailed description of the issue',
                        '• Steps to reproduce the problem',
                        '• Screenshots if applicable',
                        '• Your bot version and environment',
                    ].join('\n'),
                    900,
                ),
                separator(),
                bugRow,
                textDisplay('-# YurisChamber Bug Reporting System', 100),
            ],
        });

        await interaction.reply(buildV2Payload(bugContainer, { ephemeral: true }));
    },
};

export function getPaginationInfo(components) {
    const stack = Array.isArray(components) ? [...components] : [];

    while (stack.length > 0) {
        const raw = stack.shift();
        const node = typeof raw?.toJSON === 'function' ? raw.toJSON() : raw;
        if (!node || typeof node !== 'object') continue;

        const customId = node.customId ?? node.custom_id;
        if (customId === `${PAGINATION_PREFIX}_page`) {
            const label = node.label || '';
            const match = label.match(/Page\s+(\d+)\s+of\s+(\d+)/i);
            if (match) {
                return {
                    currentPage: Number(match[1]),
                    totalPages: Number(match[2]),
                };
            }
        }

        if (Array.isArray(node.components)) {
            stack.push(...node.components);
        }
    }

    return { currentPage: 1, totalPages: 1 };
}

export const helpPaginationButton = {
    name: `${PAGINATION_PREFIX}_next`,
    async execute(interaction, client) {
        try {
            if (!interaction.deferred && !interaction.replied) {
                await interaction.deferUpdate();
            }

            const { currentPage, totalPages } = getPaginationInfo(interaction.message?.components);

            let nextPage = currentPage;
            switch (interaction.customId) {
                case `${PAGINATION_PREFIX}_first`:
                    nextPage = 1;
                    break;
                case `${PAGINATION_PREFIX}_prev`:
                    nextPage = Math.max(1, currentPage - 1);
                    break;
                case `${PAGINATION_PREFIX}_next`:
                    nextPage = Math.min(totalPages, currentPage + 1);
                    break;
                case `${PAGINATION_PREFIX}_last`:
                    nextPage = totalPages;
                    break;
                default:
                    nextPage = currentPage;
                    break;
            }

            const { content, embeds, components, flags } = await createAllCommandsMenu(nextPage, client, { edit: true });
            await interaction.editReply({ content, embeds, components, flags });
        } catch (error) {
            if (error?.code === 40060 || error?.code === 10062) {
                logger.warn('Help pagination interaction already acknowledged or expired.', {
                    event: 'interaction.help.pagination.unavailable',
                    errorCode: String(error.code),
                    customId: interaction.customId,
                    interactionId: interaction.id,
                });
                return;
            }

            throw error;
        }
    },
};
