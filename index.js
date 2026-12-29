import 'dotenv/config';
import YurisChamber from './src/app.js';
import { handleTaskError, ErrorCodes } from './src/utils/errorHandler.js';

const bot = new YurisChamber();

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => bot.shutdown(signal));
}

process.on('uncaughtException', error => {
  handleTaskError('uncaught_exception', error, { fatal: true });
  void bot.shutdown('uncaughtException', 1);
});

process.on('unhandledRejection', reason => {
  if ([10062, 40060, 50027].includes(reason?.code)) return;
  handleTaskError('unhandled_rejection', reason instanceof Error ? reason : new Error(String(reason)), {
    errorCode: ErrorCodes.UNHANDLED_REJECTION,
  });
});

bot.start().catch(error => {
  if (bot.stopping) return;
  handleTaskError('startup', error, { fatal: true });
  return bot.shutdown('STARTUP_ERROR', 1);
});
