import type { RequestContext } from '@erp/kernel';

export interface TraceInfo {
  readonly requestId: string;
  readonly traceId: string;
  /** En-tête W3C propagé jusqu'aux événements outbox et aux jobs. */
  readonly traceparent: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    trace: TraceInfo;
    ctx?: RequestContext;
  }
}
