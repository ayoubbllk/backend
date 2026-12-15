import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Locale } from '@erp/kernel';
import { IDENTITY_OPTIONS, type IdentityOptions } from '../identity.options';

export type VerificationPurpose = 'EMAIL_VERIFICATION' | 'PASSWORD_RESET' | 'INVITATION';

export interface VerificationMail {
  readonly to: string;
  readonly locale: Locale;
  /** CODE : un code à saisir ; ACCOUNT_EXISTS : l'adresse a déjà un compte (inscription répétée). */
  readonly kind: 'CODE' | 'ACCOUNT_EXISTS';
  readonly purpose: VerificationPurpose;
  readonly code?: string;
  readonly expiresInMinutes?: number;
  /** Invitation : nom de l'invité, pour la formule d'accueil. */
  readonly displayName?: string;
}

/**
 * Envoi des e-mails d'authentification. Port : l'implémentation SMTP (ou API du
 * prestataire choisi) remplacera celle-ci sans toucher aux use cases.
 */
export abstract class VerificationMailer {
  abstract send(mail: VerificationMail): Promise<void>;
}

/**
 * Implémentation provisoire : écrit le message dans les logs. Le code n'y figure
 * que si `logVerificationCodes` est vrai (développement et tests) ; en production
 * il est masqué et un avertissement signale l'absence de prestataire d'e-mail.
 */
@Injectable()
export class LoggingVerificationMailer extends VerificationMailer {
  private readonly logger = new Logger('VerificationMailer');

  constructor(@Inject(IDENTITY_OPTIONS) private readonly options: IdentityOptions) {
    super();
  }

  async send(mail: VerificationMail): Promise<void> {
    const to = maskEmail(mail.to);
    if (mail.kind === 'ACCOUNT_EXISTS') {
      this.logger.log(`[${mail.purpose}] ${to} : compte déjà existant, invitation à se connecter`);
      return;
    }
    if (this.options.logVerificationCodes) {
      this.logger.warn(`[${mail.purpose}] code ${mail.code} pour ${to} (valable ${mail.expiresInMinutes} min) — envoi simulé`);
    } else {
      this.logger.error(`[${mail.purpose}] aucun prestataire d'e-mail configuré : code non envoyé à ${to}`);
    }
  }
}

/** « ra***@gmail.com » : les logs ne gardent pas l'adresse complète. */
export function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  return `${email.slice(0, Math.min(2, at))}***${email.slice(at)}`;
}
