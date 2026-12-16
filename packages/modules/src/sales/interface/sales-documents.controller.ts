import { Controller, Delete, Get, HttpCode, Patch, Post, Res } from '@nestjs/common';
import { IdParam, type Page, pageOf, Sales } from '@erp/contracts';
import { AppError, type RequestContext } from '@erp/kernel';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, IdempotencyKey, IfMatch, RequirePermission, RoutePriority, UnitOfWork, ZBody, ZParams, ZQuery } from '../../platform';
import { BackofficeOrders } from '../application/backoffice-orders';
import { Receivables } from '../application/receivables';
import { SalesReturns } from '../application/returns';

const OrderActionParam = z.strictObject({ id: z.uuid(), action: Sales.OrderAction });
const ReturnActionParam = z.strictObject({ id: z.uuid(), action: Sales.ReturnAction });
const OptionalReason = z.strictObject({ reason: z.string().trim().min(3).max(500).optional() });

function withEtag(reply: FastifyReply, order: Sales.OrderFull): Sales.OrderFull {
  void reply.header('etag', `"${order.version}"`);
  return order;
}

/** Ventes et facturation (lot E) : commandes back-office, factures et avoirs, encaissements, relevés, retours, remboursements. */
@ApiSurface('ERP')
@Controller('erp/v1')
export class ErpSalesDocumentsController {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly orders: BackofficeOrders,
    private readonly receivables: Receivables,
    private readonly returns: SalesReturns,
  ) {}

  // ------------------------------------------------------------------ commandes

  @Get('orders/:id')
  @RequirePermission('sales.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Commande complète, tous canaux : lignes, réservations, factures, paiements, retours, historique', response: Sales.OrderFull })
  async order(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @Res({ passthrough: true }) reply: FastifyReply) {
    const order = await this.uow.read(ctx, (db) => this.orders.detail({ db }, p.id));
    if (!ctx.grants.allows('sales.read', { branchId: order.branchId, storeId: order.storeId })) throw new AppError('NOT_FOUND');
    return withEtag(reply, order);
  }

  @Post('orders')
  @RequirePermission('sales.create')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer une commande back-office (brouillon tarifé par le serveur)', response: Sales.OrderFull, status: 201 })
  async create(@Ctx() ctx: RequestContext, @ZBody(Sales.CreateBoOrderBody) body: Sales.CreateBoOrderBody, @Res({ passthrough: true }) reply: FastifyReply) {
    return withEtag(reply, await this.orders.create(ctx, body));
  }

  @Patch('orders/:id')
  @RequirePermission('sales.create')
  @RoutePriority('P2')
  @Doc({ summary: 'Modifier un brouillon (If-Match obligatoire) : prix recalculés', response: Sales.OrderFull })
  async update(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) p: { id: string },
    @IfMatch() version: number,
    @ZBody(Sales.UpdateBoOrderBody) body: Sales.UpdateBoOrderBody,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return withEtag(reply, await this.orders.update(ctx, p.id, version, body));
  }

  @Post('orders/:id/lines/:childId/price-override')
  @HttpCode(201)
  @RequirePermission('sales.create')
  @RoutePriority('P2')
  @Doc({ summary: 'Demander une dérogation de prix sur une ligne d’un brouillon (décision : prices.approve_override)', response: Sales.OrderFull, status: 201 })
  requestOverride(@Ctx() ctx: RequestContext, @ZParams(Sales.OrderLineParam) p: { id: string; childId: string }, @ZBody(Sales.RequestOverrideBody) body: Sales.RequestOverrideBody) {
    return this.orders.requestOverride(ctx, p.id, p.childId, body);
  }

  @Post('orders/:id/:action')
  @HttpCode(200)
  @RequirePermission('sales.read')
  @RoutePriority('P2')
  @Doc({
    summary: 'Circuit : confirm (crédit + réservation, sales.create), prepare, ready, deliver (orders.fulfil ou sales.create), invoice (invoices.issue), cancel (sales.cancel, motif)',
    response: Sales.OrderFull,
  })
  async act(@Ctx() ctx: RequestContext, @ZParams(OrderActionParam) p: { id: string; action: z.infer<typeof Sales.OrderAction> }, @ZBody(Sales.OrderActionBody) body: Sales.OrderActionBody) {
    if (p.action === 'confirm') return this.orders.confirm(ctx, p.id);
    return this.orders.act(ctx, p.id, { ...body, action: p.action });
  }

  // ------------------------------------------------------------------ factures

  @Get('invoices')
  @RequirePermission('sales.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Factures et avoirs (tous canaux), reste à payer', response: pageOf(Sales.InvoiceSummary) })
  invoices(@Ctx() ctx: RequestContext, @ZQuery(Sales.InvoiceListQuery) q: Sales.InvoiceListQuery): Promise<Page<Sales.InvoiceSummary>> {
    return this.receivables.invoices(ctx, q);
  }

  @Get('invoices/:id')
  @RequirePermission('sales.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Facture ou avoir : lignes, empreinte chaînée, paiements, avoirs', response: Sales.InvoiceDetail })
  invoice(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Sales.InvoiceDetail> {
    return this.receivables.invoice(ctx, p.id);
  }

  @Post('invoices/:id/credit-notes')
  @RequirePermission('invoices.issue')
  @RoutePriority('P2')
  @Doc({ summary: 'Émettre un avoir sur une facture (quantités par ligne, motif)', response: Sales.InvoiceDetail, status: 201 })
  creditNote(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Sales.CreditNoteBody) body: Sales.CreditNoteBody): Promise<Sales.InvoiceDetail> {
    return this.receivables.creditNote(ctx, p.id, body);
  }

  // ------------------------------------------------------------------ encaissements, relevé, adresses

  @Get('customer-payments')
  @RequirePermission('sales.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Encaissements clients hors caisse', response: pageOf(Sales.CustomerPayment) })
  payments(@Ctx() ctx: RequestContext, @ZQuery(Sales.CustomerPaymentListQuery) q: Sales.CustomerPaymentListQuery): Promise<Page<Sales.CustomerPayment>> {
    return this.receivables.payments(ctx, q);
  }

  @Post('customer-payments')
  @RequirePermission('payments.record')
  @RoutePriority('P1')
  @Doc({ summary: 'Encaisser un règlement client affecté à ses factures', response: Sales.CustomerPayment, status: 201 })
  recordPayment(@Ctx() ctx: RequestContext, @IdempotencyKey() key: string, @ZBody(Sales.CustomerPaymentBody) body: Sales.CustomerPaymentBody): Promise<Sales.CustomerPayment> {
    return this.receivables.recordPayment(ctx, body, key);
  }

  @Get('customers/:id/statement')
  @RequirePermission('customers.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Relevé de compte : écritures, soldes cumulés, balance âgée', response: Sales.Statement })
  statement(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZQuery(Sales.StatementQuery) q: Sales.StatementQuery): Promise<Sales.Statement> {
    return this.receivables.statement(ctx, p.id, q);
  }

  @Get('customers/:id/addresses')
  @RequirePermission('customers.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Adresses de livraison', response: z.array(Sales.CustomerAddress) })
  addresses(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Sales.CustomerAddress[]> {
    return this.receivables.addresses(ctx, p.id);
  }

  @Post('customers/:id/addresses')
  @RequirePermission('customers.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Ajouter une adresse de livraison', response: z.array(Sales.CustomerAddress), status: 201 })
  addAddress(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Sales.CreateAddressBody) body: Sales.CreateAddressBody): Promise<Sales.CustomerAddress[]> {
    return this.receivables.addAddress(ctx, p.id, body);
  }

  @Delete('customers/:id/addresses/:childId')
  @RequirePermission('customers.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Supprimer une adresse jamais utilisée', response: z.array(Sales.CustomerAddress) })
  removeAddress(@Ctx() ctx: RequestContext, @ZParams(Sales.AddressParam) p: { id: string; childId: string }): Promise<Sales.CustomerAddress[]> {
    return this.receivables.removeAddress(ctx, p.id, p.childId);
  }

  // ------------------------------------------------------------------ retours et remboursements

  @Get('returns')
  @RequirePermission('sales.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Retours clients (tous canaux)', response: pageOf(Sales.SalesReturn) })
  returnList(@Ctx() ctx: RequestContext, @ZQuery(Sales.ReturnListQuery) q: Sales.ReturnListQuery): Promise<Page<Sales.SalesReturn>> {
    return this.returns.list(ctx, q);
  }

  @Get('returns/:id')
  @RequirePermission('sales.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Détail d’un retour', response: Sales.SalesReturn })
  returnGet(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Sales.SalesReturn> {
    return this.returns.get(ctx, p.id);
  }

  @Post('returns')
  @RequirePermission('returns.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Demander un retour sur une commande livrée', response: Sales.SalesReturn, status: 201 })
  returnCreate(@Ctx() ctx: RequestContext, @ZBody(Sales.CreateReturnBody) body: Sales.CreateReturnBody): Promise<Sales.SalesReturn> {
    return this.returns.create(ctx, body);
  }

  @Post('returns/:id/inspection')
  @HttpCode(200)
  @RequirePermission('returns.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Inspection : état et décision par ligne (remise en stock, casse, retour fournisseur)', response: Sales.SalesReturn })
  inspect(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Sales.InspectReturnBody) body: Sales.InspectReturnBody): Promise<Sales.SalesReturn> {
    return this.returns.inspect(ctx, p.id, body);
  }

  @Post('returns/:id/:action')
  @HttpCode(200)
  @RequirePermission('returns.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Circuit du retour : approve, receive (en quarantaine), accept (stock + avoir), reject (motif)', response: Sales.SalesReturn })
  returnAct(@Ctx() ctx: RequestContext, @ZParams(ReturnActionParam) p: { id: string; action: z.infer<typeof Sales.ReturnAction> }, @ZBody(OptionalReason) body: { reason?: string }): Promise<Sales.SalesReturn> {
    return this.returns.act(ctx, p.id, p.action, body.reason);
  }

  @Get('refunds')
  @RequirePermission('sales.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Remboursements clients', response: pageOf(Sales.Refund) })
  refunds(@Ctx() ctx: RequestContext, @ZQuery(Sales.RefundListQuery) q: Sales.RefundListQuery): Promise<Page<Sales.Refund>> {
    return this.returns.refunds(ctx, q);
  }

  @Post('refunds')
  @RequirePermission('refunds.request')
  @RoutePriority('P2')
  @Doc({ summary: 'Demander un remboursement sur un retour accepté', response: Sales.Refund, status: 201 })
  refundRequest(@Ctx() ctx: RequestContext, @ZBody(Sales.RequestRefundBody) body: Sales.RequestRefundBody): Promise<Sales.Refund> {
    return this.returns.requestRefund(ctx, body);
  }

  @Post('refunds/:id/decision')
  @HttpCode(200)
  @RequirePermission('refunds.approve')
  @RoutePriority('P2')
  @Doc({ summary: 'Approuver ou refuser un remboursement (autre personne que le demandeur)', response: Sales.Refund })
  refundDecide(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Sales.DecideRefundBody) body: Sales.DecideRefundBody): Promise<Sales.Refund> {
    return this.returns.decideRefund(ctx, p.id, body);
  }

  @Post('refunds/:id/payment')
  @HttpCode(200)
  @RequirePermission('payments.record')
  @RoutePriority('P1')
  @Doc({ summary: 'Verser un remboursement approuvé (sortie de trésorerie)', response: Sales.Refund })
  refundPay(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @IdempotencyKey() key: string, @ZBody(Sales.PayRefundBody) body: Sales.PayRefundBody): Promise<Sales.Refund> {
    return this.returns.payRefund(ctx, p.id, body, key);
  }
}
