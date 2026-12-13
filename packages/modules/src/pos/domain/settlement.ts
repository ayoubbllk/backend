import { AppError, Decimal, Money } from '@erp/kernel';

export type TenderMethod = 'CASH' | 'CIB_EDAHABIA' | 'QR_CODE' | 'CHEQUE' | 'TRANSFER';

export interface Tender {
  readonly method: TenderMethod;
  /** Montant affecté à la vente. */
  readonly amount: Money;
  /** Espèces remises (rendu de monnaie), espèces uniquement. */
  readonly tendered?: Money;
}

export interface Settlement {
  readonly paid: Money;
  readonly change: Money;
  /** Reste dû, porté au compte du client (vente à crédit). */
  readonly onCredit: Money;
  readonly paymentStatus: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID';
}

/**
 * Règlement d'une vente en caisse. Les montants affectés ne dépassent jamais le
 * total : un excédent d'espèces est du rendu de monnaie, pas un paiement.
 */
export function settle(grandTotal: Money, tenders: readonly Tender[]): Settlement {
  let paid = Money.zero(grandTotal.currency);
  let change = Money.zero(grandTotal.currency);
  for (const [index, t] of tenders.entries()) {
    if (!t.amount.isPositive()) {
      throw new AppError('PAYMENT_MISMATCH', 'Montant de paiement nul', { payment: index + 1 });
    }
    if (t.tendered !== undefined) {
      if (t.method !== 'CASH') throw new AppError('PAYMENT_MISMATCH', 'Rendu de monnaie réservé aux espèces', { payment: index + 1 });
      if (t.tendered.lt(t.amount)) throw new AppError('PAYMENT_MISMATCH', 'Espèces remises inférieures au montant', { payment: index + 1 });
      change = change.add(t.tendered.sub(t.amount));
    }
    paid = paid.add(t.amount);
  }
  if (paid.gt(grandTotal)) {
    throw new AppError('PAYMENT_MISMATCH', 'Paiements supérieurs au total', { grandTotal: grandTotal.toString(), paid: paid.toString() });
  }
  const onCredit = grandTotal.sub(paid);
  const paymentStatus = paid.isZero() ? 'UNPAID' : onCredit.isZero() ? 'PAID' : 'PARTIALLY_PAID';
  return { paid, change, onCredit, paymentStatus };
}

/** Part du total réglée en espèces (assiette du droit de timbre), plafonnée au total avant timbre. */
export function cashBase(totalBeforeStamp: Money, tenders: readonly Tender[]): Money {
  return Money.sum(tenders.filter((t) => t.method === 'CASH').map((t) => t.amount), totalBeforeStamp.currency).min(totalBeforeStamp);
}

/**
 * Remise d'une ligne en pourcentage de son montant brut. Sert au contrôle du
 * plafond de remise du caissier ; au-delà, le PIN d'un responsable est requis.
 */
export function discountPercent(gross: Money, discount: Money): Decimal {
  if (gross.isZero()) return new Decimal(0);
  return discount.amount.dividedBy(gross.amount).times(100);
}
