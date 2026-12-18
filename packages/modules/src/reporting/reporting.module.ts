import { Module } from '@nestjs/common';
import { SalesModule } from '../sales';
import { DailySalesProjector } from './application/daily-sales-projector';
import { Home } from './application/home';
import { ReportingProjections } from './application/projections';
import { Reports } from './application/reports';
import { ReportingController } from './interface/reporting.controller';

/**
 * Pilotage : agrégats alimentés par le worker (événements et jobs planifiés), tableau de bord
 * par profil, rapports et exports (lot M).
 */
@Module({
  imports: [SalesModule],
  controllers: [ReportingController],
  providers: [DailySalesProjector, ReportingProjections, Reports, Home],
  exports: [DailySalesProjector, ReportingProjections],
})
export class ReportingModule {}
