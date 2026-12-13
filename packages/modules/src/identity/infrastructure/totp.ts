import { createHmac } from 'node:crypto';
import { safeEqual } from '../../platform';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index === -1) throw new Error('Secret TOTP invalide (base32)');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function hotp(secret: Buffer, counter: number): string {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', secret).update(buffer).digest();
  const offset = (digest[digest.length - 1] ?? 0) & 0x0f;
  const code = (digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return code.toString().padStart(6, '0');
}

/** Code TOTP (RFC 6238 : SHA-1, 6 chiffres, pas de 30 s) à l'instant donné. */
export function totpAt(secretBase32: string, at: Date): string {
  return hotp(base32Decode(secretBase32), Math.floor(at.getTime() / 30_000));
}

/** Vérifie un code TOTP avec une tolérance d'un pas (horloge du téléphone décalée). */
export function verifyTotp(secretBase32: string, code: string, at: Date = new Date()): boolean {
  const secret = base32Decode(secretBase32);
  const step = Math.floor(at.getTime() / 30_000);
  let valid = false;
  for (const delta of [-1, 0, 1]) {
    // Pas de sortie anticipée : temps constant quel que soit le pas qui correspond.
    valid = safeEqual(hotp(secret, step + delta), code) || valid;
  }
  return valid;
}
