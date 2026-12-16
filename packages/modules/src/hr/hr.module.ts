import { Module } from '@nestjs/common';
import { DistributionModule } from '../distribution';
import { FinanceModule } from '../finance';
import { Advances } from './application/advances';
import { Employees } from './application/employees';
import { PayrollRules } from './application/payroll-rules';
import { PayrollRuns } from './application/payroll-runs';
import { TimeOff } from './application/time-off';
import { HrController } from './interface/hr.controller';
import { PayrollController } from './interface/payroll.controller';

/**
 * Ressources humaines et paie : dossier salarié, contrats, affectations, présences, congés,
 * avances (lot H) ; règles, rubriques, lots et bulletins de paie (lot I). Pool hr_user.
 */
@Module({
  imports: [FinanceModule, DistributionModule],
  controllers: [HrController, PayrollController],
  providers: [Employees, TimeOff, Advances, PayrollRules, PayrollRuns],
})
export class HrModule {}
