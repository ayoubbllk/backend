import { Module } from '@nestjs/common';
import { FinanceModule } from '../finance';
import { InventoryModule } from '../inventory';
import { PricingModule } from '../pricing';
import { BackofficeOrders } from './application/backoffice-orders';
import { Receivables } from './application/receivables';
import { SalesReturns } from './application/returns';
import { ErpSalesDocumentsController } from './interface/sales-documents.controller';
import { Customers } from './application/customers';
import { ExpirePendingOrders } from './application/expire-pending-orders';
import { OrderQueries } from './application/order-queries';
import { SalesApi } from './application/sales-api';
import { ErpSalesController } from './interface/sales.controller';

/** Clients, commandes (tous canaux), factures, retours, registre client. */
@Module({
  imports: [InventoryModule, PricingModule, FinanceModule],
  controllers: [ErpSalesController, ErpSalesDocumentsController],
  providers: [SalesApi, Customers, OrderQueries, ExpirePendingOrders, BackofficeOrders, Receivables, SalesReturns],
  exports: [SalesApi, ExpirePendingOrders],
})
export class SalesModule {}
