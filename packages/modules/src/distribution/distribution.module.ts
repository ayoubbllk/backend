import { Module } from '@nestjs/common';
import { FinanceModule } from '../finance';
import { InventoryModule } from '../inventory';
import { PricingModule } from '../pricing';
import { SalesModule } from '../sales';
import { Deliveries } from './application/deliveries';
import { DistributorDay } from './application/distributor-day';
import { FieldSales } from './application/field-sales';
import { RouteClosing } from './application/route-closing';
import { RouteReturns } from './application/route-returns';
import { MobileDistributionController } from './interface/distributor.controller';

/**
 * Distribution, côté application du distributeur : tournée, arrêts, GPS,
 * livraisons, ventes terrain, retours, dépenses et clôture. La validation
 * (chargement, dépenses, rapprochement) se fait dans l'ERP.
 */
@Module({
  imports: [PricingModule, InventoryModule, FinanceModule, SalesModule],
  controllers: [MobileDistributionController],
  providers: [DistributorDay, Deliveries, FieldSales, RouteReturns, RouteClosing],
})
export class DistributionModule {}
