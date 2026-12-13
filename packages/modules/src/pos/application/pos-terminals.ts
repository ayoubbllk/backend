import { Injectable } from '@nestjs/common';
import { AppError } from '@erp/kernel';
import { notFound, type TxContext } from '../../platform';

export interface TerminalContext {
  readonly terminalId: string;
  readonly terminalCode: string;
  readonly drawerAccountId: string;
  readonly deviceId: string | null;
  readonly storeId: string;
  readonly storeCode: string;
  readonly branchId: string;
  readonly storeLocationId: string;
}

export interface OpenSession extends TerminalContext {
  readonly sessionId: string;
  readonly openedAt: Date;
  readonly openedBy: string;
  readonly openingFloat: string;
}

/** Poste de caisse et sa session ouverte, verrouillée en premier (ordre de verrouillage fixe). */
@Injectable()
export class PosTerminals {
  async terminal(tx: TxContext, terminalId: string): Promise<TerminalContext> {
    const t = await tx.db
      .selectFrom('pos.pos_terminals as t')
      .innerJoin('core.stores as s', 's.id', 't.store_id')
      .select([
        't.id', 't.code', 't.status', 't.cash_account_id', 't.device_id',
        's.id as store_id', 's.code as store_code', 's.branch_id', 's.default_location_id', 's.status as store_status',
      ])
      .where('t.id', '=', terminalId)
      .executeTakeFirst();
    if (!t) throw notFound('pos_terminal');
    if (t.status !== 'ACTIVE' || t.store_status !== 'ACTIVE') throw new AppError('INVALID_REFERENCE', 'Poste ou magasin inactif', { terminalId });
    // Un poste lié à un appareil n'accepte que cet appareil (jeton émis pour le poste).
    if (t.device_id && tx.ctx.actor.kind === 'user' && tx.ctx.actor.deviceId !== t.device_id) {
      throw new AppError('FORBIDDEN', 'Poste lié à un autre appareil');
    }
    return {
      terminalId: t.id,
      terminalCode: t.code,
      drawerAccountId: t.cash_account_id,
      deviceId: t.device_id,
      storeId: t.store_id,
      storeCode: t.store_code,
      branchId: t.branch_id,
      storeLocationId: t.default_location_id,
    };
  }

  /** Session OPEN du poste, verrouillée (FOR UPDATE) : les ventes d'un poste sont sérialisées. */
  async lockOpenSession(tx: TxContext, terminalId: string): Promise<OpenSession> {
    const terminal = await this.terminal(tx, terminalId);
    const session = await tx.db
      .selectFrom('pos.pos_sessions')
      .select(['id', 'opened_at', 'opened_by', 'opening_float', 'status'])
      .where('terminal_id', '=', terminalId)
      .where('status', 'in', ['OPEN', 'CLOSING'])
      .forUpdate()
      .executeTakeFirst();
    if (!session || session.status !== 'OPEN') throw new AppError('POS_SESSION_CLOSED', undefined, { terminalId });
    return {
      ...terminal,
      sessionId: session.id,
      openedAt: session.opened_at,
      openedBy: session.opened_by,
      openingFloat: session.opening_float,
    };
  }
}
