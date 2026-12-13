import { Injectable } from '@nestjs/common';
import type { Catalog, Pos } from '@erp/contracts';
import { AppError, isAppError, Money, newId, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { CatalogApi } from '../../catalog';
import { FinanceApi } from '../../finance';
import { assertAllowed, notFound, type TxContext, UnitOfWork } from '../../platform';
import { PricingApi } from '../../pricing';
import { PosTerminals } from './pos-terminals';

interface SessionRow {
  id: string;
  terminal_id: string;
  status: string;
  opened_at: Date;
  opened_by: string;
  opening_float: string;
  closed_by: string | null;
  expected_cash: string | null;
  counted_cash: string | null;
}

/**
 * Cycle de vie d'une session de caisse. Le fonds de caisse vient du coffre de
 * l'agence (transfert tracé) ; la clôture est un comptage à l'aveugle ; la
 * validation, par une autre personne, constate l'écart et reverse les espèces
 * comptées au coffre : le tiroir revient à zéro dans le registre.
 */
@Injectable()
export class PosSessions {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly terminals: PosTerminals,
    private readonly finance: FinanceApi,
    private readonly catalog: CatalogApi,
    private readonly pricing: PricingApi,
  ) {}

  async open(ctx: RequestContext, body: Pos.OpenPosSessionBody): Promise<Pos.PosSessionResponse> {
    const userId = requireUserId(ctx);
    try {
      return await this.uow.run(ctx, {}, async (tx) => {
        const terminal = await this.terminals.terminal(tx, body.terminalId);
        assertAllowed(ctx, 'pos.open_session', { branchId: terminal.branchId, storeId: terminal.storeId });
        const id = newId();
        const row = await tx.db
          .insertInto('pos.pos_sessions')
          .values({ id, terminal_id: terminal.terminalId, opened_by: userId, opening_float: body.openingFloat })
          .returning(['opened_at'])
          .executeTakeFirstOrThrow();
        const float = Money.of(body.openingFloat);
        if (float.isPositive()) {
          const safe = await this.finance.branchSafe(tx, terminal.branchId);
          await this.finance.transfer(tx, { from: safe, to: terminal.drawerAccountId, amount: float, sourceType: 'POS_SESSION', sourceId: id });
        }
        tx.outbox.publish('pos.session.opened', { sessionId: id, terminalId: terminal.terminalId }, { aggregateId: id, branchId: terminal.branchId });
        return {
          id,
          terminalId: terminal.terminalId,
          status: 'OPEN' as const,
          openedAt: row.opened_at.toISOString(),
          openedBy: userId,
          openingFloat: float.toString(),
        };
      });
    } catch (error) {
      if (isAppError(error) && error.code === 'CONFLICT' && error.meta?.constraint === 'uq_pos_open_session') {
        throw new AppError('POS_SESSION_ALREADY_OPEN', undefined, { terminalId: body.terminalId });
      }
      throw error;
    }
  }

  current(ctx: RequestContext, terminalId: string): Promise<Pos.PosSessionResponse> {
    return this.uow.read(ctx, async (db) => {
      const row = await db
        .selectFrom('pos.pos_sessions as s')
        .innerJoin('pos.pos_terminals as t', 't.id', 's.terminal_id')
        .innerJoin('core.stores as st', 'st.id', 't.store_id')
        .select(['s.id', 's.terminal_id', 's.status', 's.opened_at', 's.opened_by', 's.opening_float', 'st.id as store_id', 'st.branch_id'])
        .where('s.terminal_id', '=', terminalId)
        .where('s.status', 'in', ['OPEN', 'CLOSING'])
        .executeTakeFirst();
      if (!row) throw notFound('pos_session');
      assertAllowed(ctx, 'pos.sell', { branchId: row.branch_id, storeId: row.store_id });
      return {
        id: row.id,
        terminalId: row.terminal_id,
        status: row.status as Pos.PosSessionResponse['status'],
        openedAt: row.opened_at.toISOString(),
        openedBy: row.opened_by,
        openingFloat: Money.of(row.opening_float).toString(),
      };
    });
  }

  /** Clôture à l'aveugle : le caissier saisit son comptage sans jamais voir le montant attendu. */
  close(ctx: RequestContext, sessionId: string, body: Pos.ClosePosSessionBody): Promise<Pos.ClosePosSessionResponse> {
    const userId = requireUserId(ctx);
    return this.uow.run(ctx, {}, async (tx) => {
      const session = await this.lockSession(tx, sessionId);
      const terminal = await this.terminals.terminal(tx, session.terminal_id);
      assertAllowed(ctx, 'pos.close_session', { branchId: terminal.branchId, storeId: terminal.storeId });
      if (session.status !== 'OPEN') throw new AppError('POS_SESSION_CLOSED', undefined, { sessionId });

      const counted = Money.sum(body.denominations.map((d) => Money.of(d.denomination).mul(d.count))).round();
      const expected = await this.finance.netMovementSince(tx, terminal.drawerAccountId, session.opened_at);
      // Attendu = mouvement net du tiroir depuis l'ouverture : fonds de caisse (transféré du coffre), ventes et remboursements en espèces.

      await tx.db.updateTable('pos.pos_sessions').set({ status: 'CLOSING' }).where('id', '=', sessionId).execute();
      if (body.denominations.length > 0) {
        await tx.db
          .insertInto('pos.cash_count_details')
          .values(body.denominations.map((d) => ({ session_id: sessionId, denomination: d.denomination, count: d.count })))
          .execute();
      }
      const closed = await tx.db
        .updateTable('pos.pos_sessions')
        .set({
          status: 'CLOSED',
          closed_by: userId,
          closed_at: sql<Date>`now()`,
          expected_cash: expected.toString(),
          counted_cash: counted.toString(),
        })
        .where('id', '=', sessionId)
        .returning(['closed_at', 'difference'])
        .executeTakeFirstOrThrow();
      tx.outbox.publish(
        'pos.session.closed',
        { sessionId, terminalId: terminal.terminalId, difference: Money.of(closed.difference ?? '0').toString() },
        { aggregateId: sessionId, branchId: terminal.branchId },
      );
      return { id: sessionId, status: 'CLOSED' as const, countedCash: counted.toString(), closedAt: closed.closed_at!.toISOString() };
    });
  }

  /**
   * Validation de la clôture par un responsable (autre personne que le caissier) :
   * écart constaté dans le registre, espèces comptées reversées au coffre.
   */
  approve(ctx: RequestContext, sessionId: string, body: Pos.ApprovePosSessionBody): Promise<Pos.ApprovePosSessionResponse> {
    const approverId = requireUserId(ctx);
    return this.uow.run(ctx, { reason: body.reason ?? 'Validation de clôture de caisse' }, async (tx) => {
      const session = await this.lockSession(tx, sessionId);
      const terminal = await this.terminals.terminal(tx, session.terminal_id);
      assertAllowed(ctx, 'pos.approve_difference', { branchId: terminal.branchId, storeId: terminal.storeId });
      if (session.status !== 'CLOSED') throw new AppError('INVALID_TRANSITION', undefined, { status: session.status });
      if (session.closed_by === approverId) throw new AppError('SEGREGATION_OF_DUTIES');

      const expected = Money.of(session.expected_cash ?? '0');
      const counted = Money.of(session.counted_cash ?? '0');
      const difference = counted.sub(expected);
      if (!difference.isZero() && !body.reason) {
        throw new AppError('VALIDATION_FAILED', undefined, {
          errors: [{ path: 'body.reason', message: 'Motif obligatoire pour valider un écart de caisse', code: 'required' }],
        });
      }

      await this.finance.recordDifference(tx, { accountId: terminal.drawerAccountId, difference, sourceType: 'POS_SESSION', sourceId: sessionId });
      let transferGroupId: string | null = null;
      if (counted.isPositive()) {
        const safe = body.safeAccountId ?? (await this.finance.branchSafe(tx, terminal.branchId));
        const safeAccount = await this.finance.account(tx, safe);
        if (!safeAccount || safeAccount.type !== 'SAFE' || safeAccount.branch_id !== terminal.branchId) {
          throw new AppError('INVALID_REFERENCE', 'Le coffre doit appartenir à l’agence du magasin', { safeAccountId: safe });
        }
        transferGroupId = await this.finance.transfer(tx, { from: terminal.drawerAccountId, to: safe, amount: counted, sourceType: 'POS_SESSION', sourceId: sessionId });
      }

      await tx.db.updateTable('pos.pos_sessions').set({ status: 'APPROVED', approved_by: approverId }).where('id', '=', sessionId).execute();
      tx.outbox.publish('pos.session.approved', { sessionId, terminalId: terminal.terminalId }, { aggregateId: sessionId, branchId: terminal.branchId });
      return {
        id: sessionId,
        status: 'APPROVED' as const,
        expectedCash: expected.toString(),
        countedCash: counted.toString(),
        difference: difference.toString(),
        transferGroupId,
      };
    });
  }

  /** Lecture d'un code-barres en caisse : article, unité et prix calculé par le serveur pour ce magasin. */
  lookupBarcode(ctx: RequestContext, barcode: string, terminalId: string, customerId: string | undefined): Promise<Catalog.BarcodeLookupResponse> {
    return this.uow.run(ctx, {}, async (tx) => {
      const terminal = await this.terminals.terminal(tx, terminalId);
      assertAllowed(ctx, 'pos.sell', { branchId: terminal.branchId, storeId: terminal.storeId });
      const match = await this.catalog.byBarcode(tx, barcode);
      if (!match) throw notFound('barcode');
      const [line] = await this.pricing.priceLines(tx, [{ ...match, quantity: '1' }], { customerId: customerId ?? null, branchId: terminal.branchId });
      const units = await this.catalog.sellableUnits(tx, [match], ctx.locale);
      const unit = units.get(`${match.variantId}:${match.productUnitId}`)!;
      return {
        variantId: line!.variantId,
        productUnitId: line!.productUnitId,
        sku: line!.sku,
        name: line!.name,
        unitCode: unit.unitCode,
        unitFactor: unit.unitFactor,
        unitPrice: line!.unitPrice.toString(),
        taxRate: line!.taxRate,
        pricesIncludeTax: line!.pricesIncludeTax,
        priceListId: line!.priceListId,
      };
    });
  }

  private async lockSession(tx: TxContext, sessionId: string): Promise<SessionRow> {
    const session = await tx.db
      .selectFrom('pos.pos_sessions')
      .select(['id', 'terminal_id', 'status', 'opened_at', 'opened_by', 'opening_float', 'closed_by', 'expected_cash', 'counted_cash'])
      .where('id', '=', sessionId)
      .forUpdate()
      .executeTakeFirst();
    if (!session) throw notFound('pos_session');
    return session;
  }
}
