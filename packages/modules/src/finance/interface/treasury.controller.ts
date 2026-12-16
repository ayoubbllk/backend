import { Controller, Get, HttpCode, Patch, Post } from '@nestjs/common';
import { Finance, IdParam, type Page, pageOf } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, RequirePermission, RoutePriority, ZBody, ZParams, ZQuery } from '../../platform';
import { Expenses } from '../application/expenses';
import { Treasury } from '../application/treasury';

/** Finance (lot F) : comptes de trésorerie, registre, journal des paiements, dépenses. */
@ApiSurface('ERP')
@Controller('erp/v1')
export class ErpTreasuryController {
  constructor(
    private readonly treasury: Treasury,
    private readonly expenses: Expenses,
  ) {}

  // ------------------------------------------------------------------ comptes

  @Get('treasury/accounts')
  @RequirePermission('finance.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Comptes de trésorerie : solde, mouvements du jour, agence', response: z.array(Finance.CashAccount) })
  accounts(@Ctx() ctx: RequestContext): Promise<Finance.CashAccount[]> {
    return this.treasury.accounts(ctx);
  }

  @Post('treasury/accounts')
  @RequirePermission('payments.approve')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer un coffre ou un compte bancaire (référence masquée, jamais le RIB complet)', response: Finance.CashAccount, status: 201 })
  create(@Ctx() ctx: RequestContext, @ZBody(Finance.CreateCashAccountBody) body: Finance.CreateCashAccountBody): Promise<Finance.CashAccount> {
    return this.treasury.create(ctx, body);
  }

  @Patch('treasury/accounts/:id')
  @RequirePermission('payments.approve')
  @RoutePriority('P2')
  @Doc({ summary: 'Renommer, geler ou clôturer (solde nul) un compte, avec motif', response: Finance.CashAccount })
  update(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Finance.UpdateCashAccountBody) body: Finance.UpdateCashAccountBody): Promise<Finance.CashAccount> {
    return this.treasury.update(ctx, p.id, body);
  }

  @Post('treasury/accounts/:id/opening')
  @HttpCode(200)
  @RequirePermission('payments.approve')
  @RoutePriority('P2')
  @Doc({ summary: 'Solde d’ouverture d’un compte sans écriture (reprise au démarrage)', response: Finance.CashAccount })
  opening(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Finance.OpeningBalanceBody) body: Finance.OpeningBalanceBody): Promise<Finance.CashAccount> {
    return this.treasury.opening(ctx, p.id, body);
  }

  @Get('treasury/accounts/:id/ledger')
  @RequirePermission('finance.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Registre d’un compte : écritures avec leur pièce, solde d’ouverture de la période', response: Finance.LedgerPage })
  ledger(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZQuery(Finance.LedgerQuery) q: Finance.LedgerQuery): Promise<Finance.LedgerPage> {
    return this.treasury.ledger(ctx, p.id, q);
  }

  @Get('payments')
  @RequirePermission('finance.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Journal de tous les paiements (entrants, sortants), avec totaux confirmés', response: Finance.PaymentJournal })
  payments(@Ctx() ctx: RequestContext, @ZQuery(Finance.PaymentJournalQuery) q: Finance.PaymentJournalQuery): Promise<Finance.PaymentJournal> {
    return this.treasury.payments(ctx, q);
  }

  // ------------------------------------------------------------------ dépenses

  @Get('expense-categories')
  @RequirePermission('expenses.submit')
  @RoutePriority('P2')
  @Doc({ summary: 'Catégories de dépenses', response: z.array(Finance.ExpenseCategory) })
  categories(@Ctx() ctx: RequestContext): Promise<Finance.ExpenseCategory[]> {
    return this.expenses.categories(ctx);
  }

  @Post('expense-categories')
  @RequirePermission('expenses.approve')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer une catégorie de dépenses', response: z.array(Finance.ExpenseCategory), status: 201 })
  createCategory(@Ctx() ctx: RequestContext, @ZBody(Finance.CreateExpenseCategoryBody) body: Finance.CreateExpenseCategoryBody): Promise<Finance.ExpenseCategory[]> {
    return this.expenses.createCategory(ctx, body);
  }

  @Get('expenses')
  @RequirePermission('finance.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Dépenses (périmètre des agences)', response: pageOf(Finance.Expense) })
  list(@Ctx() ctx: RequestContext, @ZQuery(Finance.ExpenseListQuery) q: Finance.ExpenseListQuery): Promise<Page<Finance.Expense>> {
    return this.expenses.list(ctx, q);
  }

  @Get('my-expenses')
  @RequirePermission('expenses.submit')
  @RoutePriority('P2')
  @Doc({ summary: 'Mes dépenses déclarées', response: pageOf(Finance.Expense) })
  mine(@Ctx() ctx: RequestContext, @ZQuery(Finance.ExpenseListQuery) q: Finance.ExpenseListQuery): Promise<Page<Finance.Expense>> {
    return this.expenses.list(ctx, q, true);
  }

  @Get('expenses/summary')
  @RequirePermission('finance.read')
  @RoutePriority('P2')
  @Doc({ summary: 'À approuver, à payer, payé ce mois par catégorie', response: Finance.ExpenseSummary })
  summary(@Ctx() ctx: RequestContext): Promise<Finance.ExpenseSummary> {
    return this.expenses.summary(ctx);
  }

  @Post('expenses')
  @RequirePermission('expenses.submit')
  @RoutePriority('P2')
  @Doc({ summary: 'Déclarer une dépense (soumise à approbation)', response: Finance.Expense, status: 201 })
  createExpense(@Ctx() ctx: RequestContext, @ZBody(Finance.CreateExpenseBody) body: Finance.CreateExpenseBody): Promise<Finance.Expense> {
    return this.expenses.create(ctx, body);
  }

  @Post('expenses/:id/decision')
  @HttpCode(200)
  @RequirePermission('expenses.approve')
  @RoutePriority('P2')
  @Doc({ summary: 'Approuver ou refuser une dépense (autre personne que le déclarant)', response: Finance.Expense })
  decide(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Finance.DecideExpenseBody) body: Finance.DecideExpenseBody): Promise<Finance.Expense> {
    return this.expenses.decide(ctx, p.id, body);
  }

  @Post('expenses/:id/payment')
  @HttpCode(200)
  @RequirePermission('payments.record')
  @RoutePriority('P1')
  @Doc({ summary: 'Payer une dépense approuvée (sortie de trésorerie)', response: Finance.Expense })
  pay(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Finance.Expense> {
    return this.expenses.pay(ctx, p.id);
  }
}
