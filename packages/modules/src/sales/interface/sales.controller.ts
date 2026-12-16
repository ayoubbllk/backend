import { Controller, Get, HttpCode, Patch, Post, Res } from '@nestjs/common';
import { IdParam, type Page, pageOf, Sales } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import type { FastifyReply } from 'fastify';
import { ApiSurface, Ctx, Doc, IfMatch, RequirePermission, RoutePriority, ZBody, ZParams, ZQuery } from '../../platform';
import { Customers } from '../application/customers';
import { OrderQueries } from '../application/order-queries';

function withEtag(reply: FastifyReply, customer: Sales.Customer): Sales.Customer {
  void reply.header('etag', `"${customer.version}"`);
  return customer;
}

@ApiSurface('ERP')
@Controller('erp/v1')
export class ErpSalesController {
  constructor(
    private readonly customers: Customers,
    private readonly orders: OrderQueries,
  ) {}

  @Get('customers')
  @RequirePermission('customers.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Clients (recherche, pagination par curseur)', response: pageOf(Sales.Customer) })
  listCustomers(@Ctx() ctx: RequestContext, @ZQuery(Sales.CustomerListQuery) query: Sales.CustomerListQuery): Promise<Page<Sales.Customer>> {
    return this.customers.list(ctx, query);
  }

  @Post('customers')
  @RequirePermission('customers.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer un client', response: Sales.Customer, status: 201 })
  async createCustomer(
    @Ctx() ctx: RequestContext,
    @ZBody(Sales.CreateCustomerBody) body: Sales.CreateCustomerBody,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Sales.Customer> {
    return withEtag(reply, await this.customers.create(ctx, body));
  }

  @Get('customers/:id')
  @RequirePermission('customers.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Fiche client (ETag = version)', response: Sales.Customer })
  async getCustomer(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) params: { id: string },
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Sales.Customer> {
    return withEtag(reply, await this.customers.get(ctx, params.id));
  }

  @Patch('customers/:id')
  @RequirePermission('customers.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Modifier une fiche client (If-Match obligatoire)', response: Sales.Customer })
  async updateCustomer(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) params: { id: string },
    @IfMatch() version: number,
    @ZBody(Sales.UpdateCustomerBody) body: Sales.UpdateCustomerBody,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Sales.Customer> {
    return withEtag(reply, await this.customers.update(ctx, params.id, version, body));
  }

  @Post('customers/:id/credit-limit')
  @HttpCode(200)
  @RequirePermission('customers.credit_manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Fixer le plafond de crédit (motif obligatoire, If-Match)', response: Sales.Customer })
  async setCreditLimit(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) params: { id: string },
    @IfMatch() version: number,
    @ZBody(Sales.SetCreditLimitBody) body: Sales.SetCreditLimitBody,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Sales.Customer> {
    return withEtag(reply, await this.customers.setCreditLimit(ctx, params.id, version, body));
  }

  @Get('customers/:id/balance')
  @RequirePermission('customers.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Encours et crédit disponible', response: Sales.CustomerBalance })
  balance(@Ctx() ctx: RequestContext, @ZParams(IdParam) params: { id: string }): Promise<Sales.CustomerBalance> {
    return this.customers.balance(ctx, params.id);
  }

  @Get('orders')
  @RequirePermission('sales.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Commandes, tous canaux (filtres, pagination par curseur)', response: pageOf(Sales.OrderSummary) })
  listOrders(@Ctx() ctx: RequestContext, @ZQuery(Sales.OrderListQuery) query: Sales.OrderListQuery): Promise<Page<Sales.OrderSummary>> {
    return this.orders.list(ctx, query);
  }

  @Get('dashboard')
  @RequirePermission('sales.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Indicateurs du tableau de bord (période, périmètre de l’utilisateur)', response: Sales.DashboardSummary })
  dashboard(@Ctx() ctx: RequestContext, @ZQuery(Sales.DashboardQuery) query: Sales.DashboardQuery): Promise<Sales.DashboardSummary> {
    return this.orders.dashboard(ctx, query);
  }
}
