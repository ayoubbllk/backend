import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type { TxContext } from './unit-of-work';

/**
 * Paramètres société (core.settings). Lus dans la transaction qui prend la
 * décision : un paramètre qui engage l'argent n'est jamais servi par un cache.
 * Une valeur invalide est une erreur de paramétrage, pas une valeur par défaut.
 */
@Injectable()
export class Settings {
  async get<S extends z.ZodType>(tx: TxContext, key: string, schema: S, fallback: z.infer<S>): Promise<z.infer<S>> {
    const companyId = tx.ctx.companyId;
    if (!companyId) return fallback;
    const row = await tx.db
      .selectFrom('core.settings')
      .select('value')
      .where('company_id', '=', companyId)
      .where('key', '=', key)
      .executeTakeFirst();
    if (!row) return fallback;
    const parsed = schema.safeParse(row.value);
    if (!parsed.success) {
      throw new Error(`Paramètre core.settings « ${key} » invalide : ${parsed.error.issues.map((i) => i.message).join(', ')}`);
    }
    return parsed.data;
  }
}
