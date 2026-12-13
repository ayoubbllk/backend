import { Module } from '@nestjs/common';
import { SalesModule } from '../sales';
import { DailySalesProjector } from './application/daily-sales-projector';

/** Agrégats de reporting, alimentés uniquement par événements (worker). */
@Module({
  imports: [SalesModule],
  providers: [DailySalesProjector],
  exports: [DailySalesProjector],
})
export class ReportingModule {}
