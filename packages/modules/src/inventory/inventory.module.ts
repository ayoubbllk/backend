import { Module } from '@nestjs/common';
import { InventoryApi } from './application/inventory-api';
import { StockAdjustments, StockQueries } from './application/stock-adjustments';
import { StockCounts } from './application/stock-counts';
import { StockJournal } from './application/stock-journal';
import { StockTransfers } from './application/stock-transfers';
import { ErpInventoryController } from './interface/inventory.controller';
import { ErpStockDocumentsController } from './interface/stock-documents.controller';

/** Emplacements, soldes, journal de stock en partie double, réservations, ajustements, transferts, inventaires, lots. */
@Module({
  controllers: [ErpInventoryController, ErpStockDocumentsController],
  providers: [InventoryApi, StockAdjustments, StockQueries, StockJournal, StockTransfers, StockCounts],
  exports: [InventoryApi],
})
export class InventoryModule {}
