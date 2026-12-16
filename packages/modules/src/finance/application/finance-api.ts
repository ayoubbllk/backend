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

  /**
   * Encaissement client hors caisse (règlement de factures) : paiement CONFIRMED
   * affecté aux factures ; l'écriture de trésorerie est produite par la base.
   */
  async recordCustomerPayment(
    tx: TxContext,
    params: {
      customerId: string;
      cashAccountId: string;
      method: PaymentMethod;
      reference: string | null;
      idempotencyKey: string;
      series: string;
      allocations: readonly { invoiceId: string; amount: Money }[];
    },
  ): Promise<{ id: string; number: string; amount: Money }> {
    const total = params.allocations.reduce((sum, a) => sum.add(a.amount), Money.zero());
    const id = newId();
    const number = await this.numbering.next(tx, 'PAYMENT', params.series);
    await tx.db
      .insertInto('finance.payments')
      .values({
        id,
        company_id: tx.ctx.companyId!,
        number,
        direction: 'IN',
        party_type: 'CUSTOMER',
        customer_id: params.customerId,
        method: params.method,
        amount: total.toString(),
        status: 'CONFIRMED',
        cash_account_id: params.cashAccountId,
        reference: params.reference,
        idempotency_key: params.idempotencyKey,
      })
      .execute();
    await tx.db
      .insertInto('finance.payment_allocations')
      .values(params.allocations.map((a) => ({ payment_id: id, invoice_id: a.invoiceId, amount: a.amount.toString() })))
      .execute();
    tx.outbox.publish('finance.payment.confirmed', { paymentId: id, orderId: null, amount: total.toString(), method: params.method }, { aggregateId: id });
    return { id, number, amount: total };
  }

  /** Remboursement client : paiement sortant CONFIRMED (solde contrôlé pour un coffre ou un tiroir). */
  async recordRefundPayment(
    tx: TxContext,
    params: { customerId: string; cashAccountId: string; method: PaymentMethod; reference: string | null; amount: Money; idempotencyKey: string },
  ): Promise<{ id: string; number: string }> {
    const account = await this.account(tx, params.cashAccountId);
    if (!account || account.status !== 'ACTIVE') throw new AppError('INVALID_REFERENCE', undefined, { field: 'cashAccountId' });
    if (account.type === 'SAFE' || account.type === 'POS_DRAWER') {
      const balance = await this.balance(tx, account.id);
      if (balance.lt(params.amount)) throw new AppError('CASH_INSUFFICIENT', undefined, { balance: balance.toString(), amount: params.amount.toString() });
    }
    const id = newId();
    const number = await this.numbering.next(tx, 'PAYMENT', 'RMB');
    await tx.db
      .insertInto('finance.payments')
      .values({
        id,
        company_id: tx.ctx.companyId!,
        number,
        direction: 'OUT',
        party_type: 'CUSTOMER',
        customer_id: params.customerId,
        method: params.method,
        amount: params.amount.toString(),
        status: 'CONFIRMED',
        cash_account_id: params.cashAccountId,
        reference: params.reference,
        idempotency_key: params.idempotencyKey,
      })
      .execute();
    return { id, number };
  }

  /** Versement à un salarié (avance, ou salaire affecté à son bulletin) : sortie confirmée, solde contrôlé hors banque. */
  async recordEmployeePayment(
    tx: TxContext,
    params: { employeeId: string; cashAccountId: string; method: PaymentMethod; reference: string | null; amount: Money; idempotencyKey: string; payslipId?: string },
  ): Promise<{ id: string; number: string }> {
    const account = await this.account(tx, params.cashAccountId);
    if (!account || account.status !== 'ACTIVE') throw new AppError('INVALID_REFERENCE', undefined, { field: 'cashAccountId' });
    if (account.type !== 'BANK') {
      const balance = await this.balance(tx, account.id);
      if (balance.lt(params.amount)) throw new AppError('CASH_INSUFFICIENT', undefined, { balance: balance.toString(), amount: params.amount.toString() });
    }
    const id = newId();
    const number = await this.numbering.next(tx, 'PAYMENT', 'SAL');
    await tx.db
      .insertInto('finance.payments')
      .values({
        id,
        company_id: tx.ctx.companyId!,
        number,
        direction: 'OUT',
        party_type: 'EMPLOYEE',
        employee_id: params.employeeId,
        method: params.method,
        amount: params.amount.toString(),
        status: 'CONFIRMED',
        cash_account_id: params.cashAccountId,
        reference: params.reference,
        idempotency_key: params.idempotencyKey,
      })
      .execute();
    if (params.payslipId) {
      await tx.db.insertInto('finance.payment_allocations').values({ payment_id: id, payslip_id: params.payslipId, amount: params.amount.toString() }).execute();
    }
    return { id, number };
  }

  /**
   * Paiement sortant à un fournisseur, en attente d'approbation (PENDING) : aucune
   * écriture de trésorerie tant qu'il n'est pas confirmé. Affectations aux factures
   * fournisseurs (la base interdit la suraffectation).
   */
  async createSupplierPayment(
    tx: TxContext,
    params: {
      supplierId: string;
      cashAccountId: string;
      method: PaymentMethod;
      reference: string | null;
      idempotencyKey: string;
      allocations: readonly { supplierInvoiceId: string; amount: Money }[];
    },
  ): Promise<{ id: string; number: string }> {
    const total = params.allocations.reduce((sum, a) => sum.add(a.amount), Money.zero());
    const id = newId();
    const number = await this.numbering.next(tx, 'PAYMENT', 'FRN');
    await tx.db
      .insertInto('finance.payments')
      .values({
        id,
        company_id: tx.ctx.companyId!,
        number,
        direction: 'OUT',
        party_type: 'SUPPLIER',
        supplier_id: params.supplierId,
        method: params.method,
        amount: total.toString(),
        status: 'PENDING',
        cash_account_id: params.cashAccountId,
        reference: params.reference,
        idempotency_key: params.idempotencyKey,
      })
      .execute();
    await tx.db
      .insertInto('finance.payment_allocations')
      .values(params.allocations.map((a) => ({ payment_id: id, supplier_invoice_id: a.supplierInvoiceId, amount: a.amount.toString() })))
      .execute();
    return { id, number };
  }

  /**
   * Confirmation d'un paiement sortant : contrôle du solde des comptes d'espèces
   * (coffre, tiroir), puis CONFIRMED ; l'écriture de trésorerie est produite par la base.
   */
  async confirmOutgoing(tx: TxContext, paymentId: string): Promise<void> {
    const payment = await tx.db
      .selectFrom('finance.payments as p')
      .innerJoin('finance.cash_accounts as a', 'a.id', 'p.cash_account_id')
      .select(['p.amount', 'p.status', 'p.method', 'a.type', 'a.id as account_id'])
      .where('p.id', '=', paymentId)
      .executeTakeFirstOrThrow();
    if (payment.type === 'SAFE' || payment.type === 'POS_DRAWER') {
      const balance = await this.balance(tx, payment.account_id);
      if (balance.lt(Money.of(payment.amount))) {
        throw new AppError('CASH_INSUFFICIENT', undefined, { balance: balance.toString(), amount: payment.amount });
      }
    }
    await tx.db.updateTable('finance.payments').set({ status: 'CONFIRMED' }).where('id', '=', paymentId).execute();
    tx.outbox.publish('finance.payment.confirmed', { paymentId, orderId: null, amount: Money.of(payment.amount).toString(), method: payment.method }, { aggregateId: paymentId });
  }

  async cancelPayment(tx: TxContext, paymentId: string): Promise<void> {
    await tx.db.updateTable('finance.payments').set({ status: 'CANCELLED' }).where('id', '=', paymentId).where('status', 'in', ['INITIATED', 'PENDING']).execute();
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
