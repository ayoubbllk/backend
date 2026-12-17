import { Controller, Get, HttpCode, Post, type Type } from '@nestjs/common';
import { Auth } from '@erp/contracts';
import type { Audience, RequestContext } from '@erp/kernel';
import { ApiSurface, Ctx, Doc, RequirePermission, RoutePriority, ZBody } from '../../platform';
import { AccountDeletion } from '../application/account-deletion';
import { PasswordChange } from '../application/password-change';
import { StaffProfiles } from '../application/staff-profile';

/** Changer son mot de passe une fois connecté : une instance par surface (ERP, mobile, boutique). */
export function createPasswordChangeController(audience: Audience, prefix: string): Type<unknown> {
  @ApiSurface(audience)
  @Controller(`${prefix}/auth`)
  class PasswordChangeController {
    constructor(private readonly passwordChange: PasswordChange) {}

    @Post('change-password')
    @HttpCode(204)
    @RoutePriority('P2')
    // La session en cours reste ouverte, les autres appareils sont déconnectés.
    @Doc({ summary: 'Changer mon mot de passe (ancien mot de passe redemandé)', status: 204 })
    async change(@Ctx() ctx: RequestContext, @ZBody(Auth.ChangePasswordBody) body: Auth.ChangePasswordBody): Promise<void> {
      await this.passwordChange.execute(ctx, body);
    }
  }
  Object.defineProperty(PasswordChangeController, 'name', { value: `${audience}PasswordChangeController` });
  return PasswordChangeController;
}

/** Compte du personnel connecté à l'application mobile (distributeur, admin entreprise). */
@ApiSurface('MOBILE')
@Controller('mobile/v1/account')
export class MobileAccountController {
  constructor(private readonly profiles: StaffProfiles) {}

  @Get('profile')
  @RoutePriority('P1')
  @Doc({ summary: 'Mon profil : nom, contact, rôles (ouvre le bon espace dans l’application)', response: Auth.StaffProfile })
  profile(@Ctx() ctx: RequestContext): Promise<Auth.StaffProfile> {
    return this.profiles.profile(ctx);
  }
}

/** Compte du client connecté (site et application boutique). */
@ApiSurface('WEB')
@Controller('shop/v1/account')
export class ShopAccountController {
  constructor(private readonly deletion: AccountDeletion) {}

  @Post('delete')
  @HttpCode(204)
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  // Refus 409 ACCOUNT_DELETION_BLOCKED, détail `reason` : OPEN_ORDERS, BALANCE_NOT_ZERO, STAFF_ACCOUNT, ARTISAN_ACCOUNT.
  // Succès : toutes les sessions sont révoquées, l'application efface ses jetons.
  @Doc({ summary: 'Supprimer mon compte (mot de passe redemandé)', status: 204 })
  async delete(@Ctx() ctx: RequestContext, @ZBody(Auth.DeleteAccountBody) body: Auth.DeleteAccountBody): Promise<void> {
    await this.deletion.execute(ctx, body);
  }
}
