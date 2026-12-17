import { describe, expect, it } from 'vitest';
import { maskEmail, renderMail } from './infrastructure/verification-mailer';

describe('e-mails de vérification', () => {
  it('le code et sa durée sont dans le message, en français par défaut', () => {
    const mail = renderMail({ to: 'a@b.dz', locale: 'fr', kind: 'CODE', purpose: 'EMAIL_VERIFICATION', code: '482193', expiresInMinutes: 10 });
    expect(mail.subject).toContain('code de vérification');
    expect(mail.text).toContain('482193');
    expect(mail.text).toContain('10 minutes');
  });

  it('en arabe pour un compte arabe', () => {
    const mail = renderMail({ to: 'a@b.dz', locale: 'ar', kind: 'CODE', purpose: 'PASSWORD_RESET', code: '111222' });
    expect(mail.subject).toContain('كلمة المرور');
    expect(mail.text).toContain('111222');
  });

  it('une inscription répétée n’envoie pas de code', () => {
    const mail = renderMail({ to: 'a@b.dz', locale: 'fr', kind: 'ACCOUNT_EXISTS', purpose: 'EMAIL_VERIFICATION' });
    expect(mail.text).not.toMatch(/\d{6}/);
  });

  it('les logs masquent l’adresse', () => {
    expect(maskEmail('rachid@gmail.com')).toBe('ra***@gmail.com');
  });
});
