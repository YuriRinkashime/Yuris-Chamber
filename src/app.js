import { Client, Collection, Events, Options, GatewayIntentBits, Partials } from 'discord.js';
import cron from 'node-cron';
import { stopTaskTimers } from './utils/taskTimers.js';
import { stopTempVcTimers } from './services/tempVcService.js';
import { ExpiringMap } from './utils/expiringMap.js';
import config from './config/application.js';
import { validateConfig } from './config/bot.js';
import { db, initializeDatabase } from './utils/database.js';
import { logger, startupLog, shutdownLog } from './utils/logger.js';
import { checkBirthdays } from './services/birthdayService.js';
import { checkGiveaways } from './services/giveawayService.js';
import { checkPolls } from './services/pollService.js';
import { sweepParties } from './services/lfg.js';
import { runRankAutoSync } from './services/rankLinkService.js';
import { loadRuntimeSettings } from './services/runtimeSettings.js';
import { loadCommands, registerCommands } from './handlers/loaders/commandLoader.js';
import loadEvents from './handlers/loaders/events.js';
import loadInteractions from './handlers/loaders/interactions.js';
import { runSafeTask } from './utils/errorHandler.js';
import { MusicManager, parseLavalinkNodes } from './music/musicManager.js';

export default class YurisChamber extends Client {
  constructor({ exit = code => process.exit(code) } = {}) {
    super({
      makeCache: Options.cacheWithLimits({
        ...Options.DefaultMakeCacheSettings,
        MessageManager: 20,
        ReactionManager: 10,
        ReactionUserManager: 10,
        GuildMemberManager: {
          maxSize: 200,
          keepOverLimit: member => member.id === member.client.user?.id,
        },
        UserManager: {
          maxSize: 500,
          keepOverLimit: user => user.id === user.client.user?.id,
        },
      }),
      sweepers: {
        ...Options.DefaultSweeperSettings,
        messages: { interval: 300, lifetime: 600 },
      },
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildModeration,
        GatewayIntentBits.GuildVoiceStates,
      ],
      partials: [Partials.Channel, Partials.Message],
    });

    this.config = config;
    this.commands = new Collection();
    this.events = new Collection();
    this.buttons = new Collection();
    this.selectMenus = new Collection();
    this.modals = new Collection();
    this.cooldowns = new ExpiringMap();
    this.db = db;
    this.music = null;
    this.jobs = [];
    this.activeJobs = new Set();
    this.exit = exit;
    this.exitCode = 0;

    this.setupMusic();
  }

  setupMusic() {
    let nodes = [];
    try {
      nodes = parseLavalinkNodes(process.env);
    } catch (error) {
      logger.error(`Invalid Lavalink configuration: ${error.message}`);
      return;
    }

    if (!nodes.length && !process.env.LAVALINK_DYNAMIC_API?.trim()) return;

    this.music = new MusicManager(this, { nodes });
    this.on('raw', (packet) => this.music?.sendRawData(packet));
    this.once(Events.ClientReady, () => {
      this.music?.init().catch((error) => {
        logger.error('Failed to initialize MusicManager', error);
      });
    });
  }

  async start() {
    const errors = validateConfig();
    if (errors.length) throw new Error(errors.join('\n'));

    startupLog("Starting Yuri's Chamber...");
    await loadCommands(this);
    await loadEvents(this);
    await loadInteractions(this);
    if (this.stopping) return;
    await initializeDatabase();
    if (this.stopping) return;
    await loadRuntimeSettings(this);
    if (this.stopping) return;

    await this.login(this.config.bot.token);
    if (this.stopping) return;
    await registerCommands(this, { clientId: this.config.bot.clientId });
    if (this.stopping) return;
    this.setupCronJobs();
    startupLog(`Online with ${this.commands.size} commands and ${this.db.getConnectionType()} storage`);
  }

  setupCronJobs() {
    for (const [name, schedule, task] of [
      ['birthday_check', '*/15 * * * *', checkBirthdays],
      ['giveaway_check', '* * * * *', checkGiveaways],
      ['poll_check', '* * * * *', checkPolls],
      ['lfg_sweep', '* * * * *', sweepParties],
      ['rank_auto_sync', '*/15 * * * *', runRankAutoSync],
      ['cooldown_sweep', '* * * * *', client => client.cooldowns.sweep()],
    ]) {
      const run = runSafeTask(name, () => task(this));
      this.jobs.push(cron.schedule(schedule, async () => {
        if (this.stopping) return;
        const pending = run();
        this.activeJobs.add(pending);
        try {
          await pending;
        } finally {
          this.activeJobs.delete(pending);
        }
      }, { noOverlap: true }));
    }
  }

  shutdown(reason, code = 0) {
    // Concurrent signals share cleanup. A fatal error still determines the exit status.
    this.exitCode = Math.max(this.exitCode, code);
    this.stopping ??= this.stopResources(reason);
    return this.stopping;
  }

  async stopResources(reason) {
    shutdownLog(`Stopping bot (${reason})`);
    const cleanup = async (label, stop) => {
      try {
        await stop();
      } catch (error) {
        logger.error(`Failed to stop ${label}`, error);
        this.exitCode = 1;
      }
    };
    stopTaskTimers(this);
    stopTempVcTimers();
    await Promise.all(this.jobs.map(job => cleanup('cron job', () => job.stop())));
    if (this.music) {
      await cleanup('music', () => this.music.shutdown());
    }
    await Promise.allSettled(this.activeJobs);
    await cleanup('Discord', () => this.destroy());
    await cleanup('database', () => this.db.close());
    shutdownLog('Bot stopped.');
    this.exit(this.exitCode);
  }
}
