import { ApiConfigSchema, loadConfig } from '@erp/modules/platform';
import { createApp } from './bootstrap';
import { HealthController } from './health.controller';
import { createLogger } from './logging';

/** Délai maximal pour terminer les requêtes en cours à l'arrêt. */
const SHUTDOWN_GRACE_MS = 20_000;

async function main(): Promise<void> {
  const config = loadConfig(ApiConfigSchema);
  const logger = createLogger(config.LOG_LEVEL, config.NODE_ENV === 'development');
  const app = await createApp(config, logger);

  // À l'arrêt : /health/ready passe à 503 (le proxy retire l'instance), les requêtes
  // en cours se terminent, puis les connexions sont fermées. Au-delà de 20 s, arrêt forcé.
  const stop = (signal: string) => {
    logger.info({ signal }, 'Arrêt demandé');
    app.get(HealthController).markShuttingDown();
    setTimeout(() => {
      logger.error('Arrêt forcé : requêtes encore en cours après le délai de grâce');
      process.exit(1);
    }, SHUTDOWN_GRACE_MS).unref();
    void app.close().then(() => process.exit(0));
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));

  await app.listen({ host: config.HTTP_HOST, port: config.HTTP_PORT });
  logger.info({ port: config.HTTP_PORT }, 'API prête');
}

main().catch((error: unknown) => {
  // eslint-disable-next-line no-console
  console.error(error);
  process.exit(1);
});
