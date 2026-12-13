import type { PipeTransform } from '@nestjs/common';
import { AppError } from '@erp/kernel';
import type { z } from 'zod';

export interface FieldIssue {
  readonly path: string;
  readonly message: string;
  readonly code: string;
}

export function zodIssues(error: z.ZodError, location: string): FieldIssue[] {
  return error.issues.map((issue) => ({
    path: [location, ...issue.path.map(String)].join('.'),
    message: issue.message,
    code: issue.code,
  }));
}

/** Validation stricte d'une entrée : corps, requête ou paramètres d'URL. */
export class ZodPipe implements PipeTransform {
  constructor(
    private readonly schema: z.ZodType,
    private readonly location: 'body' | 'query' | 'params',
  ) {}

  transform(value: unknown): unknown {
    const result = this.schema.safeParse(value ?? {});
    if (!result.success) {
      throw new AppError('VALIDATION_FAILED', undefined, { errors: zodIssues(result.error, this.location) });
    }
    return result.data;
  }
}
