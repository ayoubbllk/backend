import { z } from 'zod';

/** Identifiant UUID (les identifiants créés par les clients doivent être des UUIDv7). */
export const Uuid = z.uuid();
export const UuidV7 = z.uuid({ version: 'v7' });

/** Montant en chaîne décimale (jamais de flottant) : "1250.00". */
export const MoneyString = z
  .string()
  .regex(/^\d{1,12}(\.\d{1,2})?$/, 'Montant décimal positif, 2 décimales au plus')
  .describe('Montant décimal en chaîne, ex. "1250.00"');

/** Quantité strictement positive en chaîne décimale : "5" ou "2.500". */
export const QuantityString = z
  .string()
  .regex(/^\d{1,11}(\.\d{1,3})?$/, 'Quantité décimale, 3 décimales au plus')
  .refine((v) => Number(v) > 0, 'La quantité doit être strictement positive')
  .describe('Quantité décimale en chaîne, ex. "2.500"');

/** Quantité signée (ajustements de stock). */
export const SignedQuantityString = z
  .string()
  .regex(/^-?\d{1,11}(\.\d{1,3})?$/, 'Quantité décimale signée, 3 décimales au plus')
  .refine((v) => Number(v) !== 0, 'La quantité ne peut pas être nulle');

export const IsoDateTime = z.iso.datetime({ offset: true });
export const IsoDate = z.iso.date();

export const Locale = z.enum(['fr', 'ar', 'en']);

/** Pagination par curseur : `?limit=50&cursor=…` (maximum 200). */
export const CursorQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(200).optional(),
});
export type CursorQuery = z.infer<typeof CursorQuery>;

export function pageOf<T extends z.ZodType>(item: T) {
  return z.object({
    items: z.array(item),
    nextCursor: z.string().nullable(),
  });
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** Corps d'erreur RFC 9457 (application/problem+json). */
export const ProblemDetails = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  code: z.string(),
  detail: z.string().optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
  errors: z.array(z.object({ path: z.string(), message: z.string(), code: z.string() })).optional(),
  traceId: z.string(),
});
export type ProblemDetails = z.infer<typeof ProblemDetails>;

export const IdParam = z.strictObject({ id: Uuid });

export const Totals = z.object({
  subtotal: MoneyString,
  discountTotal: MoneyString,
  taxTotal: MoneyString,
  shippingTotal: MoneyString,
  stampDuty: MoneyString,
  grandTotal: MoneyString,
});
export type Totals = z.infer<typeof Totals>;
