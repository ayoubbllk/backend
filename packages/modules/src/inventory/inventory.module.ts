import { Module } from '@nestjs/common';
import { InventoryApi } from './application/inventory-api';
import { StockAdjustments, StockQueries } from './application/stock-adjustments';
import { ErpInventoryController } from './interface/inventory.controller';

/** Emplacements, soldes, journal de stock en partie double, réservations, ajustements. */
@Module({
  controllers: [ErpInventoryController],
  providers: [InventoryApi, StockAdjustments, StockQueries],
  exports: [InventoryApi],
})
export class InventoryModule {}
