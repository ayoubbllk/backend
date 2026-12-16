import { Controller, Get, HttpCode, Patch, Post, Put } from '@nestjs/common';
import { IdParam, Organization } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, RequirePermission, RoutePriority, ZBody, ZParams } from '../../platform';
import { OrganizationService } from '../application/organization-service';

/** Paramétrage de l'organisation : société, agences, sites, départements, numérotation, paramètres. */
@ApiSurface('ERP')
@Controller('erp/v1')
export class OrganizationController {
  constructor(private readonly org: OrganizationService) {}

  @Get('company')
  @RequirePermission('users.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Société active (identité légale)', response: Organization.Company })
  company(@Ctx() ctx: RequestContext): Promise<Organization.Company> {
    return this.org.company(ctx);
  }

  @Patch('company')
  @RequirePermission('org.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Modifier l’identité légale de la société', response: Organization.Company })
  updateCompany(@Ctx() ctx: RequestContext, @ZBody(Organization.UpdateCompanyBody) body: Organization.UpdateCompanyBody): Promise<Organization.Company> {
    return this.org.updateCompany(ctx, body);
  }

  @Get('branches')
  @RoutePriority('P2')
  @Doc({ summary: 'Agences du périmètre', response: z.array(Organization.Branch) })
  branches(@Ctx() ctx: RequestContext): Promise<Organization.Branch[]> {
    return this.org.branches(ctx);
  }

  @Post('branches')
  @RequirePermission('org.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer une agence (emplacement de transit créé avec elle)', response: Organization.Branch, status: 201 })
  createBranch(@Ctx() ctx: RequestContext, @ZBody(Organization.CreateBranchBody) body: Organization.CreateBranchBody): Promise<Organization.Branch> {
    return this.org.createBranch(ctx, body);
  }

  @Patch('branches/:id')
  @HttpCode(204)
  @RequirePermission('org.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Modifier une agence' })
  updateBranch(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Organization.UpdateBranchBody) body: Organization.UpdateBranchBody): Promise<void> {
    return this.org.updateBranch(ctx, p.id, body);
  }

  @Get('sites')
  @RoutePriority('P2')
  @Doc({ summary: 'Magasins et entrepôts du périmètre', response: z.array(Organization.Site) })
  sites(@Ctx() ctx: RequestContext): Promise<Organization.Site[]> {
    return this.org.sites(ctx);
  }

  @Post('sites')
  @RequirePermission('org.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer un magasin ou un entrepôt (emplacements de stock créés avec lui)', response: z.object({ id: z.uuid() }), status: 201 })
  createSite(@Ctx() ctx: RequestContext, @ZBody(Organization.CreateSiteBody) body: Organization.CreateSiteBody): Promise<{ id: string }> {
    return this.org.createSite(ctx, body);
  }

  @Patch('stores/:id')
  @HttpCode(204)
  @RequirePermission('org.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Modifier un magasin' })
  updateStore(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Organization.UpdateSiteBody) body: Organization.UpdateSiteBody): Promise<void> {
    return this.org.updateSite(ctx, 'STORE', p.id, body);
  }

  @Patch('warehouses/:id')
  @HttpCode(204)
  @RequirePermission('org.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Modifier un entrepôt' })
  updateWarehouse(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Organization.UpdateSiteBody) body: Organization.UpdateSiteBody): Promise<void> {
    return this.org.updateSite(ctx, 'WAREHOUSE', p.id, body);
  }

  @Get('departments')
  @RoutePriority('P2')
  @Doc({ summary: 'Départements', response: z.array(Organization.Department) })
  departments(@Ctx() ctx: RequestContext): Promise<Organization.Department[]> {
    return this.org.departments(ctx);
  }

  @Post('departments')
  @RequirePermission('org.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer un département', response: z.object({ id: z.uuid() }), status: 201 })
  createDepartment(@Ctx() ctx: RequestContext, @ZBody(Organization.CreateDepartmentBody) body: Organization.CreateDepartmentBody): Promise<{ id: string }> {
    return this.org.createDepartment(ctx, body);
  }

  @Get('document-sequences')
  @RequirePermission('settings.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Séries de numérotation légale (sans trous)', response: z.array(Organization.DocumentSequence) })
  sequences(@Ctx() ctx: RequestContext): Promise<Organization.DocumentSequence[]> {
    return this.org.sequences(ctx);
  }

  @Get('settings')
  @RequirePermission('settings.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Paramètres de la société', response: z.array(Organization.Setting) })
  settings(@Ctx() ctx: RequestContext): Promise<Organization.Setting[]> {
    return this.org.settings(ctx);
  }

  @Put('settings/:key')
  @RequirePermission('settings.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Définir un paramètre (audité)', response: Organization.Setting })
  putSetting(@Ctx() ctx: RequestContext, @ZParams(Organization.SettingKeyParam) p: { key: string }, @ZBody(Organization.PutSettingBody) body: { value?: unknown }): Promise<Organization.Setting> {
    return this.org.putSetting(ctx, p.key, body.value ?? null);
  }
}
