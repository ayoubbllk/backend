import type { LoggerService } from '@nestjs/common';
import pino, { type Logger } from 'pino';

/**
 * Logs JSON structurés. Secrets et données personnelles (téléphones, e-mails,
 * identifiants nationaux) sont masqués AVANT écriture.
 */
export function createLogger(level: string, pretty: boolean): Logger {
  return pino({
    level,
    base: { service: 'api' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["idempotency-key"]',
        'res.headers["set-cookie"]',
        '*.password',
        '*.pin',
        '*.refreshToken',
        '*.accessToken',
        '*.mfaCode',
        '*.phone',
        '*.email',
        '*.nif',
        '*.nin',
        'err.meta.phone',
      ],
      censor: '[masqué]',
    },
    serializers: { err: pino.stdSerializers.err },
    ...(pretty ? { transport: { target: 'pino-pretty', options: { singleLine: true, translateTime: 'SYS:HH:MM:ss.l' } } } : {}),
  });
}

/** Adaptateur Nest → pino : un seul flux de logs, mêmes champs partout. */
export class PinoNestLogger implements LoggerService {
  constructor(private readonly logger: Logger) {}

  log(message: unknown, context?: string): void {
    this.write('info', message, context);
  }

  error(message: unknown, trace?: string, context?: string): void {
    this.write('error', message, context, trace);
  }

  warn(message: unknown, context?: string): void {
    this.write('warn', message, context);
  }

  debug(message: unknown, context?: string): void {
    this.write('debug', message, context);
  }

  verbose(message: unknown, context?: string): void {
    this.write('trace', message, context);
  }

  fatal(message: unknown, context?: string): void {
    this.write('fatal', message, context);
  }

  private write(level: 'info' | 'error' | 'warn' | 'debug' | 'trace' | 'fatal', message: unknown, context?: string, trace?: string): void {
    if (message !== null && typeof message === 'object') {
      this.logger[level]({ context, ...(trace ? { stack: trace } : {}), ...message });
    } else {
      this.logger[level]({ context, ...(trace ? { stack: trace } : {}) }, String(message));
    }
  }
}
