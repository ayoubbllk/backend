import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { createTransport, type Transporter } from 'nodemailer';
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

/**
 * Envoi réel par SMTP (Gmail en développement, prestataire d'e-mail en production).
 * En développement, le code reste aussi écrit dans les logs.
 */
@Injectable()
export class SmtpVerificationMailer extends VerificationMailer implements OnModuleDestroy {
  private readonly logger = new Logger('VerificationMailer');
  private readonly transport: Transporter;
  private readonly from: string;

  constructor(@Inject(IDENTITY_OPTIONS) private readonly options: IdentityOptions) {
    super();
    const smtp = options.smtp!;
    this.from = smtp.from;
    this.transport = createTransport({
      host: smtp.host,
      port: smtp.port,
      secure: smtp.port === 465,
      auth: { user: smtp.user, pass: smtp.password },
    });
  }

  async send(mail: VerificationMail): Promise<void> {
    const { subject, text } = renderMail(mail);
    if (this.options.logVerificationCodes && mail.code) {
      this.logger.warn(`[${mail.purpose}] code ${mail.code} pour ${maskEmail(mail.to)} (aussi envoyé par e-mail)`);
    }
    try {
      await this.transport.sendMail({ from: this.from, to: mail.to, subject, text });
      this.logger.log(`[${mail.purpose}] e-mail envoyé à ${maskEmail(mail.to)}`);
    } catch (error) {
      // La réponse à l'utilisateur ne change pas : il peut demander un nouveau code.
      this.logger.error(`[${mail.purpose}] envoi impossible à ${maskEmail(mail.to)} : ${(error as Error).message}`);
    }
  }

  onModuleDestroy(): void {
    this.transport.close();
  }
}

/** Objet et texte du message, dans la langue du compte (français par défaut). */
export function renderMail(mail: VerificationMail): { subject: string; text: string } {
  const ar = mail.locale === 'ar';
  const minutes = mail.expiresInMinutes ?? 10;
  if (mail.kind === 'ACCOUNT_EXISTS') {
    return ar
      ? { subject: 'BigPad : لديك حساب بالفعل', text: 'هذا البريد الإلكتروني مرتبط بحساب BigPad. سجّل الدخول بكلمة المرور أو استعمل «نسيت كلمة المرور».' }
      : {
          subject: 'BigPad : vous avez déjà un compte',
          text: 'Cette adresse a déjà un compte BigPad. Connectez-vous avec votre mot de passe, ou utilisez « Mot de passe oublié ».',
        };
  }
  const subjects = {
    EMAIL_VERIFICATION: ar ? 'BigPad : رمز التحقق' : 'BigPad : votre code de vérification',
    PASSWORD_RESET: ar ? 'BigPad : إعادة تعيين كلمة المرور' : 'BigPad : réinitialisation du mot de passe',
    INVITATION: ar ? 'BigPad : دعوة للانضمام' : 'BigPad : invitation à rejoindre l’équipe',
  } as const;
  const hello = mail.displayName ? (ar ? `مرحبًا ${mail.displayName}،` : `Bonjour ${mail.displayName},`) : ar ? 'مرحبًا،' : 'Bonjour,';
  const body = ar
    ? `${hello}\n\nرمزك: ${mail.code}\nصالح لمدة ${minutes} دقيقة.\n\nإذا لم تطلب هذا الرمز، تجاهل هذه الرسالة.`
    : `${hello}\n\nVotre code : ${mail.code}\nIl est valable ${minutes} minutes.\n\nSi vous n'êtes pas à l'origine de cette demande, ignorez ce message.`;
  return { subject: subjects[mail.purpose], text: body };
}

/** « ra***@gmail.com » : les logs ne gardent pas l'adresse complète. */
export function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  return `${email.slice(0, Math.min(2, at))}***${email.slice(at)}`;
}
