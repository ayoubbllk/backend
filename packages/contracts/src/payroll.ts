import { z } from 'zod';
import { CursorQuery, IsoDate, IsoDateTime, MoneyString, Uuid } from './common';

/**
 * Lot I — paie. Le moteur ne contient aucun taux : tous les paramètres (jours et heures
 * de référence, majorations, cotisations, barème de l'impôt) viennent d'un jeu de règles
 * versionné, saisi puis approuvé par une autre personne. Valeurs à valider par un professionnel.
 */

const Reason = z.string().trim().min(3).max(500);
const Month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Mois attendu : AAAA-MM');
/** Taux décimal : "0.09" = 9 %. */
const Rate = z.string().regex(/^\d{1,2}(\.\d{1,4})?$/, 'Taux décimal, ex. "0.09" pour 9 %');
const PositiveDecimal = z
  .string()
  .regex(/^\d{1,6}(\.\d{1,2})?$/, 'Nombre décimal, 2 décimales au plus')
  .refine((v) => Number(v) > 0, 'Valeur strictement positive');
const ComponentCode = z.string().regex(/^[A-Z][A-Z0-9_]{1,19}$/, 'Code en majuscules (A-Z, 0-9, _), 2 à 20 caractères');

/** Rubriques créées et calculées par le moteur ; leurs codes sont réservés. */
export const SYSTEM_COMPONENTS = ['BASE', 'ABS', 'HS', 'IRG', 'AVANCE'] as const;

export const OvertimeKind = z.enum(['WEEKDAY', 'REST_DAY', 'HOLIDAY', 'NIGHT']);

export const RuleSetParams = z
  .strictObject({
    workingDaysPerMonth: PositiveDecimal.describe('Jours ouvrés de référence du mois (valeur d’un jour d’absence)'),
    hoursPerMonth: PositiveDecimal.describe('Heures de référence du mois (taux horaire des heures supplémentaires)'),
    overtimeRates: z
      .strictObject({ WEEKDAY: Rate.optional(), REST_DAY: Rate.optional(), HOLIDAY: Rate.optional(), NIGHT: Rate.optional() })
      .describe('Majoration par nature d’heures : "0.50" = +50 %'),
    contributions: z
      .array(
        z.strictObject({
          code: ComponentCode,
          name: z.string().trim().min(2).max(60),
          payer: z.enum(['EMPLOYEE', 'EMPLOYER']),
          rate: Rate,
          ceiling: MoneyString.optional().describe('Plafond mensuel de l’assiette'),
        }),
      )
      .max(20)
      .refine((list) => new Set(list.map((c) => c.code)).size === list.length, 'Codes de cotisation en double')
      .refine((list) => list.every((c) => !(SYSTEM_COMPONENTS as readonly string[]).includes(c.code)), 'Code réservé au moteur de paie'),
    incomeTax: z.strictObject({
      brackets: z
        .array(z.strictObject({ from: MoneyString, rate: Rate }))
        .min(1)
        .refine((b) => Number(b[0]?.from) === 0, 'La première tranche commence à 0')
        .refine((b) => b.every((t, i) => i === 0 || Number(t.from) > Number(b[i - 1]!.from)), 'Tranches en ordre croissant')
        .describe('Barème progressif mensuel : taux appliqué à la part de l’assiette au-delà de « from »'),
      roundBaseDownTo: MoneyString.optional().describe('Assiette arrondie au multiple inférieur'),
      exemptUpTo: MoneyString.optional().describe('Assiette jusqu’à laquelle l’impôt est nul'),
      abatement: z
        .strictObject({ rate: Rate, min: MoneyString.optional(), max: MoneyString.optional() })
        .optional()
        .describe('Abattement sur l’impôt calculé, borné'),
    }),
  })
  .describe('Paramètres du jeu de règles : aucun n’a de valeur par défaut');
export type RuleSetParams = z.infer<typeof RuleSetParams>;

export const RuleSet = z.object({
  id: Uuid,
  code: z.string(),
  version: z.number().int(),
  effectiveFrom: IsoDate,
  effectiveTo: IsoDate.nullable(),
  params: RuleSetParams,
  status: z.enum(['DRAFT', 'APPROVED']),
  approvedByName: z.string().nullable(),
  createdBy: Uuid.nullable(),
  createdByName: z.string().nullable(),
  createdAt: IsoDateTime,
  runs: z.number().int(),
});
export type RuleSet = z.infer<typeof RuleSet>;
export const CreateRuleSetBody = z.strictObject({
  code: ComponentCode.describe('Famille de règles, ex. PAIE'),
  effectiveFrom: IsoDate,
  params: RuleSetParams,
});
export const UpdateRuleSetBody = z.strictObject({ effectiveFrom: IsoDate.optional(), params: RuleSetParams });

// ---------------------------------------------------------------- rubriques

export const ComponentType = z.enum(['EARNING', 'DEDUCTION', 'EMPLOYER_CHARGE']);
export const CalcMethod = z.enum(['FIXED', 'RATE', 'FORMULA', 'RULE_SET']);
export const SalaryComponent = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  type: ComponentType,
  isTaxable: z.boolean(),
  isContributable: z.boolean(),
  calcMethod: CalcMethod,
  system: z.boolean(),
});
export type SalaryComponent = z.infer<typeof SalaryComponent>;
export const CreateComponentBody = z.strictObject({
  code: ComponentCode,
  name: z.string().trim().min(2).max(60),
  type: ComponentType,
  isTaxable: z.boolean(),
  isContributable: z.boolean(),
  calcMethod: z.enum(['FIXED', 'RATE']).describe('Montant fixe, ou taux appliqué au salaire de base du mois'),
});

