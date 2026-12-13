import { Injectable } from '@nestjs/common';
import { AppError, Decimal, Money, newId, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { DocumentNumbering, type TxContext } from '../../platform';

export type PaymentMethod = 'CASH' | 'CHEQUE' | 'TRANSFER' | 'CIB_EDAHABIA' | 'QR_CODE' | 'COD' | 'OTHER';
export type CashSource = 'PAYMENT' | 'TRANSFER' | 'POS_SESSION' | 'ROUTE' | 'EXPENSE' | 'ADJUSTMENT' | 'OPENING';

export interface PaymentToRecord {
  readonly method: PaymentMethod;
  readonly amount: Money;
  readonly cashAccountId: string;
  readonly reference?: string | null;
  readonly authCode?: string | null;
  readonly cardLast4?: string | null;
}

export interface RecordedPayment {
  readonly id: string;
  readonly number: string;
  readonly method: PaymentMethod;
  readonly amount: string;
}

/**
 * API publique de la trésorerie. Registre unique : tout encaissement est un
 * paiement CONFIRMED dont l'écriture de trésorerie est produite par la base
 * (trigger), et dont le solde projeté est tenu dans la même transaction.
 */
@Injectable()
export class FinanceApi {
  constructor(private readonly numbering: DocumentNumbering) {}

  /**
   * Encaissements d'une commande : paiements confirmés et affectés à la commande.
   * Prend des numéros de série : à appeler en fin de transaction.
   */
  async recordOrderPayments(
    tx: TxContext,
    params: {
      orderId: string;
      customerId: string | null;
      /** Base des clés d'idempotence des paiements (unicité en base). */
      idempotencyBase: string;
      series: string;
      payments: readonly PaymentToRecord[];
    },
  ): Promise<RecordedPayment[]> {
    const recorded: RecordedPayment[] = [];
    for (const [index, p] of params.payments.entries()) {
      if (!p.amount.isPositive()) continue;
      const id = newId();
      const number = await this.numbering.next(tx, 'PAYMENT', params.series);
      await tx.db
        .insertInto('finance.payments')
        .values({
          id,
          company_id: tx.ctx.companyId!,
          number,
          direction: 'IN',
          party_type: params.customerId ? 'CUSTOMER' : 'OTHER',
          customer_id: params.customerId,
          method: p.method,
          amount: p.amount.toString(),
          status: 'CONFIRMED',
          cash_account_id: p.cashAccountId,
          reference: p.reference ?? null,
          auth_code: p.authCode ?? null,
          card_last4: p.cardLast4 ?? null,
          idempotency_key: `${params.idempotencyBase}:${index}`,
        })
        .execute();
      await tx.db.insertInto('finance.payment_allocations').values({ payment_id: id, order_id: params.orderId, amount: p.amount.toString() }).execute();
      tx.outbox.publish(
        'finance.payment.confirmed',
        { paymentId: id, orderId: params.orderId, amount: p.amount.toString(), method: p.method },
        { aggregateId: id },
      );
      recorded.push({ id, number, method: p.method, amount: p.amount.toString() });
    }
    return recorded;
  }

  /** Transfert entre comptes (deux écritures liées par transfer_group_id). Contrôle du solde sous verrou. */
  async transfer(tx: TxContext, params: { from: string; to: string; amount: Money; sourceType: CashSource; sourceId: string }): Promise<string> {
    const row = await sql<{ group_id: string }>`
      SELECT finance.transfer_cash(${params.from}::uuid, ${params.to}::uuid, ${params.amount.toString()}::numeric,
                                   ${params.sourceType}, ${params.sourceId}::uuid, ${tx.ctx.actor.kind === 'user' ? tx.ctx.actor.userId : null}::uuid) AS group_id`.execute(tx.db);
    return row.rows[0]!.group_id;
  }

  /** Écart constaté (caisse, tournée) : écriture motivée sur le compte, sans contrepartie de trésorerie. */
  async recordDifference(tx: TxContext, params: { accountId: string; difference: Money; sourceType: CashSource; sourceId: string }): Promise<void> {
    if (params.difference.isZero()) return;
    await tx.db
      .insertInto('finance.cash_ledger_entries')
      .values({
        company_id: tx.ctx.companyId!,
        cash_account_id: params.accountId,
        direction: params.difference.isNegative() ? 'OUT' : 'IN',
        amount: (params.difference.isNegative() ? Money.zero().sub(params.difference) : params.difference).toString(),
        source_type: params.sourceType,
        source_id: params.sourceId,
        created_by: requireUserId(tx.ctx),
      })
      .execute();
  }

  /** Mouvement net d'un compte depuis un instant (comptage attendu d'une session de caisse). */
  async netMovementSince(tx: TxContext, accountId: string, since: Date): Promise<Money> {
    const row = await sql<{ net: string }>`
      SELECT coalesce(sum(CASE direction WHEN 'IN' THEN amount ELSE -amount END), 0) AS net
      FROM finance.cash_ledger_entries
      WHERE cash_account_id = ${accountId}::uuid AND entry_at >= ${since.toISOString()}::timestamptz`.execute(tx.db);
    return Money.of(new Decimal(row.rows[0]?.net ?? '0'));
  }

  async balance(tx: TxContext, accountId: string): Promise<Money> {
    const row = await tx.db
      .selectFrom('finance.cash_account_balances')
      .select('balance')
      .where('cash_account_id', '=', accountId)
      .executeTakeFirst();
    return Money.of(row?.balance ?? '0');
  }

  /** Coffre actif de l'agence : destination des espèces d'une caisse ou d'une tournée. */
  async branchSafe(tx: TxContext, branchId: string): Promise<string> {
    const safes = await tx.db
      .selectFrom('finance.cash_accounts')
      .select('id')
      .where('branch_id', '=', branchId)
      .where('type', '=', 'SAFE')
      .where('status', '=', 'ACTIVE')
      .limit(2)
      .execute();
    if (safes.length !== 1) {
      throw new AppError('CONFIG_MISSING', 'Un et un seul coffre actif attendu pour l’agence', { branchId, setting: 'finance.cash_accounts(SAFE)' });
    }
    return safes[0]!.id;
  }

  async account(tx: TxContext, id: string) {
    return tx.db
      .selectFrom('finance.cash_accounts')
      .select(['id', 'type', 'branch_id', 'status', 'name'])
      .where('id', '=', id)
      .executeTakeFirst();
  }
}
