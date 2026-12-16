import { Controller, Delete, Get, HttpCode, Patch, Post, Put } from '@nestjs/common';
import { Access, IdParam, type Page, pageOf } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, RequirePermission, RoutePriority, ZBody, ZParams, ZQuery } from '../../platform';
import { AccessAdmin } from '../application/access-admin';

const UserChildParam = z.strictObject({ id: z.uuid(), childId: z.uuid() });

/** Administration des accès : utilisateurs, rôles, affectations, sessions et appareils. */
@ApiSurface('ERP')
@Controller('erp/v1')
export class AccessController {
  constructor(private readonly admin: AccessAdmin) {}

  @Get('users')
  @RequirePermission('users.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Utilisateurs de la société', response: pageOf(Access.UserSummary) })
  users(@Ctx() ctx: RequestContext, @ZQuery(Access.UserListQuery) q: Access.UserListQuery): Promise<Page<Access.UserSummary>> {
    return this.admin.listUsers(ctx, q);
  }

  @Post('users')
  @RequirePermission('users.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer un compte avec son premier rôle', response: z.object({ id: z.uuid() }), status: 201 })
  createUser(@Ctx() ctx: RequestContext, @ZBody(Access.CreateUserBody) body: Access.CreateUserBody): Promise<{ id: string }> {
    return this.admin.createUser(ctx, body);
  }

  @Get('users/:id')
  @RequirePermission('users.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Fiche utilisateur : rôles, sessions, appareils', response: Access.UserDetail })
  user(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Access.UserDetail> {
    return this.admin.getUser(ctx, p.id);
  }

  @Patch('users/:id')
  @HttpCode(204)
  @RequirePermission('users.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Activer, verrouiller ou désactiver un compte (sessions révoquées)' })
  updateUser(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Access.UpdateUserBody) body: Access.UpdateUserBody): Promise<void> {
    return this.admin.updateUser(ctx, p.id, body);
  }

  @Post('users/:id/password')
  @HttpCode(204)
  @RequirePermission('users.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Réinitialiser le mot de passe (toutes les sessions révoquées)' })
  resetPassword(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Access.ResetPasswordBody) body: { password: string }): Promise<void> {
    return this.admin.resetPassword(ctx, p.id, body.password);
  }

  @Post('users/:id/pin')
  @HttpCode(204)
  @RequirePermission('users.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Définir le PIN caissier ou responsable' })
  setPin(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Access.SetPinBody) body: { pin: string }): Promise<void> {
    return this.admin.setPin(ctx, p.id, body.pin);
  }

  @Post('users/:id/assignments')
  @RequirePermission('users.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Attribuer un rôle sur un périmètre', response: z.array(Access.Assignment), status: 201 })
  assign(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Access.CreateAssignmentBody) body: Access.CreateAssignmentBody): Promise<Access.Assignment[]> {
    return this.admin.addAssignment(ctx, p.id, body);
  }

  @Delete('users/:id/assignments/:childId')
  @RequirePermission('users.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Retirer un rôle (affectation close, jamais supprimée)', response: z.array(Access.Assignment) })
  unassign(@Ctx() ctx: RequestContext, @ZParams(UserChildParam) p: { id: string; childId: string }): Promise<Access.Assignment[]> {
    return this.admin.endAssignment(ctx, p.id, p.childId);
  }

  @Delete('users/:id/sessions/:childId')
  @HttpCode(204)
  @RequirePermission('users.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Révoquer une session' })
  revokeSession(@Ctx() ctx: RequestContext, @ZParams(UserChildParam) p: { id: string; childId: string }): Promise<void> {
    return this.admin.revokeSession(ctx, p.id, p.childId);
  }

  @Delete('users/:id/devices/:childId')
  @HttpCode(204)
  @RequirePermission('users.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Révoquer un appareil (caisse, mobile)' })
  revokeDevice(@Ctx() ctx: RequestContext, @ZParams(UserChildParam) p: { id: string; childId: string }): Promise<void> {
    return this.admin.revokeDevice(ctx, p.id, p.childId);
  }

  @Get('permissions')
  @RequirePermission('users.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Catalogue des permissions', response: z.array(Access.Permission) })
  permissions(@Ctx() ctx: RequestContext): Promise<Access.Permission[]> {
    return this.admin.permissions(ctx);
  }

  @Get('roles')
  @RequirePermission('users.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Rôles (système et société) et leurs permissions', response: z.array(Access.Role) })
  roles(@Ctx() ctx: RequestContext): Promise<Access.Role[]> {
    return this.admin.roles(ctx);
  }

  @Post('roles')
  @RequirePermission('roles.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer un rôle (éventuellement copié d’un autre)', response: z.object({ id: z.uuid() }), status: 201 })
  createRole(@Ctx() ctx: RequestContext, @ZBody(Access.CreateRoleBody) body: Access.CreateRoleBody): Promise<{ id: string }> {
    return this.admin.createRole(ctx, body);
  }

  @Put('roles/:id/permissions')
  @RequirePermission('roles.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Définir les permissions d’un rôle de la société (motif obligatoire)', response: Access.Role })
  setPermissions(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Access.SetRolePermissionsBody) body: Access.SetRolePermissionsBody): Promise<Access.Role> {
    return this.admin.setRolePermissions(ctx, p.id, body);
  }
}
