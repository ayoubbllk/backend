import DecimalJs from 'decimal.js';

/**
 * Instance de decimal.js dédiée au domaine : précision large pour les calculs
 * intermédiaires, arrondi « demi vers l'extérieur » identique à round() de PostgreSQL
 * sur numeric. Jamais de `number` pour l'argent ni pour les quantités.
 */
export const Decimal = DecimalJs.clone({ precision: 40, rounding: DecimalJs.ROUND_HALF_UP, toExpNeg: -30, toExpPos: 40 });
export type Decimal = InstanceType<typeof Decimal>;
export type DecimalInput = string | number | Decimal;

const DECIMAL_STRING = /^-?\d{1,15}(\.\d{1,6})?$/;

/** Lit une valeur décimale reçue de la base (numeric → string) ou d'un contrat d'API. */
export function toDecimal(value: DecimalInput): Decimal {
  if (typeof value === 'string' && !DECIMAL_STRING.test(value)) {
    throw new TypeError(`Valeur décimale invalide : "${value}"`);
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new TypeError(`Valeur décimale invalide : ${value}`);
  }
  return new Decimal(value);
}
