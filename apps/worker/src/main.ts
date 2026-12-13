import 'reflect-metadata';
import { createServer } from 'node:http';
import { type LoggerService } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Database, loadConfig, WorkerConfigSchema } from '@erp/modules/platform';
import pino from 'pino';
import { WorkerModule } from './worker.module';

function nestLogger(logger: pino.Logger): LoggerService {
  const write = (level: 'info' | 'warn' | 'error' | 'debug', message: unknown, context?: string) =>
    message !== null && typeof message === 'object' ? logger[level]({ context, ...message }) : logger[level]({ context }, String(message));
  return {
    log: (m: unknown, c?: string) => write('info', m, c),
    warn: (m: unknown, c?: string) => write('warn', m, c),
    error: (m: unknown, _t?: string, c?: string) => write('error', m, c),
    debug: (m: unknown, c?: string) => write('debug', m, c),
    verbose: (m: unknown, c?: string) => write('debug', m, c),
  };
}

/** Processus worker : NestJS sans HTTP métier, consommateurs BullMQ, jobs planifiés, relais outbox. */
async function main(): Promise<void> {
  const config = loadConfig(WorkerConfigSchema);
  const logger = pino({ level: config.LOG_LEVEL, base: { service: 'worker' }, timestamp: pino.stdTimeFunctions.isoTime });
  const app = await NestFactory.createApplicationContext(WorkerModule.forRoot(config), { logger: nestLogger(logger) });
  app.enableShutdownHooks();

  // Sondes de supervision (réseau d'administration uniquement).
  const database = app.get(Database);
  const health = createServer((request, response) => {
    if (request.url === '/health/live') {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}');
      return;
    }
    if (request.url === '/health/ready') {
      database.ping().then(
        () => response.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ready"}'),
        () => response.writeHead(503, { 'content-type': 'application/json' }).end('{"status":"unavailable"}'),
      );
      return;
    }
    response.writeHead(404).end();
  });
  health.listen(config.HEALTH_PORT);

  const stop = () => {
    health.close();
    setTimeout(() => process.exit(1), 35_000).unref();
    void app.close().then(() => process.exit(0));
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  logger.info({ healthPort: config.HEALTH_PORT }, 'Worker prêt');
}

main().catch((error: unknown) => {
  // eslint-disable-next-line no-console
  console.error(error);
  process.exit(1);
});
