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

  it('au moins un métier, cinq au plus, sans doublon', () => {
    expect(Artisan.ApplicationBody.safeParse({ ...valid, specialtyCodes: [] }).success).toBe(false);
    expect(Artisan.ApplicationBody.safeParse({ ...valid, specialtyCodes: ['A1', 'B1', 'C1', 'D1', 'E1', 'F1'] }).success).toBe(false);
    expect(Artisan.ApplicationBody.safeParse({ ...valid, specialtyCodes: ['PLUMBER', 'PLUMBER'] }).success).toBe(false);
  });

  it('zones : wilaya 1 à 58, au moins une, sans doublon', () => {
    expect(Artisan.ApplicationBody.safeParse({ ...valid, areas: [] }).success).toBe(false);
    expect(Artisan.ApplicationBody.safeParse({ ...valid, areas: [{ wilayaCode: 59 }] }).success).toBe(false);
    expect(Artisan.ApplicationBody.safeParse({ ...valid, areas: [{ wilayaCode: 16 }, { wilayaCode: 16 }] }).success).toBe(false);
  });

  it('refuse un champ inconnu (statut, rôle…)', () => {
    expect(Artisan.ApplicationBody.safeParse({ ...valid, status: 'VERIFIED' }).success).toBe(false);
  });

  it('un refus est toujours motivé', () => {
    expect(Artisan.RejectBody.safeParse({ reason: '' }).success).toBe(false);
    expect(Artisan.RejectBody.safeParse({ reason: 'Ajoutez votre carte d’artisan' }).success).toBe(true);
  });

  it('la file ERP montre par défaut les demandes en attente', () => {
    expect(Artisan.ErpApplicationListQuery.parse({})).toMatchObject({ status: 'PENDING', limit: 50 });
  });
});
