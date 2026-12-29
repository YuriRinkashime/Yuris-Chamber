import { logger } from '../../utils/logger.js';
import {
    SlashCommandBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
} from "discord.js";
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { createEmbed } from "../../utils/embeds.js";
import {
    createSelectMenu,
} from "../../utils/components.js";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CATEGORY_SELECT_ID = "help-category-select";
const ALL_COMMANDS_ID = "help-all-commands";
const BUG_REPORT_BUTTON_ID = "help-bug-report";
const HELP_MENU_TIMEOUT_MS = 5 * 60 * 1000;

const CATEGORY_ICONS = {
    Core: "ℹ️",
    Music: "🎵",
    Utility: "🔧",
    Valorant: "🎯",
    Moderation: "🛡️",
    Welcome: "👋",
    Giveaway: "🎉",
    Tools: "🛠️",
    Search: "🔍",
    Birthday: "🎂",
    Verification: "✅",
};

function formatCategoryName(rawCategory) {
    return rawCategory
        .replace(/_/g, '')
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .replace(/\b\w/g, (char) => char.toUpperCase());
}

export async function createInitialHelpMenu(client) {
    const commandsPath = path.join(__dirname, "../../commands");
    const categoryDirs = (
        await fs.readdir(commandsPath, { withFileTypes: true })
    )
        .filter((dirent) => dirent.isDirectory())
        .map((dirent) => dirent.name)
        .sort();

    const options = [
        {
            label: "📋 All Commands",
            description: "Browse every available command in a single list",
            value: ALL_COMMANDS_ID,
        },
        ...categoryDirs.map((category) => {
            const categoryName = formatCategoryName(category);
            const icon = CATEGORY_ICONS[categoryName] || "🔍";
            return {
                label: `${icon} ${categoryName}`,
                description: `View commands in the ${categoryName} category`,
                value: category,
            };
        }),
    ];

        const botName = client?.user?.username || "Bot";
    const embed = createEmbed({
        title: `📖 ${botName} Help`,
        description: "Commands for BANORANT · verify, ranks, birthday, and more.",
        color: 'primary',
        thumbnail: client.user?.displayAvatarURL?.({ size: 1024 }),
        fields: [
            {
                name: 'Getting Started (BANORANT)',
                value: [
                    '**1. Verify** — Go to `#verify` and complete Age → Gender → Rank.',
                    '**2. Birthday** — Use `/birthday set` in `#setupyour-birthday`.',
                    '**3. Rank** — Use `/rankupdate` in `#rank-update`.',
                ].join('\n'),
                inline: false,
            },
            {
                name: 'Useful commands',
                value: [
                    '`/help` — This menu',
                    '`/birthday set|view|remove` — Birthday & age roles',
                    '`/rankupdate` — Change Valorant rank role',
                    '`/ranklink link` and `/ranklink sync` — Link a Riot ID and refresh your role',
                    '`/valostats` — Rank and recent matches',
                    '`/crosshair` — Save and copy crosshairs',
                    '`/tempvc` — Manage your squad room',
                    '`/leaderboard` — Server XP standings',
                    '`/ping` — Bot latency',
                ].join('\n'),
                inline: false,
            },
            {
                name: 'Staff',
                value: [
                    '`/setroles` — Create rank roles',
                    '`/serveraudit` — Check server setup and preview missing channels',
                    '`/tempvc setup` — Configure a squad lobby',
                    '`/roleinfo` — User / role IDs',
                    '`/deleterole` — Delete a role',
                    '`/channellock` — Lock channel to specific commands',
                ].join('\n'),
                inline: false,
            },
        ],
    });

    embed.setFooter({
        text: "Made by Yuri Rinkashime",
    });
    embed.setTimestamp();
    embed.setTimestamp();

    const bugReportButton = new ButtonBuilder()
        .setCustomId(BUG_REPORT_BUTTON_ID)
        .setLabel("Report Bug")
        .setStyle(ButtonStyle.Danger);

    const supportButton = new ButtonBuilder()
        .setLabel("Official Website")
        .setURL("https://rinkayuriswebsite.freedev.app/")
        .setStyle(ButtonStyle.Link);

    const selectRow = createSelectMenu(
        CATEGORY_SELECT_ID,
        "Select to view the commands",
        options,
    );

    const buttonRow = new ActionRowBuilder().addComponents([
        bugReportButton,
        supportButton,
    ]);

    return {
        embeds: [embed],
        components: [buttonRow, selectRow],
    };
}

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName("help")
        .setDescription("Displays the help menu with all available commands"),

    async execute(interaction, guildConfig, client) {
        
        await InteractionHelper.safeDefer(interaction);
        
        const { embeds, components } = await createInitialHelpMenu(client);

        await InteractionHelper.safeEditReply(interaction, {
            embeds,
            components,
        });

        setTimeout(async () => {
            try {
                if (!InteractionHelper.isInteractionValid(interaction)) {
                    return;
                }

                const closedEmbed = createEmbed({
                    title: "Help menu closed",
                    description: "Help menu has been closed, use /help again.",
                    color: "secondary",
                });

                await InteractionHelper.safeEditReply(interaction, {
                    embeds: [closedEmbed],
                    components: [],
                });
            } catch (error) {
                logger.debug('Help menu close edit failed (interaction may have expired):', error?.message);
            }
        }, HELP_MENU_TIMEOUT_MS);
    },
};
