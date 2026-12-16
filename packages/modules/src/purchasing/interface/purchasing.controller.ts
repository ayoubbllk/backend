import { Controller, Delete, Get, HttpCode, Patch, Post, Res } from '@nestjs/common';
import { IdParam, type Page, pageOf, Purchasing } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, IdempotencyKey, IfMatch, RequirePermission, RoutePriority, ZBody, ZParams, ZQuery } from '../../platform';
import { GoodsReceipts } from '../application/goods-receipts';
import { PurchaseOrders } from '../application/purchase-orders';
import { SupplierAccounts } from '../application/supplier-accounts';

const ActionParam = z.strictObject({ id: z.uuid(), action: Purchasing.PoAction });
const InvoiceStatusParam = z.strictObject({ id: z.uuid(), status: z.enum(['dispute', 'cancel']) });
const ReasonBody = z.strictObject({ reason: z.string().trim().min(3).max(500) });

function withEtag(reply: FastifyReply, po: Purchasing.PurchaseOrder): Purchasing.PurchaseOrder {
  void reply.header('etag', `"${po.version}"`);
  return po;
}

/** Achats (lot D) : fournisseurs, commandes, réceptions, factures et paiements fournisseurs. */
@ApiSurface('ERP')
@Controller('erp/v1')
export class PurchasingController {
  constructor(
    private readonly orders: PurchaseOrders,
    private readonly receipts: GoodsReceipts,
    private readonly accounts: SupplierAccounts,
  ) {}

  // ------------------------------------------------------------------ fournisseurs

