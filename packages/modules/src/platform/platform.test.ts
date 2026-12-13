import { randomBytes } from 'node:crypto';
import { AppError } from '@erp/kernel';
import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor } from './application/cursor';
import { likePattern } from './application/search';
import { FieldCipher } from './infrastructure/field-cipher';
import { canonicalJson, safeEqual } from './infrastructure/hashing';
import { totpAt, verifyTotp } from '../identity/infrastructure/totp';

describe('canonicalJson', () => {
  it('ne dépend pas de l’ordre des clés (empreinte d’idempotence)', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, 1], c: 'x' } })).toBe(canonicalJson({ a: { c: 'x', d: [2, 1] }, b: 1 }));
    expect(canonicalJson({ a: [1, 2] })).not.toBe(canonicalJson({ a: [2, 1] }));
  });
});

describe('curseurs', () => {
  it('aller-retour', () => {
    expect(decodeCursor(encodeCursor(['abc', '0193']), 2)).toEqual(['abc', '0193']);
    expect(decodeCursor(undefined, 2)).toBeNull();
  });

  it('un curseur altéré est une erreur de validation', () => {
    expect(() => decodeCursor('pas-un-curseur', 2)).toThrow(AppError);
    expect(() => decodeCursor(encodeCursor(['a']), 2)).toThrow(AppError);
  });
});

describe('likePattern', () => {
  it('échappe les jokers saisis par l’utilisateur', () => {
    expect(likePattern('50%_a\\')).toBe('%50\\%\\_a\\\\%');
  });
});

describe('FieldCipher', () => {
  const k1 = randomBytes(32);
  const k2 = randomBytes(32);

  it('chiffre et déchiffre avec la donnée authentifiée', () => {
    const cipher = new FieldCipher({ keys: new Map([[1, k1]]), currentVersion: 1 });
    const blob = cipher.encrypt('secret', 'core.users.mfa_secret_enc:u1');
    expect(cipher.decrypt(blob, 'core.users.mfa_secret_enc:u1')).toBe('secret');
    expect(() => cipher.decrypt(blob, 'core.users.mfa_secret_enc:u2')).toThrow();
  });

  it('rotation : la nouvelle clé chiffre, l’ancienne déchiffre encore', () => {
    const old = new FieldCipher({ keys: new Map([[1, k1]]), currentVersion: 1 }).encrypt('x', 'ctx');
    const rotated = new FieldCipher({ keys: new Map([[1, k1], [2, k2]]), currentVersion: 2 });
    expect(rotated.decrypt(old, 'ctx')).toBe('x');
    expect(rotated.encrypt('y', 'ctx').readUInt8(0)).toBe(2);
  });
});

describe('TOTP (RFC 6238)', () => {
  it('vecteur de test RFC 6238 (SHA-1, T = 59 s)', () => {
    // Secret ASCII « 12345678901234567890 » en base32
    expect(totpAt('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', new Date(59_000))).toBe('287082');
  });

  it('tolère un pas d’horloge, pas deux', () => {
    const secret = 'JBSWY3DPEHPK3PXP';
    const now = new Date('2026-12-13T10:00:00Z');
    expect(verifyTotp(secret, totpAt(secret, new Date(now.getTime() - 30_000)), now)).toBe(true);
    expect(verifyTotp(secret, totpAt(secret, new Date(now.getTime() - 90_000)), now)).toBe(false);
  });

  it('comparaison en temps constant', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});
