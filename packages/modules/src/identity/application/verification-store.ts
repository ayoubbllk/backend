import { newId } from '@erp/kernel';
import { sql } from 'kysely';
import type { TxContext } from '../../platform';
import type { VerificationPurpose } from '../infrastructure/verification-mailer';
import { CODE_MAX_ATTEMPTS, CODE_TTL_SECONDS, type CodeCheck, checkCode, codeHash, generateCode } from './verification-code';

/**
 * Accès à core.verification_codes (V025), partagé par l'inscription et le mot de
 * passe oublié. Un seul code actif par compte et par usage.
 */

/** Consomme le code actif éventuel puis en émet un nouveau ; renvoie le code en clair (pour l'e-mail). */
export async function issueCode(
  tx: TxContext,
  userId: string,
  purpose: VerificationPurpose,
  payload: object,
  ip: string | null,
  ttlSeconds: number = CODE_TTL_SECONDS,
): Promise<string> {
  await tx.db
    .updateTable('core.verification_codes')
    .set({ consumed_at: sql<Date>`now()` })
    .where('user_id', '=', userId)
    .where('purpose', '=', purpose)
    .where('consumed_at', 'is', null)
    .execute();
  const id = newId();
  const code = generateCode();
  await tx.db
    .insertInto('core.verification_codes')
    .values({
      id,
      user_id: userId,
      purpose,
      code_hash: codeHash(id, code),
      payload: JSON.stringify(payload),
      expires_at: sql<Date>`now() + make_interval(secs => ${ttlSeconds})`,
      max_attempts: CODE_MAX_ATTEMPTS,
      ip,
    })
    .execute();
  return code;
}

export type ConsumeResult = { readonly check: 'OK'; readonly payload: unknown } | { readonly check: Exclude<CodeCheck, 'OK'> };

/**
 * Vérifie le code saisi contre le code actif (verrouillé FOR UPDATE). Code juste :
 * il est consommé. Code faux : un essai est compté — la transaction doit être
 * validée (COMMIT) avant de rendre l'erreur, sinon l'essai serait perdu.
 */
export async function consumeCode(tx: TxContext, userId: string, purpose: VerificationPurpose, submitted: string): Promise<ConsumeResult> {
  const stored = await tx.db
    .selectFrom('core.verification_codes')
    .select(['id', 'code_hash', 'expires_at', 'attempts', 'max_attempts', 'payload'])
    .where('user_id', '=', userId)
    .where('purpose', '=', purpose)
    .where('consumed_at', 'is', null)
    .forUpdate()
    .executeTakeFirst();
  if (!stored) return { check: 'EXPIRED' };

  const check = checkCode(
    { id: stored.id, codeHash: stored.code_hash, expiresAt: stored.expires_at, attempts: stored.attempts, maxAttempts: stored.max_attempts },
    submitted,
    new Date(),
  );
  if (check === 'INVALID') {
    await tx.db
      .updateTable('core.verification_codes')
      .set((eb) => ({ attempts: eb('attempts', '+', 1) }))
      .where('id', '=', stored.id)
      .execute();
    return { check };
  }
  if (check === 'EXPIRED') return { check };

  await tx.db.updateTable('core.verification_codes').set({ consumed_at: sql<Date>`now()` }).where('id', '=', stored.id).execute();
  return { check: 'OK', payload: stored.payload };
}
