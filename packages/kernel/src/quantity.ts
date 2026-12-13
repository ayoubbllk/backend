import { Decimal, type DecimalInput, toDecimal } from './decimal';

export const QUANTITY_SCALE = 3;

/** Quantité (numeric(14,3)) immuable. */
export class Quantity {
  private constructor(readonly value: Decimal) {}

  static of(value: DecimalInput): Quantity {
    return new Quantity(toDecimal(value));
  }

  static zero(): Quantity {
    return new Quantity(new Decimal(0));
  }

  add(other: Quantity): Quantity {
    return new Quantity(this.value.plus(other.value));
  }

  sub(other: Quantity): Quantity {
    return new Quantity(this.value.minus(other.value));
  }

  mul(factor: DecimalInput): Quantity {
    return new Quantity(this.value.times(toDecimal(factor)));
  }

  round(): Quantity {
    return new Quantity(this.value.toDecimalPlaces(QUANTITY_SCALE, Decimal.ROUND_HALF_UP));
  }

  isPositive(): boolean {
    return this.value.greaterThan(0);
  }

  isZero(): boolean {
    return this.value.isZero();
  }

  gt(other: Quantity): boolean {
    return this.value.greaterThan(other.value);
  }

  gte(other: Quantity): boolean {
    return this.value.greaterThanOrEqualTo(other.value);
  }

  lt(other: Quantity): boolean {
    return this.value.lessThan(other.value);
  }

  eq(other: Quantity): boolean {
    return this.value.equals(other.value);
  }

  /** Nombre de décimales significatives (contrôle des unités entières). */
  decimalPlaces(): number {
    return this.value.decimalPlaces();
  }

  toString(): string {
    return this.value.toFixed(QUANTITY_SCALE, Decimal.ROUND_HALF_UP);
  }

  toJSON(): string {
    return this.toString();
  }
}
