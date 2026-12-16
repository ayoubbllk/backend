import { Controller, Delete, Get, HttpCode, Patch, Post } from '@nestjs/common';
import { IdParam, type Page, pageOf, Payroll } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, IdempotencyKey, RequirePermission, RoutePriority, ZBody, ZParams, ZQuery } from '../../platform';
import { PayrollRules } from '../application/payroll-rules';
import { PayrollRuns } from '../application/payroll-runs';
import { PAYROLL_READ } from '../application/shared';

const ReasonBody = z.strictObject({ reason: z.string().trim().min(3).max(500) });

/** Paie (lot I) : jeux de règles versionnés, rubriques, éléments de salaire, lots et bulletins. Pool hr_user. */
@ApiSurface('ERP')
@Controller('erp/v1/payroll')
export class PayrollController {
  constructor(
    private readonly rules: PayrollRules,
    private readonly runs: PayrollRuns,
  ) {}

  @Get('rule-sets')
  @RequirePermission(PAYROLL_READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Jeux de règles de paie, toutes versions', response: z.array(Payroll.RuleSet) })
  ruleSets(@Ctx() ctx: RequestContext): Promise<Payroll.RuleSet[]> {
    return this.rules.ruleSets(ctx);
  }

  @Post('rule-sets')
  @RequirePermission('payroll.prepare')
  @RoutePriority('P2')
  @Doc({ summary: 'Nouvelle version de règles (la précédente s’arrête la veille) ; à faire approuver', response: Payroll.RuleSet, status: 201 })
  createRuleSet(@Ctx() ctx: RequestContext, @ZBody(Payroll.CreateRuleSetBody) body: z.infer<typeof Payroll.CreateRuleSetBody>): Promise<Payroll.RuleSet> {
    return this.rules.createRuleSet(ctx, body);
  }

  @Patch('rule-sets/:id')
  @RequirePermission('payroll.prepare')
  @RoutePriority('P2')
  @Doc({ summary: 'Modifier une version non approuvée', response: Payroll.RuleSet })
  updateRuleSet(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Payroll.UpdateRuleSetBody) body: z.infer<typeof Payroll.UpdateRuleSetBody>): Promise<Payroll.RuleSet> {
    return this.rules.updateRuleSet(ctx, p.id, body);
  }

  @Post('rule-sets/:id/approve')
  @HttpCode(200)
  @RequirePermission('payroll.approve')
  @RoutePriority('P2')
  @Doc({ summary: 'Approuver une version de règles (autre personne que l’auteur)', response: Payroll.RuleSet })
  approveRuleSet(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(ReasonBody) body: { reason: string }): Promise<Payroll.RuleSet> {
    return this.rules.approveRuleSet(ctx, p.id, body.reason);
  }

