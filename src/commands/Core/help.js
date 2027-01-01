import { logger } from '../../utils/logger.js';
import { scheduleTask } from '../../utils/taskTimers.js';
import {
    SlashCommandBuilder,
    MessageFlags,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
} from "discord.js";
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { createSelectMenu } from "../../utils/components.js";
import {
    buildV2Payload,
    createContainer,
    isValidHttpsUrl,
    section,
    separator,
    textDisplay,
    thumbnail,
    truncateText,
} from "../../utils/componentsV2.js";
import { isServerAdmin } from '../../utils/permissionGuard.js';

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

export async function createInitialHelpMenu(client, { edit = false, interaction } = {}) {
    const staff = isServerAdmin(interaction);
    const categories = new Set();
    for (const command of client?.commands?.values() ?? []) {
        if (staff || command.data.default_member_permissions == null) categories.add(command.category);
    }
    const categoryDirs = [...categories].sort();

    const options = [
        {
            label: truncateText("📋 All Commands", 45),
            description: truncateText("Browse every available command in a single list", 100),
            value: ALL_COMMANDS_ID,
        },
        ...categoryDirs.slice(0, 24).map((category) => {
            const categoryName = formatCategoryName(category);
            const icon = CATEGORY_ICONS[categoryName] || "🔍";
            return {
                label: truncateText(`${icon} ${categoryName}`, 45),
                description: truncateText(`View commands in the ${categoryName} category`, 100),
                value: category,
            };
        }),
    ];

    const botName = client?.user?.username || "Bot";
    const avatarUrl = client?.user?.displayAvatarURL?.({ size: 256 });
    const headerText = `### 📖 ${botName} Help\nCommands for BANORANT · verify, ranks, birthday, and more.`;
    const headerBlock = isValidHttpsUrl(avatarUrl)
        ? section([headerText], thumbnail(avatarUrl, botName))
        : textDisplay(headerText, 300);

    const gettingStartedBlock = textDisplay(
        [
            '**Getting Started (BANORANT)**',
            '**1. Verify** — Go to `#verify` and complete Age → Gender → Rank.',
            '**2. Birthday** — Use `/birthday set` in `#setupyour-birthday`.',
            '**3. Rank** — Use `/rankupdate` in `#rank-update`.',
        ].join('\n'),
        600,
    );

    const commandsBlock = textDisplay(
        [
            '**Useful Commands**',
            '`/help` — This menu',
            '`/profile [user]` — XP, birthday and saved VALORANT rank',
            '`/search <query>` — Pick a track to queue in voice',
            '`/birthday set|view|remove` — Birthday & age roles',
            '`/rankupdate` — Change Valorant rank role',
            '`/ranklink link|sync` — Link a Riot ID, sync roles, or use Rank Hub',
            '`/valostats` — Rank and recent matches',
            '`/lfg` — Squad finder (VALORANT & Other Games)',
            '`/crosshair` — Save and copy crosshairs',
            '`/tempvc` — Manage your squad room',
            '`/leaderboard` — Server XP standings',
            '`/ping` — Bot latency',
            ...(staff ? [
                '',
                '**Staff**',
                '`/channelrules` · `/logging` · `/levelrewards` · `/ranklink panel|autosync|setrole|roles` · `/setroles` · `/serveraudit` · `/tempvc setup` · `/channellock`',
            ] : []),
        ].join('\n'),
        1500,
    );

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

    const container = createContainer({
        accentColor: 'yuri',
        components: [
            headerBlock,
            separator(),
            gettingStartedBlock,
            commandsBlock,
            separator(),
            buttonRow,
            selectRow,
            textDisplay('-# Made by Yuri Rinkashime', 100),
        ],
    });

    return buildV2Payload(container, { edit });
}

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName("help")
        .setDescription("Displays the help menu with all available commands"),

    async execute(interaction, guildConfig, client) {
        if (!await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral })) return;

        const payload = await createInitialHelpMenu(client, { interaction });

        if (!await InteractionHelper.safeEditReply(interaction, payload)) return;

        scheduleTask(client, async () => {
            try {
                if (!InteractionHelper.isInteractionValid(interaction)) {
                    return;
                }

                const closedContainer = createContainer({
                    accentColor: 'muted',
                    components: [
                        textDisplay('### Help Menu Closed\nHelp menu has been closed. Use `/help` again.', 300),
                    ],
                });

                await InteractionHelper.safeEditReply(
                    interaction,
                    buildV2Payload(closedContainer, { edit: true }),
                );
            } catch (error) {
                logger.debug('Help menu close edit failed (interaction may have expired):', error?.message);
            }
        }, HELP_MENU_TIMEOUT_MS);
    },
};
