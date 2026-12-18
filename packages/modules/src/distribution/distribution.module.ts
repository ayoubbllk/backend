import { Module } from '@nestjs/common';
import { FinanceModule } from '../finance';
import { InventoryModule } from '../inventory';
import { PricingModule } from '../pricing';
import { SalesModule } from '../sales';
import { Deliveries } from './application/deliveries';
import { DistributionApi } from './application/distribution-api';
import { DistributorDay } from './application/distributor-day';
import { FieldSales } from './application/field-sales';
import { Fleet } from './application/fleet';
import { RouteClosing } from './application/route-closing';
import { RouteReturns } from './application/route-returns';
import { Routes } from './application/routes';
import { Supervision } from './application/supervision';
import { DistributionController } from './interface/distribution.controller';
import { MobileDistributionController } from './interface/distributor.controller';
import { MobileSupervisionController } from './interface/supervision.controller';

/**
 * Distribution. ERP : véhicules, distributeurs, zones, tournées, chargements,
 * clôture et rapprochement. Application mobile du distributeur : tournée du
 * jour, arrêts, GPS, livraisons, ventes terrain, retours, dépenses, clôture.
 */
@Module({
  imports: [PricingModule, InventoryModule, FinanceModule, SalesModule],
  controllers: [DistributionController, MobileDistributionController, MobileSupervisionController],
  providers: [Fleet, Routes, DistributionApi, DistributorDay, Deliveries, FieldSales, RouteReturns, RouteClosing, Supervision],
  exports: [DistributionApi],
})
export class DistributionModule {}
