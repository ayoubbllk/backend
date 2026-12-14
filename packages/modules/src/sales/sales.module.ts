import { Module } from '@nestjs/common';
import { InventoryModule } from '../inventory';
import { CustomerAccount } from './application/customer-account';
import { Customers } from './application/customers';
import { ExpirePendingOrders } from './application/expire-pending-orders';
import { OrderQueries } from './application/order-queries';
import { SalesApi } from './application/sales-api';
import { ShopCustomers } from './application/shop-customers';
import { ErpSalesController } from './interface/sales.controller';

/** Clients, commandes (tous canaux), factures, retours, registre client. */
@Module({
  imports: [InventoryModule],
  controllers: [ErpSalesController],
  providers: [SalesApi, Customers, OrderQueries, ExpirePendingOrders, CustomerAccount, ShopCustomers],
  exports: [SalesApi, ExpirePendingOrders, CustomerAccount, ShopCustomers],
})
export class SalesModule {}
