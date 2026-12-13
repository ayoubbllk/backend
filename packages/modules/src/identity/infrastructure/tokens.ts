import { randomBytes } from 'node:crypto';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { AppError, type Audience } from '@erp/kernel';
import { errors as joseErrors, importPKCS8, importSPKI, jwtVerify, SignJWT, type CryptoKey } from 'jose';
import { sha256Hex } from '../../platform';
import { IDENTITY_OPTIONS, type IdentityOptions } from '../identity.options';

/** Contenu du jeton d'accès : identité et version des droits, jamais les droits eux-mêmes. */
export interface AccessClaims {
  readonly sub: string;
  readonly sid: string;
  readonly did: string | null;
  readonly aud: Audience;
  readonly cid: string;
  readonly pv: number;
}

const AUDIENCES: ReadonlySet<string> = new Set(['ERP', 'POS', 'MOBILE', 'WEB']);

function readPem(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith('-----BEGIN') ? trimmed : Buffer.from(trimmed, 'base64').toString('utf8');
}

/** Jetons d'accès JWT ES256 courts et jetons de renouvellement opaques. */
@Injectable()
export class TokenService implements OnModuleInit {
  private privateKey!: CryptoKey;
  private publicKey!: CryptoKey;

  constructor(@Inject(IDENTITY_OPTIONS) private readonly options: IdentityOptions) {}

  async onModuleInit(): Promise<void> {
    this.privateKey = await importPKCS8(readPem(this.options.jwt.privateKeyPem), 'ES256');
    this.publicKey = await importSPKI(readPem(this.options.jwt.publicKeyPem), 'ES256');
  }

  get accessTtlSeconds(): number {
    return this.options.jwt.accessTtlSeconds;
  }

  async signAccess(claims: AccessClaims): Promise<string> {
    return new SignJWT({ sid: claims.sid, did: claims.did, cid: claims.cid, pv: claims.pv })
      .setProtectedHeader({ alg: 'ES256', kid: this.options.jwt.keyId, typ: 'at+jwt' })
      .setSubject(claims.sub)
      .setAudience(claims.aud)
      .setIssuer(this.options.jwt.issuer)
      .setIssuedAt()
      .setExpirationTime(`${this.options.jwt.accessTtlSeconds}s`)
      .sign(this.privateKey);
  }

  /** Vérifie signature, émetteur, expiration et audience attendue par la surface. */
  async verifyAccess(token: string, expectedAudience: Audience): Promise<AccessClaims> {
    try {
      const { payload } = await jwtVerify(token, this.publicKey, {
        algorithms: ['ES256'],
        issuer: this.options.jwt.issuer,
        typ: 'at+jwt',
        clockTolerance: 5,
      });
      const aud = Array.isArray(payload.aud) ? payload.aud[0] : payload.aud;
      if (typeof aud !== 'string' || !AUDIENCES.has(aud)) throw new AppError('UNAUTHENTICATED');
      if (aud !== expectedAudience) throw new AppError('AUDIENCE_FORBIDDEN');
      const { sub, sid, did, cid, pv } = payload as Record<string, unknown>;
      if (typeof sub !== 'string' || typeof sid !== 'string' || typeof cid !== 'string' || typeof pv !== 'number') {
        throw new AppError('UNAUTHENTICATED');
      }
      return { sub, sid, did: typeof did === 'string' ? did : null, aud, cid, pv };
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (error instanceof joseErrors.JOSEError) throw new AppError('UNAUTHENTICATED');
      throw error;
    }
  }

  /** Jeton de renouvellement opaque (256 bits) et son empreinte stockée en base. */
  newRefreshToken(): { token: string; hash: string } {
    const token = randomBytes(32).toString('base64url');
    return { token, hash: sha256Hex(token) };
  }

  hashRefreshToken(token: string): string {
    return sha256Hex(token);
  }
}