  @Get('components')
  @RequirePermission(PAYROLL_READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Rubriques de paie (gains, retenues, charges patronales)', response: z.array(Payroll.SalaryComponent) })
  components(@Ctx() ctx: RequestContext): Promise<Payroll.SalaryComponent[]> {
    return this.rules.components(ctx);
  }

  @Post('components')
  @RequirePermission('payroll.prepare')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer une rubrique (montant fixe ou taux du salaire de base)', response: z.array(Payroll.SalaryComponent), status: 201 })
  createComponent(@Ctx() ctx: RequestContext, @ZBody(Payroll.CreateComponentBody) body: z.infer<typeof Payroll.CreateComponentBody>): Promise<Payroll.SalaryComponent[]> {
    return this.rules.createComponent(ctx, body);
  }

  @Get('employees/:id/items')
  @RequirePermission(PAYROLL_READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Éléments de salaire datés d’un salarié', response: Payroll.EmployeeItems })
  items(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Payroll.EmployeeItems> {
    return this.rules.items(ctx, p.id);
  }

  @Post('employees/:id/items')
  @RequirePermission('payroll.prepare')
  @RoutePriority('P2')
  @Doc({ summary: 'Ajouter un élément de salaire (prime, indemnité, retenue)', response: Payroll.EmployeeItems, status: 201 })
  addItem(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Payroll.CreateSalaryItemBody) body: z.infer<typeof Payroll.CreateSalaryItemBody>): Promise<Payroll.EmployeeItems> {
    return this.rules.addItem(ctx, p.id, body);
  }

  @Post('employees/:id/items/:itemId/end')
  @HttpCode(200)
  @RequirePermission('payroll.prepare')
  @RoutePriority('P2')
  @Doc({ summary: 'Arrêter un élément de salaire à une date', response: Payroll.EmployeeItems })
  endItem(@Ctx() ctx: RequestContext, @ZParams(Payroll.ItemParam) p: { id: string; itemId: string }, @ZBody(Payroll.EndSalaryItemBody) body: { to: string }): Promise<Payroll.EmployeeItems> {
    return this.rules.endItem(ctx, p.id, p.itemId, body.to);
  }

  @Get('runs')
  @RequirePermission(PAYROLL_READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Lots de paie avec leurs totaux', response: pageOf(Payroll.RunSummary) })
  listRuns(@Ctx() ctx: RequestContext, @ZQuery(Payroll.RunListQuery) q: z.infer<typeof Payroll.RunListQuery>): Promise<Page<Payroll.RunSummary>> {
    return this.runs.list(ctx, q);
  }

  @Post('runs')
  @RequirePermission('payroll.prepare')
  @RoutePriority('P2')
  @Doc({ summary: 'Préparer un lot pour un mois (une agence ou toute la société)', response: Payroll.RunDetail, status: 201 })
  createRun(@Ctx() ctx: RequestContext, @ZBody(Payroll.CreateRunBody) body: z.infer<typeof Payroll.CreateRunBody>): Promise<Payroll.RunDetail> {
    return this.runs.create(ctx, body);
  }

  @Get('runs/:id')
  @RequirePermission(PAYROLL_READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Lot de paie : bulletins, totaux, historique', response: Payroll.RunDetail })
  getRun(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Payroll.RunDetail> {
    return this.runs.get(ctx, p.id);
  }

  @Delete('runs/:id')
  @HttpCode(204)
  @RequirePermission('payroll.prepare')
  @RoutePriority('P2')
  @Doc({ summary: 'Supprimer un lot non soumis', status: 204 })
  removeRun(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<void> {
    return this.runs.remove(ctx, p.id);
  }

  @Post('runs/:id/calculate')
  @HttpCode(200)
  @RequirePermission('payroll.calculate')
  @RoutePriority('P2')
  @Doc({ summary: 'Calculer (ou recalculer) les bulletins selon le jeu de règles du lot', response: Payroll.RunDetail })
  calculate(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Payroll.RunDetail> {
    return this.runs.calculate(ctx, p.id);
  }

  @Post('runs/:id/payment')
  @HttpCode(200)
  @RequirePermission('payroll.pay')
  @RoutePriority('P2')
  @Doc({ summary: 'Verser les salaires d’un lot clôturé (un paiement par bulletin)', response: Payroll.RunDetail })
  pay(@Ctx() ctx: RequestContext, @IdempotencyKey() key: string, @ZParams(IdParam) p: { id: string }, @ZBody(Payroll.PayRunBody) body: z.infer<typeof Payroll.PayRunBody>): Promise<Payroll.RunDetail> {
    return this.runs.pay(ctx, p.id, body, key);
  }

  @Post('runs/:id/:action')
  @HttpCode(200)
  @RequirePermission(['payroll.prepare', 'payroll.calculate', 'payroll.approve'])
  @RoutePriority('P2')
  @Doc({ summary: 'Soumettre, renvoyer, approuver (autre personne), retirer l’approbation ou clôturer un lot', response: Payroll.RunDetail })
  action(
    @Ctx() ctx: RequestContext,
    @ZParams(Payroll.RunActionParam) p: { id: string; action: 'submit' | 'return' | 'approve' | 'reopen' | 'close' },
    @ZBody(Payroll.RunActionBody) body: { reason?: string },
  ): Promise<Payroll.RunDetail> {
    return this.runs.action(ctx, p.id, p.action, body.reason);
  }

  @Get('payslips/:id')
  @RequirePermission(PAYROLL_READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Bulletin : rubriques, éléments variables, totaux (figé après clôture)', response: Payroll.PayslipDetail })
  payslip(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Payroll.PayslipDetail> {
    return this.runs.payslip(ctx, p.id);
  }
}
