import { Artisan } from '@erp/contracts';
import { describe, expect, it } from 'vitest';

describe('formulaire « Devenir artisan »', () => {
  const valid = {
    businessName: 'Karim Plomberie',
    specialtyCodes: ['PLUMBER', 'HVAC'],
    areas: [{ wilayaCode: 16, commune: 'Bab Ezzouar' }, { wilayaCode: 9 }],
  };

  it('accepte une demande complète', () => {
    expect(Artisan.ApplicationBody.safeParse(valid).success).toBe(true);
  });

  it('au moins un métier, trente au plus, sans doublon', () => {
    expect(Artisan.ApplicationBody.safeParse({ ...valid, specialtyCodes: [] }).success).toBe(false);
    expect(Artisan.ApplicationBody.safeParse({ ...valid, specialtyCodes: ['A1', 'B1', 'C1', 'D1', 'E1', 'F1'] }).success).toBe(true);
    expect(Artisan.ApplicationBody.safeParse({ ...valid, specialtyCodes: Array.from({ length: 31 }, (_, i) => `T${i}`) }).success).toBe(false);
    expect(Artisan.ApplicationBody.safeParse({ ...valid, specialtyCodes: ['PLUMBER', 'PLUMBER'] }).success).toBe(false);
  });

  it('« Autre » : métier écrit, seul ou avec ceux de la liste', () => {
    expect(Artisan.ApplicationBody.safeParse({ ...valid, specialtyCodes: [], otherTrade: 'Vitrier' }).success).toBe(true);
    expect(Artisan.ApplicationBody.safeParse({ ...valid, otherTrade: 'Vitrier' }).success).toBe(true);
    expect(Artisan.ApplicationBody.safeParse({ ...valid, specialtyCodes: [], otherTrade: ' ' }).success).toBe(false);
  });

  it('zones : wilaya 1 à 58, au moins une, sans doublon', () => {
    expect(Artisan.ApplicationBody.safeParse({ ...valid, areas: [] }).success).toBe(false);
    expect(Artisan.ApplicationBody.safeParse({ ...valid, areas: [{ wilayaCode: 59 }] }).success).toBe(false);
    expect(Artisan.ApplicationBody.safeParse({ ...valid, areas: [{ wilayaCode: 16 }, { wilayaCode: 16 }] }).success).toBe(false);
  });

  it('refuse un champ inconnu (statut, rôle…)', () => {
    expect(Artisan.ApplicationBody.safeParse({ ...valid, status: 'VERIFIED' }).success).toBe(false);
  });

  it('un refus ERP est toujours motivé (motif affiché à l’artisan)', () => {
    expect(Artisan.ReasonBody.safeParse({ reason: '' }).success).toBe(false);
    expect(Artisan.ReasonBody.safeParse({ reason: 'Ajoutez votre carte d’artisan' }).success).toBe(true);
  });
});
