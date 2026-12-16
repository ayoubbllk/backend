import { z } from 'zod';
import { CursorQuery, IsoDate, IsoDateTime, MoneyString, Uuid } from './common';

/** Lot H — ressources humaines : salariés, contrats, affectations, présences, heures supplémentaires, congés, avances. */

const Reason = z.string().trim().min(3).max(500);
const Name = z.string().trim().min(1).max(80);
const Month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Mois attendu : AAAA-MM');
const Hours = z.string().regex(/^\d{1,2}(\.\d{1,2})?$/);

export const EmployeeStatus = z.enum(['ACTIVE', 'SUSPENDED', 'ON_LEAVE', 'EXITED']);
export const ContractType = z.enum(['CDI', 'CDD', 'TRIAL', 'INTERNSHIP', 'PART_TIME', 'OTHER']);
export const ContractStatus = z.enum(['DRAFT', 'ACTIVE', 'ENDED', 'TERMINATED']);

export const EmployeeListQuery = CursorQuery.extend({
  q: z.string().trim().max(80).optional(),
  status: EmployeeStatus.optional(),
  branchId: Uuid.optional(),
});
export type EmployeeListQuery = z.infer<typeof EmployeeListQuery>;

export const EmployeeSummary = z.object({
  id: Uuid,
  matricule: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  firstNameAr: z.string().nullable(),
  lastNameAr: z.string().nullable(),
  phone: z.string().nullable(),
  status: EmployeeStatus,
  hireDate: IsoDate,
  exitDate: IsoDate.nullable(),
  position: z.string().nullable(),
  branchId: Uuid.nullable(),
  branchName: z.string().nullable(),
  departmentName: z.string().nullable(),
  contractType: ContractType.nullable(),
  userLabel: z.string().nullable(),
  isDistributor: z.boolean(),
});
export type EmployeeSummary = z.infer<typeof EmployeeSummary>;

export const Contract = z.object({
  id: Uuid,
  type: ContractType,
  status: ContractStatus,
  startDate: IsoDate,
  endDate: IsoDate.nullable(),
  position: z.string(),
  category: z.string().nullable(),
  baseSalary: MoneyString,
});
export const Assignment = z.object({
  id: Uuid,
  branchId: Uuid,
  branchName: z.string(),
  departmentId: Uuid.nullable(),
  departmentName: z.string().nullable(),
  managerId: Uuid.nullable(),
  managerName: z.string().nullable(),
  position: z.string(),
  from: IsoDate,
  to: IsoDate.nullable(),
  current: z.boolean(),
});
export const LeaveBalance = z.object({
  leaveTypeId: Uuid,
  code: z.string(),
  name: z.string(),
  isPaid: z.boolean(),
  year: z.number().int(),
  entitled: z.string(),
  taken: z.string(),
  remaining: z.string(),
});
export type LeaveBalance = z.infer<typeof LeaveBalance>;

export const EmployeeDetail = EmployeeSummary.extend({
  birthDate: IsoDate.nullable(),
  userId: Uuid.nullable(),
  hasNationalId: z.boolean(),
  hasSocialSecurity: z.boolean(),
  contracts: z.array(Contract),
  assignments: z.array(Assignment),
  leaveBalances: z.array(LeaveBalance),
  distributor: z.object({ id: Uuid, status: z.string(), walletBalance: z.string(), maxCreditPerSale: MoneyString }).nullable(),
  month: z.object({ present: z.number().int(), late: z.number().int(), absent: z.number().int(), leave: z.number().int(), overtimeHours: z.string() }),
  updatedAt: IsoDateTime,
});
export type EmployeeDetail = z.infer<typeof EmployeeDetail>;

export const SensitiveData = z.object({ nationalId: z.string().nullable(), socialSecurityNo: z.string().nullable() });

const NationalId = z.string().trim().regex(/^\d{9,20}$/, 'Numéro d’identification : chiffres uniquement');
const SocialSecurity = z.string().trim().regex(/^[0-9A-Z]{8,20}$/, 'Numéro de sécurité sociale invalide');

export const CreateEmployeeBody = z.strictObject({
  matricule: z.string().trim().regex(/^[A-Z0-9-]{2,20}$/).optional().describe('Généré (E00001…) si absent'),
  firstName: Name,
  lastName: Name,
  firstNameAr: Name.optional(),
  lastNameAr: Name.optional(),
  birthDate: IsoDate.optional(),
  phone: z.string().trim().regex(/^\+?\d{9,15}$/).optional(),
  hireDate: IsoDate,
  nationalId: NationalId.optional(),
  socialSecurityNo: SocialSecurity.optional(),
  userId: Uuid.optional().describe('Compte de connexion (obligatoire pour un distributeur)'),
  assignment: z.strictObject({ branchId: Uuid, departmentId: Uuid.optional(), managerId: Uuid.optional(), position: Name }),
  contract: z
    .strictObject({
      type: ContractType,
      endDate: IsoDate.optional(),
      category: z.string().trim().max(40).optional(),
      baseSalary: MoneyString,
    })
    .optional()
    .describe('Contrat brouillon débutant à la date d’embauche, au poste de l’affectation'),
});
export type CreateEmployeeBody = z.infer<typeof CreateEmployeeBody>;

