import { Decimal, Money, type Quantity } from '@erp/kernel';

/** Promotion automatique (sans coupon), telle que le moteur de prix la lit en base. */
export interface AutomaticPromotion {
  readonly id: string;
  readonly code: string;
  readonly type: 'PERCENT' | 'AMOUNT' | 'BUY_X_GET_Y';
  readonly target: { kind: 'ALL' } | { kind: 'CATEGORIES'; ids: readonly string[] } | { kind: 'VARIANTS'; ids: readonly string[] };
  readonly percent?: string;
  readonly amountPerUnit?: string;
  readonly minQty?: string;
  /** « X achetés, Y offerts » : par groupe de X + Y unités, Y sont offertes. */
  readonly buyQty?: number;
  readonly getQty?: number;
}

export interface PromotableLine {
  readonly variantId: string;
  readonly categoryId: string;
  /** Quantité dans l'unité vendue. */
  readonly quantity: Quantity;
  /** Quantité × prix unitaire, arrondi au centime. */
  readonly gross: Money;
}

export interface AppliedPromotion {
  readonly promotionId: string;
  readonly code: string;
  readonly discount: Money;
}

function targets(p: AutomaticPromotion, line: PromotableLine): boolean {
  if (p.target.kind === 'ALL') return true;
  if (p.target.kind === 'CATEGORIES') return p.target.ids.includes(line.categoryId);
  return p.target.ids.includes(line.variantId);
}

/** Remise d'une promotion sur une ligne, arrondie au centime, jamais supérieure au montant de la ligne. */
export function promotionDiscount(p: AutomaticPromotion, line: PromotableLine): Money {
  if (!targets(p, line)) return Money.zero();
  if (p.minQty && line.quantity.value.lessThan(new Decimal(p.minQty))) return Money.zero();
  let discount = Money.zero();
  if (p.type === 'PERCENT' && p.percent) discount = line.gross.mul(new Decimal(p.percent).dividedBy(100)).round();
  if (p.type === 'AMOUNT' && p.amountPerUnit) discount = Money.of(p.amountPerUnit).mul(line.quantity.value).round();
  if (p.type === 'BUY_X_GET_Y' && p.buyQty && p.getQty && line.quantity.value.greaterThan(0)) {
    const free = line.quantity.value.dividedBy(p.buyQty + p.getQty).floor().times(p.getQty);
    discount = line.gross.mul(free).div(line.quantity.value).round();
  }
  return discount.min(line.gross);
}

/**
 * Meilleure promotion applicable à la ligne : une seule par ligne (pas de cumul),
 * celle qui donne la plus forte remise ; à égalité, le plus petit code (déterministe).
 */
export function bestPromotion(promotions: readonly AutomaticPromotion[], line: PromotableLine): AppliedPromotion | null {
  let best: AppliedPromotion | null = null;
  for (const p of [...promotions].sort((a, b) => a.code.localeCompare(b.code))) {
    const discount = promotionDiscount(p, line);
    if (!discount.isPositive()) continue;
    if (!best || discount.gt(best.discount)) best = { promotionId: p.id, code: p.code, discount };
  }
  return best;
}
