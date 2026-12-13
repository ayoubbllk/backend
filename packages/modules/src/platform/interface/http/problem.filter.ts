import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import { errorDefinition, type ProblemDetails } from '@erp/contracts';
import { AppError, type Locale } from '@erp/kernel';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FieldIssue } from './zod-pipe';

const PROBLEM_BASE = 'https://api.erp.dz/errors/';

/** Statut HTTP brut (Fastify, Nest) → code métier du registre. */
const STATUS_CODES: Record<number, string> = {
  400: 'VALIDATION_FAILED',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  412: 'PRECONDITION_FAILED',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'VALIDATION_FAILED',
  429: 'RATE_LIMITED',
  503: 'SERVICE_UNAVAILABLE',
};

export function preferredLocale(request: FastifyRequest): Locale {
  if (request.ctx) return request.ctx.locale;
  const header = request.headers['accept-language'];
  const first = typeof header === 'string' ? header.split(',')[0]?.trim().slice(0, 2).toLowerCase() : undefined;
  return first === 'ar' ? 'ar' : first === 'en' ? 'en' : 'fr';
}

function fastifyStatus(error: unknown): number | undefined {
  const statusCode = (error as { statusCode?: unknown })?.statusCode;
  return typeof statusCode === 'number' && statusCode >= 400 && statusCode < 600 ? statusCode : undefined;
}

/**
 * Toute erreur sort au format RFC 9457 (application/problem+json) avec un code
 * métier stable et l'identifiant de trace. Une erreur imprévue n'expose jamais
 * son message : elle est journalisée et renvoyée comme INTERNAL_ERROR.
 */
@Catch()
export class ProblemDetailsFilter implements ExceptionFilter {
  private readonly logger = new Logger('HTTP');

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    const reply = http.getResponse<FastifyReply>();

    let code: string;
    let detail: string | undefined;
    let meta: Record<string, unknown> | undefined;
    let errors: FieldIssue[] | undefined;

    if (exception instanceof AppError) {
      code = exception.code;
      detail = exception.detail;
      const { errors: fieldErrors, ...rest } = (exception.meta ?? {}) as { errors?: FieldIssue[] } & Record<string, unknown>;
      errors = fieldErrors;
      meta = Object.keys(rest).length > 0 ? rest : undefined;
    } else if (exception instanceof HttpException) {
      code = STATUS_CODES[exception.getStatus()] ?? 'INTERNAL_ERROR';
    } else if (fastifyStatus(exception) !== undefined && fastifyStatus(exception)! < 500) {
      code = STATUS_CODES[fastifyStatus(exception)!] ?? 'VALIDATION_FAILED';
    } else {
      code = 'INTERNAL_ERROR';
    }

    const definition = errorDefinition(code);
    if (definition.status >= 500 && !(exception instanceof AppError && definition.retryable)) {
      this.logger.error({ msg: 'Erreur non gérée', err: exception, traceId: request.trace?.traceId, route: request.url });
    }

    const locale = preferredLocale(request);
    const body: ProblemDetails = {
      type: `${PROBLEM_BASE}${code}`,
      title: locale === 'ar' ? definition.title.ar : definition.title.fr,
      status: definition.status,
      code,
      ...(detail ? { detail } : {}),
      ...(meta ? { meta } : {}),
      ...(errors ? { errors } : {}),
      traceId: request.trace?.traceId ?? '',
    };

    if (definition.status === 429 || definition.status === 503) {
      const retryAfter = typeof meta?.retryAfterSeconds === 'number' ? meta.retryAfterSeconds : 2;
      void reply.header('retry-after', String(retryAfter));
    }
    void reply.status(definition.status).header('content-type', 'application/problem+json; charset=utf-8').send(body);
  }
}