export const UpdateEmployeeBody = z.strictObject({
  firstName: Name.optional(),
  lastName: Name.optional(),
  firstNameAr: Name.nullable().optional(),
  lastNameAr: Name.nullable().optional(),
  birthDate: IsoDate.nullable().optional(),
  phone: z.string().trim().regex(/^\+?\d{9,15}$/).nullable().optional(),
  nationalId: NationalId.nullable().optional(),
  socialSecurityNo: SocialSecurity.nullable().optional(),
  userId: Uuid.nullable().optional(),
});
export type UpdateEmployeeBody = z.infer<typeof UpdateEmployeeBody>;

export const EmployeeStatusBody = z
  .strictObject({ status: z.enum(['ACTIVE', 'SUSPENDED', 'EXITED']), exitDate: IsoDate.optional(), reason: Reason })
  .refine((b) => b.status !== 'EXITED' || !!b.exitDate, { message: 'Date de sortie obligatoire', path: ['exitDate'] });
export type EmployeeStatusBody = z.infer<typeof EmployeeStatusBody>;

export const CreateContractBody = z
  .strictObject({
    type: ContractType,
    startDate: IsoDate,
    endDate: IsoDate.optional(),
    position: Name,
    category: z.string().trim().max(40).optional(),
    baseSalary: MoneyString,
  })
  .refine((b) => !['CDD', 'TRIAL', 'INTERNSHIP'].includes(b.type) || !!b.endDate, { message: 'Date de fin obligatoire pour ce type de contrat', path: ['endDate'] });
export type CreateContractBody = z.infer<typeof CreateContractBody>;

export const ContractAction = z.enum(['activate', 'end', 'terminate']);
export const ContractActionParam = z.strictObject({ id: Uuid, childId: Uuid, action: ContractAction });
export const ContractActionBody = z.strictObject({ endDate: IsoDate.optional(), reason: Reason });

export const CreateAssignmentBody = z.strictObject({
  branchId: Uuid,
  departmentId: Uuid.optional(),
  managerId: Uuid.optional(),
  position: Name,
  from: IsoDate,
});
export type CreateAssignmentBody = z.infer<typeof CreateAssignmentBody>;

export const CreateDistributorBody = z.strictObject({ branchId: Uuid, maxCreditPerSale: MoneyString.default('0.00') });

// ---------------------------------------------------------------- plannings

export const WorkSchedule = z.object({
  id: Uuid,
  name: z.string(),
  weeklyHours: z.string(),
  workDays: z.array(z.number().int().min(0).max(6)),
  start: z.string().nullable(),
  end: z.string().nullable(),
});
export const CreateWorkScheduleBody = z.strictObject({
  name: z.string().trim().min(2).max(60),
  weeklyHours: Hours.refine((v) => Number(v) > 0 && Number(v) <= 60, 'Entre 0 et 60 heures'),
  workDays: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  start: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  end: z.string().regex(/^\d{2}:\d{2}$/).optional(),
});

// ---------------------------------------------------------------- présences

export const AttendanceStatus = z.enum(['PRESENT', 'ABSENT', 'LATE', 'LEAVE', 'HOLIDAY', 'REST']);
export const AttendanceQuery = z.strictObject({ date: IsoDate, branchId: Uuid });
export const AttendanceRow = z.object({
  employeeId: Uuid,
  matricule: z.string(),
  name: z.string(),
  position: z.string().nullable(),
  recordId: Uuid.nullable(),
  status: AttendanceStatus.nullable(),
  checkIn: z.string().nullable(),
  checkOut: z.string().nullable(),
  source: z.string().nullable(),
  corrected: z.boolean(),
  onApprovedLeave: z.boolean(),
});
export type AttendanceRow = z.infer<typeof AttendanceRow>;
export const SaveAttendanceBody = z.strictObject({
  date: IsoDate,
  branchId: Uuid,
  rows: z
    .array(
      z.strictObject({
        employeeId: Uuid,
        status: AttendanceStatus,
        checkIn: z.string().regex(/^\d{2}:\d{2}$/).optional(),
        checkOut: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      }),
    )
    .min(1)
    .max(500),
});
export type SaveAttendanceBody = z.infer<typeof SaveAttendanceBody>;

// ---------------------------------------------------------------- heures supplémentaires

