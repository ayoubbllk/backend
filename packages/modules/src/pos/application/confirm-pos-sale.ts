import { Injectable } from '@nestjs/common';
import type { Pos } from '@erp/contracts';
import { AppError, Decimal, Money, newId, type RequestContext, requireUserId } from '@erp/kernel';
import { z } from 'zod';
import { FinanceApi, type PaymentToRecord } from '../../finance';
import { ApprovalVerifier } from '../../identity';
import { InventoryApi } from '../../inventory';
import { assertAllowed, DocumentNumbering, Settings, type TxContext, UnitOfWork } from '../../platform';
import { computeStampDuty, computeTotals, PricingApi, totalsToStrings, type PricedLine } from '../../pricing';
import { SalesApi, type SaleCustomer } from '../../sales';
import { cashBase, discountPercent, settle, type Tender } from '../domain/settlement';
import { PosTerminals, type OpenSession } from './pos-terminals';

const StampDutySetting = z.object({
  enabled: z.boolean(),
  ratePercent: z.string().regex(/^\d{1,3}(\.\d{1,4})?$/),
  minimum: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/),
  maximum: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/).nullable(),
});
const DiscountCapSetting = z.string().regex(/^\d{1,3}(\.\d{1,2})?$/);
const NonCashAccountsSetting = z.object({
  default: z.uuid().optional(),
  byStore: z.record(z.uuid(), z.uuid()).default({}),
});

const NO_STAMP_DUTY = { enabled: false, ratePercent: '0', minimum: '0', maximum: null };

/**
 * Vente en caisse : un use case, une transaction.
 *
 * Ordre de verrouillage fixe : session du poste → solde du client → soldes de
 * stock (triés) → numéros (commande, paiements, facture) en dernier.
 * Tout ou rien : aucune vente sans sortie de stock ni encaissement. La clé
 * d'idempotence est l'UUIDv7 de la vente généré par la caisse : un renvoi après
 * coupure rejoue la réponse, jamais une seconde vente.
 */
