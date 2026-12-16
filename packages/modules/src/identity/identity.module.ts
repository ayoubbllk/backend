import { type DynamicModule, Module } from '@nestjs/common';
import { AccessAdmin } from './application/access-admin';
import { ApprovalVerifier } from './application/approvals';
import { Authenticate } from './application/authenticate';
import { Credentials } from './application/credentials';
import { Logout } from './application/logout';
import { PermissionResolver } from './application/permission-resolver';
import { RefreshSession } from './application/refresh-session';
import { RevocationList } from './application/revocation-list';
import { IDENTITY_OPTIONS, type IdentityOptions } from './identity.options';
import { AccessController } from './interface/access.controller';
import { createAuthController } from './interface/auth.controller';
import { AuthGuard, PermissionGuard } from './interface/auth.guards';
import { PasswordHasher } from './infrastructure/passwords';
import { TokenService } from './infrastructure/tokens';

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
        AccessAdmin,
        AuthGuard,
        PermissionGuard,
      ],
      exports: [ApprovalVerifier, Credentials, AuthGuard, PermissionGuard, PermissionResolver, RevocationList, TokenService, PasswordHasher],
    };
  }
}
