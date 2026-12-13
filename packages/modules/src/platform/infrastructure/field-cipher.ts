import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';

export interface FieldCipherOptions {
  /** Clés maîtres par version (32 octets) ; la plus haute chiffre, toutes déchiffrent. */
  readonly keys: ReadonlyMap<number, Buffer>;
  readonly currentVersion: number;
}

export const FIELD_CIPHER_OPTIONS = Symbol('FIELD_CIPHER_OPTIONS');

const IV_LENGTH = 12;
const TAG_LENGTH = 16;

/**
 * Chiffrement applicatif AES-256-GCM des colonnes *_enc. Format du bytea :
 * [version de clé : 1 octet][IV : 12][tag : 16][texte chiffré]. La version
 * embarquée permet la rotation sans tout déchiffrer d'un coup. Le contexte
 * (table.colonne:id) est lié comme donnée authentifiée : un chiffré copié sur
 * une autre ligne ne se déchiffre pas.
 */
@Injectable()
export class FieldCipher {
  constructor(@Inject(FIELD_CIPHER_OPTIONS) private readonly options: FieldCipherOptions) {
    if (!options.keys.has(options.currentVersion)) {
      throw new Error(`Clé de chiffrement v${options.currentVersion} absente`);
    }
    for (const [version, key] of options.keys) {
      if (key.length !== 32 || version < 1 || version > 255) throw new Error(`Clé de chiffrement v${version} invalide`);
    }
  }

  encrypt(plaintext: string, context: string): Buffer {
    const version = this.options.currentVersion;
    const key = this.options.keys.get(version) as Buffer;
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(context));
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return Buffer.concat([Buffer.from([version]), iv, cipher.getAuthTag(), encrypted]);
  }

  decrypt(payload: Buffer, context: string): string {
    if (payload.length < 1 + IV_LENGTH + TAG_LENGTH) throw new Error('Donnée chiffrée tronquée');
    const version = payload.readUInt8(0);
    const key = this.options.keys.get(version);
    if (!key) throw new Error(`Clé de chiffrement v${version} inconnue`);
    const iv = payload.subarray(1, 1 + IV_LENGTH);
    const tag = payload.subarray(1 + IV_LENGTH, 1 + IV_LENGTH + TAG_LENGTH);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(payload.subarray(1 + IV_LENGTH + TAG_LENGTH)), decipher.final()]).toString('utf8');
  }
}
