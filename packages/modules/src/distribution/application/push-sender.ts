import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Injectable, Logger } from '@nestjs/common';

interface ServiceAccount {
  readonly project_id: string;
  readonly client_email: string;
  readonly private_key: string;
}

export interface PushMessage {
  readonly token: string;
  readonly title: string;
  readonly body: string;
  /** Données lues par l'application au toucher (id, type, lien). */
  readonly data: Readonly<Record<string, string>>;
}

/** Résultat d'un envoi : `invalid` = jeton périmé, à retirer de l'appareil. */
export type PushResult = 'sent' | 'invalid' | 'failed';

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

const tagOf = (data: Readonly<Record<string, string>>): string | undefined =>
  data.type === 'artisan.chat.message' && data.link ? data.link : data.id;

const b64url =(v: string | Buffer) => Buffer.from(v).toString('base64url');

/**
 * Envoi des notifications push par Firebase Cloud Messaging (API HTTP v1), sans
 * dépendance : jeton OAuth signé avec la clé du compte de service
 * (`FCM_SERVICE_ACCOUNT_FILE`, fichier hors git). Sans clé, rien n'est envoyé.
 */
@Injectable()
export class PushSender {
  private readonly logger = new Logger(PushSender.name);
  private account: ServiceAccount | null | undefined;
  private access: { token: string; until: number } | null = null;

  get enabled(): boolean {
    return this.serviceAccount() !== null;
  }

  async send(message: PushMessage): Promise<PushResult> {
    const account = this.serviceAccount();
    if (!account) return 'failed';
    const res = await fetch(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await this.accessToken(account)}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        message: {
          token: message.token,
          notification: { title: message.title, body: message.body },
          data: message.data,
          android: {
            priority: 'HIGH',
            // Messages : une seule notification par discussion, remplacée à
            // chaque message (comme Messenger) ; le reste, une par notification.
            notification: { channel_id: 'bp_alerts', icon: 'ic_stat_bigpod', color: '#FF660E', tag: tagOf(message.data), sound: 'default' },
          },
          apns: { payload: { aps: { sound: 'default', ...(message.data.type === 'artisan.chat.message' && message.data.link ? { 'thread-id': message.data.link } : {}) } } },
        },
      }),
    });
    if (res.ok) return 'sent';
    const text = await res.text();
    if (res.status === 404 || /UNREGISTERED|registration-token-not-registered|INVALID_ARGUMENT.*token/i.test(text)) return 'invalid';
    if (res.status === 401) this.access = null;
    this.logger.warn(`Envoi push refusé (${res.status}) : ${text.slice(0, 300)}`);
    return 'failed';
  }

  private serviceAccount(): ServiceAccount | null {
    if (this.account !== undefined) return this.account;
    const file = process.env.FCM_SERVICE_ACCOUNT_FILE;
    this.account = null;
    if (!file) return null;
    try {
      this.account = JSON.parse(readFileSync(resolve(file), 'utf8')) as ServiceAccount;
      this.logger.log(`Notifications push actives (projet ${this.account.project_id})`);
    } catch (e) {
      this.logger.warn(`Clé Firebase illisible (${file}) : ${(e as Error).message}`);
    }
    return this.account;
  }

  private async accessToken(account: ServiceAccount): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    if (this.access && this.access.until > now + 60) return this.access.token;
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(JSON.stringify({ iss: account.client_email, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 }));
    const signature = createSign('RSA-SHA256').update(`${head}.${claims}`).sign(account.private_key);
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claims}.${b64url(signature)}` }),
    });
    const json = (await res.json()) as { access_token?: string; expires_in?: number; error_description?: string };
    if (!json.access_token) throw new Error(`Jeton Google refusé : ${json.error_description ?? res.status}`);
    this.access = { token: json.access_token, until: now + (json.expires_in ?? 3600) };
    return json.access_token;
  }
}
