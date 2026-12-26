import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import fastifyCookie from '@fastify/cookie';
import fastifyHelmet from '@fastify/helmet';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { newId } from '@erp/kernel';
import type { ApiConfig } from '@erp/modules/platform';
import type { Logger } from 'pino';
import { AppModule } from './app.module';
import { PinoNestLogger } from './logging';

const TRACEPARENT = /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/;
const BODY_LIMIT_BYTES = 1024 * 1024;
const FILE_BODY_LIMIT_BYTES = 8 * 1024 * 1024;
// Vidéo d'une demande d'intervention (application mobile).
const VIDEO_BODY_LIMIT_BYTES = 50 * 1024 * 1024;

/**
 * Construit l'application HTTP (sans écouter) : utilisée par main.ts et par les
 * tests d'API (fastify.inject), pour que les tests exercent exactement la
 * configuration de production.
 */
export async function createApp(config: ApiConfig, logger: Logger): Promise<NestFastifyApplication> {
  const adapter = new FastifyAdapter({
    loggerInstance: logger,
    trustProxy: config.TRUST_PROXY,
    bodyLimit: BODY_LIMIT_BYTES,
    genReqId: () => newId(),
    requestIdHeader: false,
    return503OnClosing: true,
  });

  const app = await NestFactory.create<NestFastifyApplication>(AppModule.forRoot(config), adapter, {
    logger: new PinoNestLogger(logger),
    bufferLogs: false,
  });

  const fastify = app.getHttpAdapter().getInstance();
  await fastify.register(fastifyCookie);
  await fastify.register(fastifyHelmet, { contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'same-site' } });
  // Fichiers envoyés tels quels (justificatifs artisan) : limite propre, plus haute que le JSON.
  fastify.addContentTypeParser(['image/jpeg', 'image/png', 'application/pdf'], { parseAs: 'buffer', bodyLimit: FILE_BODY_LIMIT_BYTES }, (_req, body, done) => done(null, body));
  fastify.addContentTypeParser('video/mp4', { parseAs: 'buffer', bodyLimit: VIDEO_BODY_LIMIT_BYTES }, (_req, body, done) => done(null, body));
  // Un fichier (jusqu'à 50 Mo) est lu en mémoire avant la vérification de la
  // session : sans session (ni jeton ni cookie), refus immédiat, sans lire le
  // corps. La session elle-même est ensuite vérifiée par les gardes, comme avant.
  fastify.addHook('onRequest', async (request, reply) => {
    const type = String(request.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (!['image/jpeg', 'image/png', 'application/pdf', 'video/mp4'].includes(type)) return;
    const bearer = /^Bearer\s+\S+/i.test(String(request.headers.authorization ?? ''));
    if (bearer || request.headers.cookie) return;
    await reply
      .code(401)
      .type('application/problem+json')
      .header('connection', 'close')
      .send({ type: 'about:blank', title: 'Session requise', status: 401, code: 'UNAUTHENTICATED' });
  });

  // Trace W3C : prolongée depuis l'en-tête entrant ou créée ; portée par chaque log,
  // chaque écriture d'audit (app.request_id) et chaque événement outbox (traceparent).
  fastify.decorateRequest('trace', null as never);
  fastify.addHook('onRequest', async (request, reply) => {
    const incoming = request.headers.traceparent;
    const match = typeof incoming === 'string' ? TRACEPARENT.exec(incoming) : null;
    const traceId = match?.[1] ?? randomBytes(16).toString('hex');
    const traceparent = `00-${traceId}-${randomBytes(8).toString('hex')}-01`;
    request.trace = { requestId: String(request.id), traceId, traceparent };
    request.log = request.log.child({ traceId });
    void reply.header('x-request-id', request.id).header('traceparent', traceparent);
  });

  const origins = [...config.CORS_ORIGINS_ERP, ...config.CORS_ORIGINS_SHOP];
  app.enableCors({
    origin: origins.length > 0 ? origins : false,
    credentials: true,
    exposedHeaders: ['etag', 'x-request-id', 'traceparent', 'retry-after'],
  });
  app.enableShutdownHooks();
  await app.init();
  return app;
}
