import { Decimal, type DecimalInput, toDecimal } from './decimal';

export const MONEY_SCALE = 2;

/**
 * Montant monétaire immuable. Les opérations conservent toute la précision ;
 * l'arrondi au centime se fait une seule fois, en fin de calcul, par `round()`.
 */
export class Money {
  private constructor(
    readonly amount: Decimal,
    readonly currency: string,
  ) {}

  static of(value: DecimalInput, currency = 'DZD'): Money {
    return new Money(toDecimal(value), currency);
  }

  static zero(currency = 'DZD'): Money {
    return new Money(new Decimal(0), currency);
  }

  static sum(values: readonly Money[], currency = 'DZD'): Money {
    return values.reduce((acc, m) => acc.add(m), Money.zero(currency));
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.amount.plus(other.amount), this.currency);
  }

  sub(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.amount.minus(other.amount), this.currency);
  }

  mul(factor: DecimalInput): Money {
    return new Money(this.amount.times(toDecimal(factor)), this.currency);
  }

  div(divisor: DecimalInput): Money {
    const d = toDecimal(divisor);
    if (d.isZero()) throw new RangeError('Division par zéro');
    return new Money(this.amount.dividedBy(d), this.currency);
  }

  /** Arrondi au centime (règle unique du produit). */
  round(): Money {
    return new Money(this.amount.toDecimalPlaces(MONEY_SCALE, Decimal.ROUND_HALF_UP), this.currency);
  }

  min(other: Money): Money {
    this.assertSameCurrency(other);
    return this.lte(other) ? this : other;
  }

  isZero(): boolean {
    return this.amount.isZero();
  }

  isNegative(): boolean {
    return this.amount.isNegative() && !this.amount.isZero();
  }

  isPositive(): boolean {
    return this.amount.greaterThan(0);
  }

  eq(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.amount.equals(other.amount);
  }

  gt(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.amount.greaterThan(other.amount);
  }

  gte(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.amount.greaterThanOrEqualTo(other.amount);
  }

  lt(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.amount.lessThan(other.amount);
  }

  lte(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.amount.lessThanOrEqualTo(other.amount);
  }

  /** Chaîne décimale à 2 décimales, telle qu'attendue par PostgreSQL et l'API. */
  toString(): string {
    return this.amount.toFixed(MONEY_SCALE, Decimal.ROUND_HALF_UP);
  }

  toJSON(): string {
    return this.toString();
  }

  private assertSameCurrency(other: Money): void {
    if (other.currency !== this.currency) {
      throw new TypeError(`Devises différentes : ${this.currency} / ${other.currency}`);
    }
  }
}
