import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { Algorithm, hash, verify } from '@node-rs/argon2';
import { IDENTITY_OPTIONS, type IdentityOptions } from '../identity.options';

/**
 * Hachage Argon2id (paramétrage minimal OWASP : 19 Mio, 2 itérations, mesuré sur
 * le serveur réel). Le calcul tourne dans le pool de threads de libuv, jamais
 * dans la boucle d'événements, et jamais pendant une transaction.
 */
@Injectable()
export class PasswordHasher implements OnModuleInit {
  private dummyHash = '';

  constructor(@Inject(IDENTITY_OPTIONS) private readonly options: IdentityOptions) {}

  async onModuleInit(): Promise<void> {
    // Hachage de référence : un identifiant inconnu coûte autant qu'un mot de passe faux.
    this.dummyHash = await this.hash('dummy-password-for-constant-time-checks');
  }

  hash(plain: string): Promise<string> {
    return hash(plain, {
      algorithm: Algorithm.Argon2id,
      memoryCost: this.options.argon2.memoryKib,
      timeCost: this.options.argon2.iterations,
      parallelism: this.options.argon2.parallelism,
    });
  }

  /** Vérifie un mot de passe ; un hachage absent ou illisible vaut « faux » après un calcul complet. */
  async verify(storedHash: string | null | undefined, plain: string): Promise<boolean> {
    if (!storedHash || !storedHash.startsWith('$argon2')) {
      await verify(this.dummyHash, plain).catch(() => false);
      return false;
    }
    try {
      return await verify(storedHash, plain);
    } catch {
      await verify(this.dummyHash, plain).catch(() => false);
      return false;
    }
  }
}
