import { Controller, Get, HttpCode, Patch, Post, Put } from '@nestjs/common';
import { Hr, IdParam, type Page, pageOf } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, IdempotencyKey, RequirePermission, RoutePriority, ZBody, ZParams, ZQuery } from '../../platform';
import { Advances } from '../application/advances';
import { Employees } from '../application/employees';
import { TimeOff } from '../application/time-off';


/** Ressources humaines (lot H) : dossier salarié, temps de travail, congés, avances. Pool hr_user. */
@ApiSurface('ERP')
@Controller('erp/v1/hr')
export class HrController {
  constructor(
    private readonly employees: Employees,
    private readonly time: TimeOff,
    private readonly advances: Advances,
  ) {}

  @Get('summary')
  @RequirePermission('hr.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Synthèse RH : effectifs, absents du jour, demandes à traiter, contrats arrivant à échéance', response: Hr.HrSummary })
  summary(@Ctx() ctx: RequestContext): Promise<Hr.HrSummary> {
    return this.employees.summary(ctx);
  }

  @Get('employees')
  @RequirePermission('hr.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Salariés (hors sortis par défaut)', response: pageOf(Hr.EmployeeSummary) })
  list(@Ctx() ctx: RequestContext, @ZQuery(Hr.EmployeeListQuery) q: Hr.EmployeeListQuery): Promise<Page<Hr.EmployeeSummary>> {
    return this.employees.list(ctx, q);
  }

  @Get('employees/:id')
  @RequirePermission('hr.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Dossier salarié : contrats, affectations, soldes de congés, mois en cours, distributeur', response: Hr.EmployeeDetail })
  get(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Hr.EmployeeDetail> {
    return this.employees.get(ctx, p.id);
  }

  @Post('employees')
  @RequirePermission('hr.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Embaucher : dossier, affectation et contrat brouillon', response: Hr.EmployeeDetail, status: 201 })
  create(@Ctx() ctx: RequestContext, @ZBody(Hr.CreateEmployeeBody) body: Hr.CreateEmployeeBody): Promise<Hr.EmployeeDetail> {
    return this.employees.create(ctx, body);
  }

  @Patch('employees/:id')
  @RequirePermission('hr.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Modifier le dossier (numéros d’identité : hr.read_sensitive)', response: Hr.EmployeeDetail })
  update(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Hr.UpdateEmployeeBody) body: Hr.UpdateEmployeeBody): Promise<Hr.EmployeeDetail> {
    return this.employees.update(ctx, p.id, body);
  }

  @Post('employees/:id/status')
  @HttpCode(200)
  @RequirePermission('hr.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Suspendre, réintégrer ou sortir des effectifs (contrats et affectation clos)', response: Hr.EmployeeDetail })
  setStatus(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Hr.EmployeeStatusBody) body: Hr.EmployeeStatusBody): Promise<Hr.EmployeeDetail> {
    return this.employees.setStatus(ctx, p.id, body);
  }

  @Get('employees/:id/sensitive')
  @RequirePermission('hr.read_sensitive')
  @RoutePriority('P2')
  @Doc({ summary: 'Numéros d’identité et de sécurité sociale en clair (lecture tracée)', response: Hr.SensitiveData })
  sensitive(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }) {
    return this.employees.sensitive(ctx, p.id);
  }

  @Post('employees/:id/contracts')
  @RequirePermission('hr.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Nouveau contrat (brouillon)', response: Hr.EmployeeDetail, status: 201 })
  addContract(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Hr.CreateContractBody) body: Hr.CreateContractBody): Promise<Hr.EmployeeDetail> {
    return this.employees.addContract(ctx, p.id, body);
  }

  @Post('employees/:id/contracts/:childId/:action')
  @HttpCode(200)
  @RequirePermission('hr.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Activer, terminer ou rompre un contrat (motif)', response: Hr.EmployeeDetail })
  contractAction(
    @Ctx() ctx: RequestContext,
    @ZParams(Hr.ContractActionParam) p: { id: string; childId: string; action: 'activate' | 'end' | 'terminate' },
    @ZBody(Hr.ContractActionBody) body: { endDate?: string; reason: string },
  ): Promise<Hr.EmployeeDetail> {
    return this.employees.contractAction(ctx, p.id, p.childId, p.action, body);
  }

  @Post('employees/:id/assignments')
  @RequirePermission('hr.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Nouvelle affectation datée (agence, département, responsable, poste)', response: Hr.EmployeeDetail, status: 201 })
  addAssignment(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Hr.CreateAssignmentBody) body: Hr.CreateAssignmentBody): Promise<Hr.EmployeeDetail> {
    return this.employees.addAssignment(ctx, p.id, body);
  }

  @Post('employees/:id/distributor')
  @RequirePermission('distribution.plan')
  @RoutePriority('P2')
  @Doc({ summary: 'Faire du salarié un distributeur (portefeuille d’espèces créé)', response: Hr.EmployeeDetail, status: 201 })
  makeDistributor(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Hr.CreateDistributorBody) body: { branchId: string; maxCreditPerSale: string }): Promise<Hr.EmployeeDetail> {
    return this.employees.makeDistributor(ctx, p.id, body);
  }

  @Put('employees/:id/leave-balances')
  @RequirePermission('hr.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Fixer les droits à congé de l’année (jamais sous les jours pris)', response: Hr.EmployeeDetail })
  async setBalance(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Hr.SetBalanceBody) body: z.infer<typeof Hr.SetBalanceBody>): Promise<Hr.EmployeeDetail> {
    await this.time.setBalance(ctx, p.id, body);
    return this.employees.get(ctx, p.id);
  }

  @Get('work-schedules')
  @RequirePermission(['hr.read', 'attendance.manage'])
  @RoutePriority('P2')
  @Doc({ summary: 'Plannings types', response: z.array(Hr.WorkSchedule) })
  schedules(@Ctx() ctx: RequestContext) {
    return this.time.schedules(ctx);
  }

  @Post('work-schedules')
  @RequirePermission('hr.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer un planning type', response: z.array(Hr.WorkSchedule), status: 201 })
  createSchedule(@Ctx() ctx: RequestContext, @ZBody(Hr.CreateWorkScheduleBody) body: z.infer<typeof Hr.CreateWorkScheduleBody>) {
    return this.time.createSchedule(ctx, body);
  }

  @Get('attendance')
  @RequirePermission(['hr.read', 'attendance.manage'])
  @RoutePriority('P2')
  @Doc({ summary: 'Feuille de présence d’une agence pour un jour', response: z.array(Hr.AttendanceRow) })
  attendance(@Ctx() ctx: RequestContext, @ZQuery(Hr.AttendanceQuery) q: { date: string; branchId: string }): Promise<Hr.AttendanceRow[]> {
    return this.time.attendance(ctx, q);
  }

  @Put('attendance')
  @RequirePermission('attendance.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Enregistrer les présences du jour (toute modification est marquée corrigée)', response: z.array(Hr.AttendanceRow) })
  saveAttendance(@Ctx() ctx: RequestContext, @ZBody(Hr.SaveAttendanceBody) body: Hr.SaveAttendanceBody): Promise<Hr.AttendanceRow[]> {
    return this.time.saveAttendance(ctx, body);
  }

  @Get('overtime')
  @RequirePermission(['hr.read', 'attendance.manage'])
  @RoutePriority('P2')
  @Doc({ summary: 'Heures supplémentaires du mois', response: z.array(Hr.Overtime) })
  overtime(@Ctx() ctx: RequestContext, @ZQuery(Hr.OvertimeQuery) q: { month: string; status?: 'PENDING' | 'APPROVED' }) {
    return this.time.overtime(ctx, q);
  }

  @Post('overtime')
  @RequirePermission('attendance.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Déclarer des heures supplémentaires', response: z.array(Hr.Overtime), status: 201 })
  recordOvertime(@Ctx() ctx: RequestContext, @ZBody(Hr.CreateOvertimeBody) body: z.infer<typeof Hr.CreateOvertimeBody>) {
    return this.time.recordOvertime(ctx, body);
  }

  @Post('overtime/:id/decision')
  @HttpCode(200)
  @RequirePermission('hr.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Valider ou rejeter des heures supplémentaires (autre personne que le déclarant)', response: z.array(Hr.Overtime) })
  decideOvertime(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Hr.AdvanceDecisionBody) body: { decision: 'APPROVE' | 'REJECT'; reason: string }) {
    return this.time.decideOvertime(ctx, p.id, body.decision, body.reason);
  }

  @Get('leave-types')
  @RequirePermission(['hr.read', 'leave.approve'])
  @RoutePriority('P2')
  @Doc({ summary: 'Types de congé', response: z.array(Hr.LeaveType) })
  leaveTypes(@Ctx() ctx: RequestContext) {
    return this.time.leaveTypes(ctx);
  }

  @Post('leave-types')
  @RequirePermission('hr.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer un type de congé', response: z.array(Hr.LeaveType), status: 201 })
  createLeaveType(@Ctx() ctx: RequestContext, @ZBody(Hr.CreateLeaveTypeBody) body: z.infer<typeof Hr.CreateLeaveTypeBody>) {
    return this.time.createLeaveType(ctx, body);
  }

  @Get('leave-requests')
  @RequirePermission(['hr.read', 'leave.approve'])
  @RoutePriority('P2')
  @Doc({ summary: 'Demandes de congé', response: pageOf(Hr.LeaveRequest) })
  leaves(@Ctx() ctx: RequestContext, @ZQuery(Hr.LeaveListQuery) q: z.infer<typeof Hr.LeaveListQuery>): Promise<Page<Hr.LeaveRequest>> {
    return this.time.leaves(ctx, q);
  }

  @Post('leave-requests')
  @RequirePermission('hr.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Saisir une demande de congé (jours ouvrés calculés hors vendredi et samedi)', response: Hr.LeaveRequest, status: 201 })
  createLeave(@Ctx() ctx: RequestContext, @ZBody(Hr.CreateLeaveBody) body: Hr.CreateLeaveBody): Promise<Hr.LeaveRequest> {
    return this.time.createLeave(ctx, body);
  }

  @Post('leave-requests/:id/:action')
  @HttpCode(200)
  @RequirePermission(['hr.manage', 'leave.approve'])
  @RoutePriority('P2')
  @Doc({ summary: 'Soumettre, approuver (solde vérifié, autre personne), refuser ou annuler un congé', response: Hr.LeaveRequest })
  leaveAction(@Ctx() ctx: RequestContext, @ZParams(Hr.LeaveActionParam) p: { id: string; action: 'submit' | 'approve' | 'reject' | 'cancel' }, @ZBody(Hr.OptionalReasonBody) body: { reason?: string }): Promise<Hr.LeaveRequest> {
    return this.time.leaveAction(ctx, p.id, p.action, body.reason);
  }

  @Get('advances')
  @RequirePermission(['hr.read', 'payroll.approve', 'payroll.pay'])
  @RoutePriority('P2')
  @Doc({ summary: 'Avances sur salaire', response: pageOf(Hr.Advance) })
  listAdvances(@Ctx() ctx: RequestContext, @ZQuery(Hr.AdvanceListQuery) q: z.infer<typeof Hr.AdvanceListQuery>): Promise<Page<Hr.Advance>> {
    return this.advances.list(ctx, q);
  }

  @Post('advances')
  @RequirePermission('hr.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Demander une avance avec son échéancier de retenues', response: Hr.Advance, status: 201 })
  createAdvance(@Ctx() ctx: RequestContext, @ZBody(Hr.CreateAdvanceBody) body: z.infer<typeof Hr.CreateAdvanceBody>): Promise<Hr.Advance> {
    return this.advances.create(ctx, body);
  }

  @Post('advances/:id/decision')
  @HttpCode(200)
  @RequirePermission('payroll.approve')
  @RoutePriority('P2')
  @Doc({ summary: 'Approuver ou refuser une avance (autre personne que le demandeur)', response: Hr.Advance })
  decideAdvance(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Hr.AdvanceDecisionBody) body: { decision: 'APPROVE' | 'REJECT'; reason: string }): Promise<Hr.Advance> {
    return this.advances.decide(ctx, p.id, body);
  }

  @Post('advances/:id/payment')
  @HttpCode(200)
  @RequirePermission('payroll.pay')
  @RoutePriority('P2')
  @Doc({ summary: 'Verser une avance approuvée (paiement sortant au salarié)', response: Hr.Advance })
  payAdvance(@Ctx() ctx: RequestContext, @IdempotencyKey() key: string, @ZParams(IdParam) p: { id: string }, @ZBody(Hr.PayAdvanceBody) body: z.infer<typeof Hr.PayAdvanceBody>): Promise<Hr.Advance> {
    return this.advances.pay(ctx, p.id, body, key);
  }
}
