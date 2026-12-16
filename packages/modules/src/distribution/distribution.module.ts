import { Module } from '@nestjs/common';
import { FinanceModule } from '../finance';
import { InventoryModule } from '../inventory';
import { SalesModule } from '../sales';
import { Fleet } from './application/fleet';
import { DistributionApi } from './application/distribution-api';
import { Routes } from './application/routes';
import { DistributionController } from './interface/distribution.controller';

/** Véhicules, distributeurs, zones, tournées, chargements, livraisons, clôture et rapprochement. */
@Module({
  imports: [InventoryModule, FinanceModule, SalesModule],
  controllers: [DistributionController],
  providers: [Fleet, Routes, DistributionApi],
  exports: [DistributionApi],
})
export class DistributionModule {}
