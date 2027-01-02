import { Controller, Delete, Get, HttpCode, Patch, Post, Res } from '@nestjs/common';
import { Catalog, IdParam, type Page, pageOf } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, IfMatch, RequirePermission, RoutePriority, ZBody, ZParams, ZQuery } from '../../platform';
import { CatalogAdmin } from '../application/catalog-admin';

const Created = z.object({ id: z.uuid() });

function withEtag(reply: FastifyReply, product: Catalog.ProductDetail): Catalog.ProductDetail {
  void reply.header('etag', `"${product.version}"`);
  return product;
}

/** Administration du catalogue : produits, variantes, conditionnements, codes-barres, catégories, marques, unités, TVA. */
@ApiSurface('ERP')
@Controller('erp/v1/catalog')
export class ErpCatalogAdminController {
  constructor(private readonly admin: CatalogAdmin) {}

  @Get('products')
  @RequirePermission('catalog.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Produits (recherche par nom, code, SKU ou code-barres)', response: pageOf(Catalog.ProductSummary) })
  products(@Ctx() ctx: RequestContext, @ZQuery(Catalog.ProductListQuery) q: Catalog.ProductListQuery): Promise<Page<Catalog.ProductSummary>> {
    return this.admin.listProducts(ctx, q);
  }

  @Post('products')
  @RequirePermission('catalog.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer un produit avec sa variante par défaut et son unité de base', response: Catalog.ProductDetail, status: 201 })
  async create(@Ctx() ctx: RequestContext, @ZBody(Catalog.CreateProductBody) body: Catalog.CreateProductBody, @Res({ passthrough: true }) reply: FastifyReply) {
    return withEtag(reply, await this.admin.createProduct(ctx, body));
  }

  @Get('products/:id')
  @RequirePermission('catalog.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Fiche produit : traductions, variantes, conditionnements, codes-barres (ETag = version)', response: Catalog.ProductDetail })
  async product(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @Res({ passthrough: true }) reply: FastifyReply) {
    return withEtag(reply, await this.admin.getProduct(ctx, p.id));
  }

  @Patch('products/:id')
  @RequirePermission('catalog.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Modifier une fiche produit (If-Match obligatoire)', response: Catalog.ProductDetail })
  async update(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) p: { id: string },
    @IfMatch() version: number,
    @ZBody(Catalog.UpdateProductBody) body: Catalog.UpdateProductBody,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return withEtag(reply, await this.admin.updateProduct(ctx, p.id, version, body));
  }

  @Post('products/:id/publication')
  @HttpCode(200)
  @RequirePermission('catalog.publish')
  @RoutePriority('P2')
  @Doc({ summary: 'Publier ou retirer le produit de la boutique et de l’application', response: Catalog.ProductDetail })
  publish(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Catalog.PublishBody) body: Catalog.PublishBody): Promise<Catalog.ProductDetail> {
    return this.admin.publish(ctx, p.id, body.published);
  }

  @Delete('products/:id')
  @HttpCode(204)
  @RequirePermission('catalog.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Supprimer un produit créé par erreur (refusé s’il a déjà servi : stock, commandes, achats)' })
  deleteProduct(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<void> {
    return this.admin.deleteProduct(ctx, p.id);
  }

  @Post('products/:id/variants')
  @RequirePermission('catalog.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Ajouter une variante (taille, format, couleur…)', response: Catalog.ProductDetail, status: 201 })
  addVariant(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Catalog.CreateVariantBody) body: Catalog.CreateVariantBody): Promise<Catalog.ProductDetail> {
    return this.admin.addVariant(ctx, p.id, body);
  }

  @Patch('variants/:id')
  @RequirePermission('catalog.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Modifier une variante (attributs, poids, statut)', response: Catalog.ProductDetail })
  updateVariant(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Catalog.UpdateVariantBody) body: Catalog.UpdateVariantBody): Promise<Catalog.ProductDetail> {
    return this.admin.updateVariant(ctx, p.id, body);
  }

  @Post('variants/:id/units')
  @RequirePermission('catalog.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Ajouter un conditionnement (facteur vers l’unité de base)', response: Catalog.ProductDetail, status: 201 })
  addUnit(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Catalog.AddProductUnitBody) body: Catalog.AddProductUnitBody): Promise<Catalog.ProductDetail> {
    return this.admin.addUnit(ctx, p.id, body);
  }

  @Post('variants/:id/barcodes')
  @RequirePermission('catalog.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Ajouter un code-barres (unique dans toute la base)', response: Catalog.ProductDetail, status: 201 })
  addBarcode(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Catalog.AddBarcodeBody) body: Catalog.AddBarcodeBody): Promise<Catalog.ProductDetail> {
    return this.admin.addBarcode(ctx, p.id, body);
  }

  @Delete('variants/:id/barcodes/:childId')
  @RequirePermission('catalog.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Retirer un code-barres', response: Catalog.ProductDetail })
  removeBarcode(@Ctx() ctx: RequestContext, @ZParams(Catalog.VariantChildParam) p: { id: string; childId: string }): Promise<Catalog.ProductDetail> {
    return this.admin.removeBarcode(ctx, p.id, p.childId);
  }

  @Get('categories')
  @RequirePermission('catalog.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Catégories (FR/AR)', response: z.array(Catalog.Category) })
  categories(@Ctx() ctx: RequestContext): Promise<Catalog.Category[]> {
    return this.admin.categories(ctx);
  }

  @Post('categories')
  @RequirePermission('catalog.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer une catégorie', response: Created, status: 201 })
  createCategory(@Ctx() ctx: RequestContext, @ZBody(Catalog.CreateCategoryBody) body: Catalog.CreateCategoryBody): Promise<{ id: string }> {
    return this.admin.createCategory(ctx, body);
  }

  @Patch('categories/:id')
  @HttpCode(204)
  @RequirePermission('catalog.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Modifier une catégorie' })
  updateCategory(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Catalog.UpdateCategoryBody) body: Catalog.UpdateCategoryBody): Promise<void> {
    return this.admin.updateCategory(ctx, p.id, body);
  }

  @Get('brands')
  @RequirePermission('catalog.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Marques', response: z.array(Catalog.Brand) })
  brands(@Ctx() ctx: RequestContext): Promise<Catalog.Brand[]> {
    return this.admin.brands(ctx);
  }

  @Post('brands')
  @RequirePermission('catalog.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer une marque', response: Created, status: 201 })
  createBrand(@Ctx() ctx: RequestContext, @ZBody(Catalog.CreateBrandBody) body: Catalog.CreateBrandBody): Promise<{ id: string }> {
    return this.admin.createBrand(ctx, body);
  }

  @Get('units')
  @RequirePermission('catalog.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Unités de mesure', response: z.array(Catalog.Unit) })
  units(@Ctx() ctx: RequestContext): Promise<Catalog.Unit[]> {
    return this.admin.units(ctx);
  }

  @Post('units')
  @RequirePermission('catalog.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Ajouter une unité (Palette, Rouleau, Bidon…)', response: Created, status: 201 })
  createUnit(@Ctx() ctx: RequestContext, @ZBody(Catalog.CreateUnitBody) body: Catalog.CreateUnitBody): Promise<{ id: string }> {
    return this.admin.createUnit(ctx, body);
  }

  @Patch('units/:id')
  @HttpCode(204)
  @RequirePermission('catalog.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Renommer une unité' })
  updateUnit(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Catalog.UpdateUnitBody) body: Catalog.UpdateUnitBody): Promise<void> {
    return this.admin.updateUnit(ctx, p.id, body);
  }

  @Delete('units/:id')
  @HttpCode(204)
  @RequirePermission('catalog.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Supprimer une unité non utilisée' })
  deleteUnit(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<void> {
    return this.admin.deleteUnit(ctx, p.id);
  }

  @Get('tax-rates')
  @RequirePermission('catalog.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Taux de TVA datés', response: z.array(Catalog.TaxRate) })
  taxRates(@Ctx() ctx: RequestContext): Promise<Catalog.TaxRate[]> {
    return this.admin.taxRates(ctx);
  }

  @Post('tax-rates')
  @RequirePermission('prices.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Nouveau taux (clôt la période précédente du même code, motif obligatoire)', response: Created, status: 201 })
  createTaxRate(@Ctx() ctx: RequestContext, @ZBody(Catalog.CreateTaxRateBody) body: Catalog.CreateTaxRateBody): Promise<{ id: string }> {
    return this.admin.createTaxRate(ctx, body);
  }
}
