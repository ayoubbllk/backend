import { Controller, HttpCode, Injectable, Put } from '@nestjs/common';
import { Ecommerce } from '@erp/contracts';
import { type RequestContext, requireUserId } from '@erp/kernel';
import { ApiSurface, Ctx, Doc, RateLimit, RequirePermission, RoutePriority, UnitOfWork, ZBody } from '../../platform';

/** Enregistre la langue choisie dans l'application sur le compte de l'utilisateur. */
@Injectable()
export class AccountLanguage {
  constructor(private readonly uow: UnitOfWork) {}

  async set(ctx: RequestContext, body: Ecommerce.AccountLanguageBody): Promise<void> {
    const me = requireUserId(ctx);
    await this.uow.run(ctx, { reason: 'Langue de l’application' }, async (tx) => {
      await tx.db.updateTable('core.users').set({ locale: body.locale }).where('id', '=', me).execute();
    });
  }
}

/**
 * Les notifications sont écrites dans la langue du compte, fixée à l'inscription.
 * L'application l'aligne sur la langue affichée quand l'utilisateur en change.
 */
@ApiSurface('WEB')
@Controller('shop/v1/account/language')
export class AccountLanguageController {
  constructor(private readonly language: AccountLanguage) {}

  @Put()
  @HttpCode(204)
  @RequirePermission('shop.account')
  @RoutePriority('P3')
  @RateLimit({ points: 30, windowSeconds: 3600, by: 'user' })
  @Doc({ summary: 'Langue des notifications du compte (celle de l’application)', status: 204 })
  async set(@Ctx() ctx: RequestContext, @ZBody(Ecommerce.AccountLanguageBody) body: Ecommerce.AccountLanguageBody): Promise<void> {
    await this.language.set(ctx, body);
  }
}
