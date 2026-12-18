import { Controller, Get, Res } from '@nestjs/common';
import { Reporting } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, RequirePermission, RoutePriority, ZQuery } from '../../platform';
import { rotationCsv, routesCsv, salesCsv, stockCsv } from '../application/csv';
import { Home } from '../application/home';
import { Reports } from '../application/reports';

const CsvFile = z.string().describe('Fichier CSV : séparateur « ; », virgule décimale, UTF-8 avec BOM');

function csv(reply: FastifyReply, name: string, body: string): string {
  void reply.header('content-type', 'text/csv; charset=utf-8');
  void reply.header('content-disposition', `attachment; filename="${name}-${new Date().toISOString().slice(0, 10)}.csv"`);
  void reply.header('cache-control', 'no-store');
  return body;
}

/** Pilotage (lot M) : tableau de bord par profil, rapports et exports CSV. */
@ApiSurface('ERP')
@Controller('erp/v1')
export class ReportingController {
  constructor(
    private readonly homePage: Home,
    private readonly reports: Reports,
  ) {}

  @Get('home')
  @RoutePriority('P2')
  @Doc({ summary: 'Tableau de bord du compte connecté : indicateurs et travail en attente selon ses droits', response: Reporting.Home })
  home(@Ctx() ctx: RequestContext): Promise<Reporting.Home> {
    return this.homePage.get(ctx);
  }

  @Get('reports/sales')
  @RequirePermission('reports.read')
  @RoutePriority('P4')
  @Doc({ summary: 'Ventes HT et marge par jour, canal, agence, magasin, catégorie, produit ou vendeur ; comparaison à la période précédente', response: Reporting.SalesReport })
  sales(@Ctx() ctx: RequestContext, @ZQuery(Reporting.SalesReportQuery) q: Reporting.SalesReportQuery): Promise<Reporting.SalesReport> {
    return this.reports.sales(ctx, q);
  }

  @Get('reports/stock')
  @RequirePermission('reports.read')
  @RoutePriority('P4')
  @Doc({ summary: 'Valorisation du stock au CMUP, actuelle ou à une date, par emplacement, catégorie ou article', response: Reporting.StockValuation })
  stock(@Ctx() ctx: RequestContext, @ZQuery(Reporting.StockValuationQuery) q: Reporting.StockValuationQuery): Promise<Reporting.StockValuation> {
    return this.reports.stock(ctx, q);
  }

  @Get('reports/rotation')
  @RequirePermission('reports.read')
  @RoutePriority('P4')
  @Doc({ summary: 'Rotation du stock, articles dormants, jours de couverture', response: Reporting.RotationReport })
  rotation(@Ctx() ctx: RequestContext, @ZQuery(Reporting.RotationQuery) q: Reporting.RotationQuery): Promise<Reporting.RotationReport> {
    return this.reports.rotation(ctx, q);
  }

  @Get('reports/routes')
  @RequirePermission('reports.read')
  @RoutePriority('P4')
  @Doc({ summary: 'Performance des tournées par distributeur : arrêts, ventes, espèces, écarts', response: Reporting.RouteReport })
  routes(@Ctx() ctx: RequestContext, @ZQuery(Reporting.RouteReportQuery) q: Reporting.RouteReportQuery): Promise<Reporting.RouteReport> {
    return this.reports.routes(ctx, q);
  }

  @Get('reports/sales/export')
  @RequirePermission('reports.export')
  @RoutePriority('P4')
  @Doc({ summary: 'Export CSV du rapport des ventes', response: CsvFile })
  async salesExport(@Ctx() ctx: RequestContext, @ZQuery(Reporting.SalesReportQuery) q: Reporting.SalesReportQuery, @Res({ passthrough: true }) reply: FastifyReply) {
    return csv(reply, `ventes-${q.groupBy}`, salesCsv(await this.reports.sales(ctx, q)));
  }

  @Get('reports/stock/export')
  @RequirePermission('reports.export')
  @RoutePriority('P4')
  @Doc({ summary: 'Export CSV de la valorisation du stock', response: CsvFile })
  async stockExport(@Ctx() ctx: RequestContext, @ZQuery(Reporting.StockValuationQuery) q: Reporting.StockValuationQuery, @Res({ passthrough: true }) reply: FastifyReply) {
    return csv(reply, `stock-${q.groupBy}`, stockCsv(await this.reports.stock(ctx, q)));
  }

  @Get('reports/rotation/export')
  @RequirePermission('reports.export')
  @RoutePriority('P4')
  @Doc({ summary: 'Export CSV de la rotation du stock', response: CsvFile })
  async rotationExport(@Ctx() ctx: RequestContext, @ZQuery(Reporting.RotationQuery) q: Reporting.RotationQuery, @Res({ passthrough: true }) reply: FastifyReply) {
    return csv(reply, `rotation-${q.view}`, rotationCsv(await this.reports.rotation(ctx, q)));
  }

  @Get('reports/routes/export')
  @RequirePermission('reports.export')
  @RoutePriority('P4')
  @Doc({ summary: 'Export CSV de la performance des tournées', response: CsvFile })
  async routesExport(@Ctx() ctx: RequestContext, @ZQuery(Reporting.RouteReportQuery) q: Reporting.RouteReportQuery, @Res({ passthrough: true }) reply: FastifyReply) {
    return csv(reply, 'tournees', routesCsv(await this.reports.routes(ctx, q)));
  }
}
