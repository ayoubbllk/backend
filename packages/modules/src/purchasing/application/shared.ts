import type { RequestContext } from '@erp/kernel';
import { sql } from 'kysely';

/** Nom lisible d'un utilisateur (e-mail ou téléphone). */
export const userLabel = (alias: string) => sql<string>`coalesce(${sql.ref(`${alias}.email`)}, ${sql.ref(`${alias}.phone`)}, '—')`;

/** Désignation d'un article dans la langue de l'utilisateur, à défaut en français, à défaut son code (alias produit : p). */
export function productName(ctx: RequestContext) {
  return sql<string>`coalesce(
    (SELECT t.name FROM catalog.product_translations t WHERE t.product_id = p.id AND t.locale = ${ctx.locale}),
    (SELECT t.name FROM catalog.product_translations t WHERE t.product_id = p.id AND t.locale = 'fr'),
    p.code)`;
}
