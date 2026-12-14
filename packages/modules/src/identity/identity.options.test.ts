import { describe, expect, it } from 'vitest';
import { loginRefreshTransport, refreshTransport } from './identity.options';

describe('transport du jeton de renouvellement', () => {
  it('ERP : toujours le cookie HttpOnly, même avec un appareil déclaré', () => {
    expect(loginRefreshTransport('ERP', undefined)).toBe('cookie');
    expect(loginRefreshTransport('ERP', 'ANDROID')).toBe('cookie');
    expect(refreshTransport('ERP', true)).toBe('cookie');
  });

  it('boutique depuis un navigateur : cookie', () => {
    expect(loginRefreshTransport('WEB', undefined)).toBe('cookie');
    expect(loginRefreshTransport('WEB', 'WEB')).toBe('cookie');
    expect(loginRefreshTransport('WEB', 'POS')).toBe('cookie');
    expect(refreshTransport('WEB', false)).toBe('cookie');
  });

  it('boutique depuis l’application iOS ou Android : jeton dans le corps', () => {
    expect(loginRefreshTransport('WEB', 'ANDROID')).toBe('body');
    expect(loginRefreshTransport('WEB', 'IOS')).toBe('body');
    expect(refreshTransport('WEB', true)).toBe('body');
  });

  it('caisse et mobile : jeton dans le corps (comportement inchangé)', () => {
    expect(loginRefreshTransport('POS', 'POS')).toBe('body');
    expect(loginRefreshTransport('MOBILE', 'ANDROID')).toBe('body');
    expect(refreshTransport('POS', true)).toBe('body');
    expect(refreshTransport('MOBILE', true)).toBe('body');
  });
});