@Injectable()
export class ConfirmPosSale {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly terminals: PosTerminals,
    private readonly pricing: PricingApi,
    private readonly inventory: InventoryApi,
    private readonly finance: FinanceApi,
    private readonly sales: SalesApi,
    private readonly numbering: DocumentNumbering,
    private readonly settings: Settings,
    private readonly approvals: ApprovalVerifier,
  ) {}

  async execute(ctx: RequestContext, body: Pos.ConfirmPosSaleBody, saleId: string): Promise<Pos.PosSaleResult> {
    requireUserId(ctx);
    // Le PIN du responsable est vérifié avant la transaction (hachage hors transaction).
    const approverId = await this.verifyApprovalIfProvided(ctx, body);

    return this.uow.run(ctx, { idempotency: { key: saleId, scope: 'pos.sale', request: body } }, async (tx) => {
      const session = await this.terminals.lockOpenSession(tx, body.terminalId);
      const store = { branchId: session.branchId, storeId: session.storeId };
      assertAllowed(ctx, 'pos.sell', store);

      const customer = body.customerId ? await this.sales.customerForSale(tx, body.customerId) : null;
      const lines = await this.pricing.priceLines(tx, body.lines, { customerId: customer?.id ?? null, branchId: session.branchId, channel: 'POS' });
      await this.checkDiscounts(tx, lines, store, approverId);

      const tenders: Tender[] = body.payments.map((p) => ({
        method: p.method,
        amount: Money.of(p.amount),
        ...(p.tendered !== undefined ? { tendered: Money.of(p.tendered) } : {}),
      }));
      const beforeStamp = computeTotals(lines.map((l) => l.amounts));
      const stampPolicy = await this.settings.get(tx, 'sales.stamp_duty', StampDutySetting, NO_STAMP_DUTY);
      const stampDuty = computeStampDuty(stampPolicy, cashBase(beforeStamp.grandTotal, tenders));
      const totals = computeTotals(lines.map((l) => l.amounts), Money.zero(), stampDuty);
      const settlement = settle(totals.grandTotal, tenders);

      if (settlement.onCredit.isPositive() && !customer) {
        throw new AppError('PAYMENT_MISMATCH', 'Vente à crédit sans client identifié', { due: settlement.onCredit.toString() });
      }
      if (customer) await this.sales.lockBalanceAndCheckCredit(tx, customer.id, settlement.onCredit);

      // Sortie STORE → CUSTOMER, lignes triées par variante dans la fonction SQL
      const unitCosts = await this.inventory.issueToCustomer(tx, {
        fromLocationId: session.storeLocationId,
        sourceType: 'POS_TICKET',
        sourceId: saleId,
        lines: lines.map((l) => ({ key: String(l.lineNo), variantId: l.variantId, quantityBase: l.quantityBase })),
      });

      const accounts = await this.paymentAccounts(tx, session, body.payments);

      // Numéros en dernier : verrous de série tenus le moins longtemps possible.
      const orderNumber = await this.numbering.next(tx, 'ORDER', session.storeCode);
      await this.sales.insertOrder(tx, {
        id: saleId,
        number: orderNumber,
        channel: 'POS',
        status: 'COMPLETED',
        paymentStatus: settlement.paymentStatus,
        fulfillmentStatus: 'FULFILLED',
        branchId: session.branchId,
        storeId: session.storeId,
        customerId: customer?.id ?? null,
        priceListId: lines[0]!.priceListId,
        totals,
        lines: lines.map((l) => ({
          id: newId(),
          lineNo: l.lineNo,
          variantId: l.variantId,
          productUnitId: l.productUnitId,
          sku: l.sku,
          name: l.name,
          quantity: l.quantity,
          quantityBase: l.quantityBase,
          unitPrice: l.unitPrice,
          discount: l.amounts.discount,
          taxRate: l.taxRate,
          lineTotal: l.amounts.lineTotal,
          unitCost: unitCosts.get(String(l.lineNo)) ?? '0',
          fulfillLocationId: session.storeLocationId,
        })),
      });
      const ticketNumber = await this.nextTicketNumber(tx, session);
      await tx.db.insertInto('pos.pos_tickets').values({ order_id: saleId, session_id: session.sessionId, ticket_number: ticketNumber }).execute();

      const payments: PaymentToRecord[] = body.payments.map((p, i) => ({
        method: p.method,
        amount: tenders[i]!.amount,
        cashAccountId: accounts[i]!,
        reference: p.reference ?? null,
        authCode: p.authCode ?? null,
        cardLast4: p.cardLast4 ?? null,
      }));
      const recorded = await this.finance.recordOrderPayments(tx, {
        orderId: saleId,
        customerId: customer?.id ?? null,
        idempotencyBase: `pos:${saleId}`,
        series: session.terminalCode,
        payments,
      });

      if (customer) {
        await this.sales.postLedger(tx, [
          { customerId: customer.id, type: 'INVOICE', debit: totals.grandTotal, sourceType: 'ORDER', sourceId: saleId },
          ...recorded.map((p) => ({ customerId: customer.id, type: 'PAYMENT' as const, credit: Money.of(p.amount), sourceType: 'PAYMENT', sourceId: p.id })),
        ]);
      }

      if (approverId) await this.auditApproval(tx, saleId, approverId);

      const invoice = body.issueInvoice ? await this.sales.issueInvoiceForOrder(tx, { orderId: saleId, customer, series: session.storeCode }) : null;

      tx.outbox.publish('sales.order.completed', { orderId: saleId, channel: 'POS', storeId: session.storeId }, { aggregateId: saleId, branchId: session.branchId });

      return this.result({ saleId, orderNumber, ticketNumber, session, lines, totals, settlement, invoice, customer });
    });
  }

  private async verifyApprovalIfProvided(ctx: RequestContext, body: Pos.ConfirmPosSaleBody): Promise<string | null> {
    if (!body.approval) return null;
    // Le périmètre exact (magasin du poste) est revérifié dans la transaction.
    const terminal = await this.uow.read(ctx, (db) =>
      db
        .selectFrom('pos.pos_terminals as t')
        .innerJoin('core.stores as s', 's.id', 't.store_id')
        .select(['s.id as store_id', 's.branch_id'])
        .where('t.id', '=', body.terminalId)
        .executeTakeFirst(),
    );
    if (!terminal) return null;
    return this.approvals.verify(ctx, body.approval, 'prices.approve_override', { branchId: terminal.branch_id, storeId: terminal.store_id });
  }

  /** Remise : permission « sales.discount » ; au-delà du plafond, PIN d'un responsable. */
  private async checkDiscounts(tx: TxContext, lines: readonly PricedLine[], store: { branchId: string; storeId: string }, approverId: string | null): Promise<void> {
    const discounted = lines.filter((l) => l.manualDiscount.isPositive());
    if (discounted.length === 0) return;
    if (!tx.ctx.grants.allows('sales.discount', store)) {
      throw new AppError('FORBIDDEN', 'Remise non autorisée', { permission: 'sales.discount' });
    }
    const cap = new Decimal(await this.settings.get(tx, 'pos.discount_cap_percent', DiscountCapSetting, '10'));
    const overCap = discounted.filter((l) => discountPercent(l.amounts.gross, l.manualDiscount).gt(cap));
    if (overCap.length > 0 && !approverId) {
      throw new AppError('APPROVAL_REQUIRED', 'Remise au-delà du plafond du caissier', {
        capPercent: cap.toString(),
        lines: overCap.map((l) => l.lineNo),
      });
    }
  }

  /** Espèces → tiroir de la session ; autres moyens → compte d'encaissement non espèces du magasin. */
  private async paymentAccounts(tx: TxContext, session: OpenSession, payments: Pos.ConfirmPosSaleBody['payments']): Promise<string[]> {
    if (payments.every((p) => p.method === 'CASH')) return payments.map(() => session.drawerAccountId);
    const setting = await this.settings.get(tx, 'pos.non_cash_accounts', NonCashAccountsSetting, { byStore: {} });
    const nonCash = setting.byStore[session.storeId] ?? setting.default;
    if (!nonCash) {
      throw new AppError('CONFIG_MISSING', 'Compte d’encaissement carte / QR / chèque non paramétré', { setting: 'pos.non_cash_accounts' });
    }
    return payments.map((p) => (p.method === 'CASH' ? session.drawerAccountId : nonCash));
  }

  /** Numéro de ticket continu par session (la session est verrouillée : aucune concurrence). */
  private async nextTicketNumber(tx: TxContext, session: OpenSession): Promise<string> {
    const row = await tx.db
      .selectFrom('pos.pos_tickets')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('session_id', '=', session.sessionId)
      .executeTakeFirstOrThrow();
    return `${session.terminalCode}-${session.sessionId.slice(-6).toUpperCase()}-${String(Number(row.n) + 1).padStart(5, '0')}`;
  }

  private async auditApproval(tx: TxContext, orderId: string, approverId: string): Promise<void> {
    await tx.db
      .insertInto('audit.audit_logs')
      .values({
        company_id: tx.ctx.companyId,
        user_id: approverId,
        action: 'APPROVE',
        entity_type: 'sales.orders',
        entity_id: orderId,
        new_values: JSON.stringify({ approval: 'DISCOUNT_OVER_CAP', requestedBy: requireUserId(tx.ctx) }),
        reason: 'Remise au-delà du plafond validée par PIN responsable',
        request_id: tx.ctx.requestId,
      })
      .execute();
  }

  private result(params: {
    saleId: string;
    orderNumber: string;
    ticketNumber: string;
    session: OpenSession;
    lines: readonly PricedLine[];
    totals: ReturnType<typeof computeTotals>;
    settlement: ReturnType<typeof settle>;
    invoice: { id: string; number: string } | null;
    customer: SaleCustomer | null;
  }): Pos.PosSaleResult {
    return {
      orderId: params.saleId,
      orderNumber: params.orderNumber,
      ticketNumber: params.ticketNumber,
      sessionId: params.session.sessionId,
      paymentStatus: params.settlement.paymentStatus,
      totals: totalsToStrings(params.totals),
      paid: params.settlement.paid.toString(),
      change: params.settlement.change.toString(),
      invoice: params.invoice,
      lines: params.lines.map((l) => ({
        lineNo: l.lineNo,
        variantId: l.variantId,
        sku: l.sku,
        name: l.name,
        quantity: l.quantity.toString(),
        unitPrice: l.unitPrice.toString(),
        discountAmount: l.amounts.discount.toString(),
        taxRate: l.taxRate,
        lineTotal: l.amounts.lineTotal.toString(),
      })),
      createdAt: new Date().toISOString(),
    };
  }
}
