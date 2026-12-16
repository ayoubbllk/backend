import { Module } from '@nestjs/common';
import { FinanceModule } from '../finance';
import { InventoryModule } from '../inventory';
import { GoodsReceipts } from './application/goods-receipts';
import { PurchaseOrders } from './application/purchase-orders';
import { SupplierAccounts } from './application/supplier-accounts';
import { PurchasingController } from './interface/purchasing.controller';

/** Fournisseurs, commandes, réceptions avec frais d'approche, factures et paiements fournisseurs. */
@Module({
  imports: [InventoryModule, FinanceModule],
  controllers: [PurchasingController],
  providers: [PurchaseOrders, GoodsReceipts, SupplierAccounts],
})
export class PurchasingModule {}