  @Get('suppliers')
  @RequirePermission('purchasing.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Fournisseurs avec encours et commandes ouvertes', response: pageOf(Purchasing.Supplier) })
  suppliers(@Ctx() ctx: RequestContext, @ZQuery(Purchasing.SupplierListQuery) q: Purchasing.SupplierListQuery): Promise<Page<Purchasing.Supplier>> {
    return this.orders.suppliers(ctx, q);
  }

  @Get('suppliers/:id')
  @RequirePermission('purchasing.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Fiche fournisseur', response: Purchasing.Supplier })
  supplier(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Purchasing.Supplier> {
    return this.orders.supplier(ctx, p.id);
  }

  @Post('suppliers')
  @RequirePermission('suppliers.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer un fournisseur', response: Purchasing.Supplier, status: 201 })
  createSupplier(@Ctx() ctx: RequestContext, @ZBody(Purchasing.CreateSupplierBody) body: Purchasing.CreateSupplierBody): Promise<Purchasing.Supplier> {
    return this.orders.createSupplier(ctx, body);
  }

  @Patch('suppliers/:id')
  @RequirePermission('suppliers.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Modifier, bloquer ou archiver un fournisseur', response: Purchasing.Supplier })
  updateSupplier(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Purchasing.UpdateSupplierBody) body: Purchasing.UpdateSupplierBody): Promise<Purchasing.Supplier> {
    return this.orders.updateSupplier(ctx, p.id, body);
  }

  // ------------------------------------------------------------------ commandes

  @Get('purchase-orders')
  @RequirePermission('purchasing.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Commandes fournisseurs', response: pageOf(Purchasing.PurchaseOrder) })
  poList(@Ctx() ctx: RequestContext, @ZQuery(Purchasing.PoListQuery) q: Purchasing.PoListQuery): Promise<Page<Purchasing.PurchaseOrder>> {
    return this.orders.list(ctx, q);
  }

  @Get('purchase-orders/:id')
  @RequirePermission('purchasing.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Détail d’une commande fournisseur', response: Purchasing.PurchaseOrder })
  async poGet(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @Res({ passthrough: true }) reply: FastifyReply) {
    return withEtag(reply, await this.orders.get(ctx, p.id));
  }

  @Post('purchase-orders')
  @RequirePermission('purchasing.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer une commande fournisseur (brouillon)', response: Purchasing.PurchaseOrder, status: 201 })
  poCreate(@Ctx() ctx: RequestContext, @ZBody(Purchasing.CreatePoBody) body: Purchasing.CreatePoBody): Promise<Purchasing.PurchaseOrder> {
    return this.orders.create(ctx, body);
  }

  @Patch('purchase-orders/:id')
  @RequirePermission('purchasing.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Modifier un brouillon (If-Match obligatoire)', response: Purchasing.PurchaseOrder })
  async poUpdate(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) p: { id: string },
    @IfMatch() version: number,
    @ZBody(Purchasing.UpdatePoBody) body: Purchasing.UpdatePoBody,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return withEtag(reply, await this.orders.update(ctx, p.id, version, body));
  }

  @Post('purchase-orders/:id/:action')
  @HttpCode(200)
  @RequirePermission('purchasing.read')
  @RoutePriority('P2')
  @Doc({
    summary: 'Circuit de la commande : submit, approve et reject (purchasing.approve, autre personne), redraft, send, cancel, close (purchasing.manage)',
    response: Purchasing.PurchaseOrder,
  })
  poAction(
    @Ctx() ctx: RequestContext,
    @ZParams(ActionParam) p: { id: string; action: z.infer<typeof Purchasing.PoAction> },
    @ZBody(Purchasing.PoActionBody) body: Purchasing.PoActionBody,
  ): Promise<Purchasing.PurchaseOrder> {
    return this.orders.act(ctx, p.id, { ...body, action: p.action });
  }

  // ------------------------------------------------------------------ réceptions

  @Get('goods-receipts')
  @RequirePermission('purchasing.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Réceptions fournisseurs', response: pageOf(Purchasing.GoodsReceipt) })
  receiptList(@Ctx() ctx: RequestContext, @ZQuery(Purchasing.ReceiptListQuery) q: Purchasing.ReceiptListQuery): Promise<Page<Purchasing.GoodsReceipt>> {
    return this.receipts.list(ctx, q);
  }

  @Get('goods-receipts/:id')
  @RequirePermission('purchasing.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Détail d’une réception (coûts de revient)', response: Purchasing.GoodsReceipt })
  receiptGet(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Purchasing.GoodsReceipt> {
    return this.receipts.get(ctx, p.id);
  }

  @Post('goods-receipts')
  @RequirePermission('stock.receive')
  @RoutePriority('P2')
  @Doc({ summary: 'Saisir une réception sur une commande approuvée (brouillon)', response: Purchasing.GoodsReceipt, status: 201 })
  receiptCreate(@Ctx() ctx: RequestContext, @ZBody(Purchasing.CreateReceiptBody) body: Purchasing.CreateReceiptBody): Promise<Purchasing.GoodsReceipt> {
    return this.receipts.create(ctx, body);
  }

  @Post('goods-receipts/:id/landed-costs')
  @RequirePermission('stock.receive')
  @RoutePriority('P2')
  @Doc({ summary: 'Ajouter un frais d’approche (douane, fret, transit, assurance)', response: Purchasing.GoodsReceipt, status: 201 })
  addCost(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Purchasing.AddLandedCostBody) body: Purchasing.AddLandedCostBody): Promise<Purchasing.GoodsReceipt> {
    return this.receipts.addLandedCost(ctx, p.id, body);
  }

  @Delete('goods-receipts/:id/landed-costs/:childId')
  @RequirePermission('stock.receive')
  @RoutePriority('P2')
  @Doc({ summary: 'Retirer un frais d’approche', response: Purchasing.GoodsReceipt })
  removeCost(@Ctx() ctx: RequestContext, @ZParams(Purchasing.LandedCostParam) p: { id: string; childId: string }): Promise<Purchasing.GoodsReceipt> {
    return this.receipts.removeLandedCost(ctx, p.id, p.childId);
  }

  @Post('goods-receipts/:id/validate')
  @HttpCode(200)
  @RequirePermission('stock.receive')
  @RoutePriority('P2')
  @Doc({ summary: 'Valider : entrée en stock au coût de revient (CMUP), mise à jour de la commande', response: Purchasing.GoodsReceipt })
  receiptValidate(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Purchasing.GoodsReceipt> {
    return this.receipts.validate(ctx, p.id);
  }

  @Post('goods-receipts/:id/cancel')
  @HttpCode(200)
  @RequirePermission('stock.receive')
  @RoutePriority('P2')
  @Doc({ summary: 'Annuler une réception non validée', response: Purchasing.GoodsReceipt })
  receiptCancel(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Purchasing.PoActionBody) body: Purchasing.PoActionBody): Promise<Purchasing.GoodsReceipt> {
    return this.receipts.cancel(ctx, p.id, body);
  }

  // ------------------------------------------------------------------ factures

  @Get('supplier-invoices')
  @RequirePermission('purchasing.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Factures fournisseurs, avec rapprochement et reste à payer', response: pageOf(Purchasing.SupplierInvoice) })
  invoiceList(@Ctx() ctx: RequestContext, @ZQuery(Purchasing.SupplierInvoiceListQuery) q: Purchasing.SupplierInvoiceListQuery): Promise<Page<Purchasing.SupplierInvoice>> {
    return this.accounts.invoices(ctx, q);
  }

  @Get('supplier-invoices/:id')
  @RequirePermission('purchasing.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Détail d’une facture fournisseur', response: Purchasing.SupplierInvoice })
  invoiceGet(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Purchasing.SupplierInvoice> {
    return this.accounts.invoice(ctx, p.id);
  }

  @Post('supplier-invoices')
  @RequirePermission('purchasing.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Saisir une facture fournisseur rapprochée de réceptions (purchasing.manage ou payments.record)', response: Purchasing.SupplierInvoice, status: 201 })
  invoiceCreate(@Ctx() ctx: RequestContext, @ZBody(Purchasing.CreateSupplierInvoiceBody) body: Purchasing.CreateSupplierInvoiceBody): Promise<Purchasing.SupplierInvoice> {
    return this.accounts.createInvoice(ctx, body);
  }

  @Post('supplier-invoices/:id/validate')
  @HttpCode(200)
  @RequirePermission('purchasing.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Valider (motif obligatoire si écart avec les réceptions)', response: Purchasing.SupplierInvoice })
  invoiceValidate(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Purchasing.ValidateInvoiceBody) body: Purchasing.ValidateInvoiceBody): Promise<Purchasing.SupplierInvoice> {
    return this.accounts.validateInvoice(ctx, p.id, body);
  }

  @Post('supplier-invoices/:id/:status')
  @HttpCode(200)
  @RequirePermission('purchasing.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Contester (dispute) ou annuler (cancel) une facture sans paiement engagé', response: Purchasing.SupplierInvoice })
  invoiceStatus(@Ctx() ctx: RequestContext, @ZParams(InvoiceStatusParam) p: { id: string; status: 'dispute' | 'cancel' }, @ZBody(ReasonBody) body: { reason: string }): Promise<Purchasing.SupplierInvoice> {
    return this.accounts.setInvoiceStatus(ctx, p.id, p.status === 'dispute' ? 'DISPUTED' : 'CANCELLED', body.reason);
  }

  // ------------------------------------------------------------------ paiements

  @Get('supplier-payments')
  @RequirePermission('purchasing.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Paiements fournisseurs', response: pageOf(Purchasing.SupplierPayment) })
  paymentList(@Ctx() ctx: RequestContext, @ZQuery(Purchasing.SupplierPaymentListQuery) q: Purchasing.SupplierPaymentListQuery): Promise<Page<Purchasing.SupplierPayment>> {
    return this.accounts.payments(ctx, q);
  }

  @Post('supplier-payments')
  @RequirePermission('payments.record')
  @RoutePriority('P1')
  @Doc({ summary: 'Préparer un paiement fournisseur (en attente d’approbation)', response: Purchasing.SupplierPayment, status: 201 })
  paymentCreate(
    @Ctx() ctx: RequestContext,
    @IdempotencyKey() key: string,
    @ZBody(Purchasing.CreateSupplierPaymentBody) body: Purchasing.CreateSupplierPaymentBody,
  ): Promise<Purchasing.SupplierPayment> {
    return this.accounts.createPayment(ctx, body, key);
  }

  @Post('supplier-payments/:id/decision')
  @HttpCode(200)
  @RequirePermission('payments.approve')
  @RoutePriority('P1')
  @Doc({ summary: 'Approuver (sortie de trésorerie) ou refuser un paiement fournisseur — autre personne que le préparateur', response: Purchasing.SupplierPayment })
  paymentDecide(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Purchasing.DecidePaymentBody) body: Purchasing.DecidePaymentBody): Promise<Purchasing.SupplierPayment> {
    return this.accounts.decidePayment(ctx, p.id, body);
  }
}
