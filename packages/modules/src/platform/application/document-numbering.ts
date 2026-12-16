import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { TxContext } from './unit-of-work';

/** Types de documents numérotés et leur préfixe légal. */
export const DOCUMENT_TYPES = {
  ORDER: 'CMD',
  INVOICE: 'FA',
  CREDIT_NOTE: 'AV',
  PAYMENT: 'PAY',
  CUSTOMER: 'CLI',
  STOCK_ADJUSTMENT: 'AJ',
  STOCK_TRANSFER: 'TR',
  STOCK_COUNT: 'INV',
  PURCHASE_ORDER: 'BC',
  GOODS_RECEIPT: 'BR',
  RETURN: 'RET',
  ROUTE: 'TRN',
} as const;

export type DocumentType = keyof typeof DOCUMENT_TYPES;

/**
 * Numérotation légale sans trous (core.next_document_number).
 *
 * Une série par établissement ou par caisse (`series` = code du magasin, de
 * l'agence ou du terminal) : aucune ligne unique ne sérialise toute la société.
 * Le verrou de la série est tenu jusqu'au COMMIT : appeler ce service EN DERNIER
 * dans la transaction, après stock, soldes et trésorerie.
 */
@Injectable()
export class DocumentNumbering {
  async next(tx: TxContext, docType: DocumentType, series: string): Promise<string> {
    const companyId = tx.ctx.companyId;
    if (!companyId) throw new Error('Numérotation sans société active');
    const normalizedSeries = series.toUpperCase();
    const prefix = `${DOCUMENT_TYPES[docType]}-${normalizedSeries}-`;
    const row = await sql<{ n: string }>`
      SELECT core.next_document_number(${companyId}::uuid, ${docType}, ${normalizedSeries}, NULL::smallint, ${prefix}) AS n`
      .execute(tx.db);
    const value = row.rows[0]?.n;
    if (!value) throw new Error(`Numérotation impossible pour ${docType}/${normalizedSeries}`);
    return value;
  }
}
