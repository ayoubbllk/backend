import { Module } from '@nestjs/common';
import { CatalogModule } from '../catalog';
import { FinanceModule } from '../finance';
import { InventoryModule } from '../inventory';
import { PricingModule } from '../pricing';
import { SalesModule } from '../sales';
import { ConfirmPosSale } from './application/confirm-pos-sale';
import { PosQueries } from './application/pos-queries';
import { PosSessions } from './application/pos-sessions';
import { PosTerminals } from './application/pos-terminals';
import { ErpPosController, PosController } from './interface/pos.controller';

/** Postes, sessions, tickets, comptages de caisse. */
@Module({
  imports: [CatalogModule, PricingModule, InventoryModule, FinanceModule, SalesModule],
  controllers: [PosController, ErpPosController],
  providers: [PosTerminals, PosSessions, PosQueries, ConfirmPosSale],
})
export class PosModule {}