export const SalaryItem = z.object({
  id: Uuid,
  componentId: Uuid,
  code: z.string(),
  name: z.string(),
  type: ComponentType,
  calcMethod: CalcMethod,
  amount: MoneyString.nullable(),
  rate: z.string().nullable(),
  from: IsoDate,
  to: IsoDate.nullable(),
});
export type SalaryItem = z.infer<typeof SalaryItem>;
export const EmployeeItems = z.object({
  employeeId: Uuid,
  name: z.string(),
  matricule: z.string(),
  baseSalary: MoneyString.nullable(),
  items: z.array(SalaryItem),
});
export type EmployeeItems = z.infer<typeof EmployeeItems>;
export const CreateSalaryItemBody = z
  .strictObject({
    componentId: Uuid,
    amount: MoneyString.optional(),
    rate: Rate.optional(),
    from: IsoDate,
    to: IsoDate.optional(),
  })
  .refine((b) => (b.amount === undefined) !== (b.rate === undefined), { message: 'Montant ou taux, l’un des deux', path: ['amount'] })
  .refine((b) => !b.to || b.to >= b.from, { message: 'La fin précède le début', path: ['to'] });
export const EndSalaryItemBody = z.strictObject({ to: IsoDate });
export const ItemParam = z.strictObject({ id: Uuid, itemId: Uuid });

// ---------------------------------------------------------------- lots et bulletins

export const RunStatus = z.enum(['DRAFT', 'CALCULATED', 'UNDER_REVIEW', 'APPROVED', 'CLOSED', 'PAID']);
export const PayslipStatus = z.enum(['DRAFT', 'CALCULATED', 'FINAL', 'PAID']);
export const RunListQuery = CursorQuery.extend({ year: z.coerce.number().int().min(2000).max(2100).optional(), status: RunStatus.optional() });

export const RunSummary = z.object({
  id: Uuid,
  period: Month,
  branchId: Uuid.nullable(),
  branchName: z.string().nullable(),
  status: RunStatus,
  ruleSet: z.object({ id: Uuid, code: z.string(), version: z.number().int() }),
  preparedBy: Uuid,
  preparedByName: z.string().nullable(),
  approvedByName: z.string().nullable(),
  closedAt: IsoDateTime.nullable(),
  createdAt: IsoDateTime,
  headcount: z.number().int(),
  gross: MoneyString,
  netPay: MoneyString,
  employerCost: MoneyString,
});
export type RunSummary = z.infer<typeof RunSummary>;

export const PayslipRow = z.object({
  id: Uuid,
  employeeId: Uuid,
  matricule: z.string(),
  name: z.string(),
  position: z.string().nullable(),
  gross: MoneyString,
  employeeContrib: MoneyString,
  incomeTax: MoneyString,
  advance: MoneyString,
  netPay: MoneyString,
  employerCost: MoneyString,
  status: PayslipStatus,
  warnings: z.array(z.string()),
  paymentNumber: z.string().nullable(),
});
export type PayslipRow = z.infer<typeof PayslipRow>;

export const RunDetail = RunSummary.extend({
  totals: z.object({ gross: MoneyString, employeeContrib: MoneyString, incomeTax: MoneyString, advances: MoneyString, netPay: MoneyString, employerCost: MoneyString }),
  payslips: z.array(PayslipRow),
  history: z.array(z.object({ at: IsoDateTime, user: z.string().nullable(), action: z.string(), reason: z.string().nullable() })),
});
export type RunDetail = z.infer<typeof RunDetail>;

export const PayslipLine = z.object({
  code: z.string(),
  name: z.string(),
  type: ComponentType,
  base: MoneyString.nullable(),
  rate: z.string().nullable(),
  amount: z.string(),
});
export const PayslipDetail = z.object({
  id: Uuid,
  runId: Uuid,
  period: Month,
  status: PayslipStatus,
  runStatus: RunStatus,
  ruleSet: z.object({ code: z.string(), version: z.number().int() }),
  employee: z.object({ id: Uuid, matricule: z.string(), name: z.string(), position: z.string().nullable(), branchName: z.string().nullable(), hireDate: IsoDate }),
  inputs: z.object({
    baseSalary: MoneyString,
    workedDays: z.number(),
    periodDays: z.number(),
    unpaidDays: z.string(),
    overtimeHours: z.string(),
  }),
  lines: z.array(PayslipLine),
  gross: MoneyString,
  taxableBase: MoneyString,
  employeeContrib: MoneyString,
  incomeTax: MoneyString,
  netPay: MoneyString,
  employerCost: MoneyString,
  warnings: z.array(z.string()),
  paymentNumber: z.string().nullable(),
});
export type PayslipDetail = z.infer<typeof PayslipDetail>;

export const CreateRunBody = z.strictObject({
  period: Month,
  branchId: Uuid.nullable().default(null).describe('null : toutes les agences'),
  ruleSetId: Uuid.optional().describe('Par défaut : le jeu de règles approuvé en vigueur au premier jour du mois'),
});
export const RunAction = z.enum(['submit', 'return', 'approve', 'reopen', 'close']);
export const RunActionParam = z.strictObject({ id: Uuid, action: RunAction });
export const RunActionBody = z.strictObject({ reason: Reason.optional() });
export const PayRunBody = z.strictObject({
  cashAccountId: Uuid,
  method: z.enum(['CASH', 'CHEQUE', 'TRANSFER']),
});