export const OvertimeRate = z.enum(['WEEKDAY', 'REST_DAY', 'HOLIDAY', 'NIGHT']);
export const OvertimeQuery = z.strictObject({ month: Month, status: z.enum(['PENDING', 'APPROVED']).optional() });
export const Overtime = z.object({
  id: Uuid,
  employeeId: Uuid,
  employeeName: z.string(),
  matricule: z.string(),
  workDate: IsoDate,
  hours: z.string(),
  rateType: OvertimeRate,
  createdByName: z.string().nullable(),
  approvedByName: z.string().nullable(),
  createdBy: Uuid.nullable(),
});
export const CreateOvertimeBody = z.strictObject({
  employeeId: Uuid,
  workDate: IsoDate,
  hours: Hours.refine((v) => Number(v) > 0 && Number(v) <= 24, 'Entre 0 et 24 heures'),
  rateType: OvertimeRate.describe('Nature des heures ; les majorations viennent des règles de paie'),
});

// ---------------------------------------------------------------- congés

export const LeaveType = z.object({ id: Uuid, code: z.string(), name: z.string(), isPaid: z.boolean() });
export const CreateLeaveTypeBody = z.strictObject({ code: z.string().trim().regex(/^[A-Z_]{2,20}$/), name: z.string().trim().min(2).max(60), isPaid: z.boolean() });
export const SetBalanceBody = z.strictObject({
  leaveTypeId: Uuid,
  year: z.number().int().min(2000).max(2100),
  entitled: z.string().regex(/^\d{1,3}(\.\d{1,2})?$/),
  reason: Reason,
});

export const LeaveStatus = z.enum(['DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED', 'CANCELLED']);
export const LeaveListQuery = CursorQuery.extend({ status: LeaveStatus.optional(), employeeId: Uuid.optional() });
export const LeaveRequest = z.object({
  id: Uuid,
  employeeId: Uuid,
  employeeName: z.string(),
  matricule: z.string(),
  leaveTypeId: Uuid,
  leaveTypeName: z.string(),
  isPaid: z.boolean(),
  from: IsoDate,
  to: IsoDate,
  days: z.string(),
  status: LeaveStatus,
  createdBy: Uuid.nullable(),
  createdByName: z.string().nullable(),
  approvedByName: z.string().nullable(),
  remainingBefore: z.string().nullable(),
  createdAt: IsoDateTime,
});
export type LeaveRequest = z.infer<typeof LeaveRequest>;
export const CreateLeaveBody = z
  .strictObject({
    employeeId: Uuid,
    leaveTypeId: Uuid,
    from: IsoDate,
    to: IsoDate,
    days: z.string().regex(/^\d{1,3}(\.5)?$/).optional().describe('Par défaut : jours ouvrés (hors vendredi et samedi)'),
    submit: z.boolean().default(true),
  })
  .refine((b) => b.to >= b.from, { message: 'La fin précède le début', path: ['to'] });
export type CreateLeaveBody = z.infer<typeof CreateLeaveBody>;
export const LeaveAction = z.enum(['submit', 'approve', 'reject', 'cancel']);
export const LeaveActionParam = z.strictObject({ id: Uuid, action: LeaveAction });
export const OptionalReasonBody = z.strictObject({ reason: Reason.optional() });

// ---------------------------------------------------------------- avances

export const AdvanceStatus = z.enum(['REQUESTED', 'APPROVED', 'PAID', 'REPAYING', 'SETTLED', 'REJECTED']);
export const AdvanceListQuery = CursorQuery.extend({ status: AdvanceStatus.optional(), employeeId: Uuid.optional() });
export const Advance = z.object({
  id: Uuid,
  employeeId: Uuid,
  employeeName: z.string(),
  matricule: z.string(),
  amount: MoneyString,
  remaining: MoneyString,
  grantedAt: IsoDate,
  plan: z.array(z.object({ month: Month, amount: MoneyString })),
  status: AdvanceStatus,
  createdBy: Uuid.nullable(),
  createdByName: z.string().nullable(),
  paymentNumber: z.string().nullable(),
});
export type Advance = z.infer<typeof Advance>;
export const CreateAdvanceBody = z.strictObject({
  employeeId: Uuid,
  amount: MoneyString,
  installments: z.number().int().min(1).max(24),
  firstMonth: Month.describe('Premier mois de retenue sur la paie'),
  reason: Reason,
});
export const AdvanceDecisionBody = z.strictObject({ decision: z.enum(['APPROVE', 'REJECT']), reason: Reason });
export const PayAdvanceBody = z.strictObject({
  cashAccountId: Uuid,
  method: z.enum(['CASH', 'CHEQUE', 'TRANSFER']),
  reference: z.string().trim().max(60).optional(),
});

export const HrSummary = z.object({
  active: z.number().int(),
  onLeaveToday: z.number().int(),
  pendingLeaves: z.number().int(),
  pendingOvertime: z.number().int(),
  pendingAdvances: z.number().int(),
  contractsEnding: z.array(z.object({ employeeId: Uuid, name: z.string(), type: ContractType, endDate: IsoDate })),
});
export type HrSummary = z.infer<typeof HrSummary>;
export type Overtime = z.infer<typeof Overtime>;
export type WorkSchedule = z.infer<typeof WorkSchedule>;
export type LeaveType = z.infer<typeof LeaveType>;
