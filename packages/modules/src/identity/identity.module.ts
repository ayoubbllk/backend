import { type DynamicModule, Module } from '@nestjs/common';
import { AccountDeletion } from './application/account-deletion';
import { AccessAdmin } from './application/access-admin';
import { ApprovalVerifier } from './application/approvals';
import { Authenticate } from './application/authenticate';
import { Credentials } from './application/credentials';
import { Logout } from './application/logout';
import { PasswordChange } from './application/password-change';
import { PermissionResolver } from './application/permission-resolver';
import { RefreshSession } from './application/refresh-session';
import { RevocationList } from './application/revocation-list';
import { RoleGrants } from './application/role-grants';
import { ShopPasswordReset } from './application/shop-password-reset';
import { ShopSignup } from './application/shop-signup';
import { StaffInvitations } from './application/staff-invitations';
import { IDENTITY_OPTIONS, type IdentityOptions } from './identity.options';
import { StaffProfiles } from './application/staff-profile';
import { createPasswordChangeController, MobileAccountController, ShopAccountController } from './interface/account.controller';
import { AccessController } from './interface/access.controller';
import { createAuthController } from './interface/auth.controller';
import { AuthGuard, PermissionGuard } from './interface/auth.guards';
import { ShopSignupController } from './interface/shop-signup.controller';
import { createAcceptInvitationController, ErpStaffInvitationsController } from './interface/staff-invitations.controller';
import { PasswordHasher } from './infrastructure/passwords';
import { TokenService } from './infrastructure/tokens';
import { LoggingVerificationMailer, SmtpVerificationMailer, VerificationMailer } from './infrastructure/verification-mailer';

/** Comptes, sessions, appareils, jetons et droits effectifs. */
@Module({})
export class IdentityModule {
  static forRoot(options: IdentityOptions, config: { controllers: boolean }): DynamicModule {
    return {
      module: IdentityModule,
      global: true,
      controllers: config.controllers
        ? [
            createAuthController('ERP', 'erp/v1'),
            createAuthController('POS', 'pos/v1'),
            createAuthController('MOBILE', 'mobile/v1'),
            createAuthController('WEB', 'shop/v1'),
            ShopSignupController,
            ErpStaffInvitationsController,
            ShopAccountController,
            MobileAccountController,
            createPasswordChangeController('ERP', 'erp/v1'),
            createPasswordChangeController('MOBILE', 'mobile/v1'),
            createPasswordChangeController('WEB', 'shop/v1'),
            createAcceptInvitationController('ERP', 'erp/v1'),
            createAcceptInvitationController('MOBILE', 'mobile/v1'),
            AccessController,
          ]
        : [],
      providers: [
        { provide: IDENTITY_OPTIONS, useValue: options },
        PasswordHasher,
        TokenService,
        PermissionResolver,
        RevocationList,
        Authenticate,
        RefreshSession,
        Logout,
        Credentials,
        ApprovalVerifier,
        ShopSignup,
        ShopPasswordReset,
        StaffInvitations,
        AccountDeletion,
        PasswordChange,
        StaffProfiles,
        RoleGrants,
        // SMTP si configuré (SMTP_HOST…), sinon codes écrits dans les logs (développement)
        { provide: VerificationMailer, useClass: options.smtp ? SmtpVerificationMailer : LoggingVerificationMailer },
        AccessAdmin,
        AuthGuard,
        PermissionGuard,
      ],
      exports: [ApprovalVerifier, Credentials, RoleGrants, AuthGuard, PermissionGuard, PermissionResolver, RevocationList, TokenService, PasswordHasher],
    };
  }
}
