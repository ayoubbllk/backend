import { Auth } from '@erp/contracts';
import { describe, expect, it } from 'vitest';
import { maskEmail } from './infrastructure/verification-mailer';
import { minPasswordLength } from './application/shop-password-reset';
import { CODE_MAX_ATTEMPTS, checkCode, codeHash, generateCode, type StoredCode } from './application/verification-code';

const NOW = new Date('2026-12-14T10:00:00Z');
const ID = '019b1c2e-0000-7000-8000-000000000042';

function stored(overrides: Partial<StoredCode> = {}): StoredCode {
  return {
    id: ID,
    codeHash: codeHash(ID, '042917'),
    expiresAt: new Date(NOW.getTime() + 10 * 60_000),
    attempts: 0,
    maxAttempts: CODE_MAX_ATTEMPTS,
    ...overrides,
  };
}

describe('code de vérification par e-mail', () => {
  it('toujours 6 chiffres, zéros initiaux compris', () => {
    for (let i = 0; i < 500; i++) expect(generateCode()).toMatch(/^\d{6}$/);
  });

  it("l'empreinte dépend de la ligne : même code, autre ligne, autre empreinte", () => {
    expect(codeHash(ID, '123456')).toMatch(/^[0-9a-f]{64}$/);
    expect(codeHash(ID, '123456')).not.toBe(codeHash('019b1c2e-0000-7000-8000-000000000043', '123456'));
  });

  it('code juste et dans les temps : OK', () => {
    expect(checkCode(stored(), '042917', NOW)).toBe('OK');
  });

  it('code faux : INVALID (consomme un essai)', () => {
    expect(checkCode(stored(), '042918', NOW)).toBe('INVALID');
    expect(checkCode(stored(), '42917', NOW)).toBe('INVALID');
  });

  it('code expiré : EXPIRED, même s’il est juste', () => {
    expect(checkCode(stored({ expiresAt: NOW }), '042917', NOW)).toBe('EXPIRED');
  });

  it('essais épuisés : EXPIRED, même s’il est juste', () => {
    expect(checkCode(stored({ attempts: CODE_MAX_ATTEMPTS }), '042917', NOW)).toBe('EXPIRED');
    expect(checkCode(stored({ attempts: CODE_MAX_ATTEMPTS - 1 }), '042917', NOW)).toBe('OK');
  });
});

describe('contrat d’inscription', () => {
  const valid = { email: 'client@exemple.dz', password: 'motdepasse', displayName: 'Amina B.', phone: '+213550123456' };

  it('e-mail normalisé, langue par défaut fr', () => {
    expect(Auth.RegisterBody.parse({ ...valid, email: 'Client@Exemple.DZ' })).toMatchObject({ email: 'client@exemple.dz', locale: 'fr' });
  });

  it('refuse un téléphone local, un mot de passe court, un champ inconnu', () => {
    expect(Auth.RegisterBody.safeParse({ ...valid, email: 'a@b.dz', phone: '0550123456' }).success).toBe(false);
    expect(Auth.RegisterBody.safeParse({ ...valid, email: 'a@b.dz', password: 'court' }).success).toBe(false);
    expect(Auth.RegisterBody.safeParse({ ...valid, email: 'a@b.dz', role: 'SUPER_ADMIN' }).success).toBe(false);
  });

  it('le code saisi fait exactement 6 chiffres', () => {
    expect(Auth.VerifyEmailBody.safeParse({ email: 'a@b.dz', code: '12345' }).success).toBe(false);
    expect(Auth.VerifyEmailBody.safeParse({ email: 'a@b.dz', code: '123456' }).success).toBe(true);
  });
});

describe('mot de passe oublié', () => {
  it('client : 8 caractères minimum ; personnel : 12', () => {
    expect(minPasswordLength(false)).toBe(8);
    expect(minPasswordLength(true)).toBe(12);
  });

  it('le contrat refuse un code mal formé, un mot de passe court, un champ inconnu', () => {
    const ok = { email: 'Client@Exemple.DZ', code: '042917', newPassword: 'nouveaumdp' };
    expect(Auth.ResetPasswordBody.parse(ok)).toMatchObject({ email: 'client@exemple.dz' });
    expect(Auth.ResetPasswordBody.safeParse({ ...ok, code: '4291' }).success).toBe(false);
    expect(Auth.ResetPasswordBody.safeParse({ ...ok, newPassword: 'court' }).success).toBe(false);
    expect(Auth.ResetPasswordBody.safeParse({ ...ok, userId: 'x' }).success).toBe(false);
    expect(Auth.ForgotPasswordBody.safeParse({ email: 'pas-un-email' }).success).toBe(false);
  });
});

describe('logs', () => {
  it("l'adresse est masquée", () => {
    expect(maskEmail('client@gmail.com')).toBe('cl***@gmail.com');
    expect(maskEmail('a@b.dz')).toBe('a***@b.dz');
  });
});
