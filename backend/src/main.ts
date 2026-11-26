import 'reflect-metadata';
import 'dotenv/config';
import { Logger } from '@nestjs/common';
import { createApp } from './app.factory';
import { AppConfig, loadConfig } from './config/app-config';

async function bootstrap(): Promise<void> {
  const config = new AppConfig(loadConfig());
  const logger = new Logger('Bootstrap');
  if (config.isProduction && !config.cookieSecure) {
    logger.warn('COOKIE_SECURE=false in production mode: only acceptable for local HTTP testing.');
  }
  const app = await createApp(config);
  await app.listen(config.port, '0.0.0.0');
  logger.log(`FFlinks API listening on :${config.port} (${config.nodeEnv})`);
}

bootstrap().catch((err: Error) => {
  // Configuration errors are printed without stack noise; never print secrets.
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
