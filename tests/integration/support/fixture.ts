import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { pg } from '@erp/db';
import { Money } from '@erp/kernel';
import { PasswordHasher } from '@erp/modules/identity';
import { ApiConfigSchema, loadConfig } from '@erp/modules/platform';
import pino from 'pino';
import { v7 as uuidv7 } from 'uuid';
import { createApp } from '../../../apps/api/src/bootstrap';

const envFile = resolve(__dirname, '../../../.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

/** Compte propriétaire (BYPASSRLS) pour préparer les données : jamais utilisé par l'application. */
export const ADMIN_DATABASE_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://migrator:migrator_dev@127.0.0.1:55432/ecosystem_db';
export const PASSWORD = 'Mot-de-passe-de-test-2026';

export interface World {
  companyId: string;
  branchA: string;
  branchB: string;
  storeA: string;
  storeB: string;
  storeLocationA: string;
  variantId: string;
  productUnitId: string;
  terminalsA: string[];
  terminalB: string;
  drawersA: string[];
  customerId: string;
  users: { admin: string; cashierA: string; cashierB: string; manager: string };
  emails: { admin: string; cashierA: string; cashierB: string; manager: string };
  storeCodeA: string;
}

export interface TestContext {
  app: NestFastifyApplication;
  admin: pg.Pool;
  world: World;
  close(): Promise<void>;
}

/**
 * Construit une société isolée (code unique) : deux agences, deux magasins, un
 * article à 1 000,00 TTC, des postes de caisse avec session ouverte, un client à
 * crédit. Les tests tournent sur la vraie base et ne voient jamais la démo.
 */
export async function setupWorld(options: { stockA: number; terminalsA: number; creditLimit: string }): Promise<TestContext> {
  const config = loadConfig(ApiConfigSchema);
  const app = await createApp(config, pino({ level: 'silent' }));
  const admin = new pg.Pool({ connectionString: ADMIN_DATABASE_URL, max: 4 });
  const suffix = randomBytes(3).toString('hex').toUpperCase();
  const passwordHash = await app.get(PasswordHasher).hash(PASSWORD);
  const emails = {
    admin: `admin-${suffix}@test.local`.toLowerCase(),
    cashierA: `caisse-a-${suffix}@test.local`.toLowerCase(),
    cashierB: `caisse-b-${suffix}@test.local`.toLowerCase(),
    manager: `resp-${suffix}@test.local`.toLowerCase(),
  };

  const client = await admin.connect();
  let world: World;
  try {
    await client.query('BEGIN');
    const one = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) => (await client.query<T>(text, values)).rows[0]!;

    const adminUser = (await one<{ id: string }>(`INSERT INTO core.users (email, password_hash, status) VALUES ($1, $2, 'ACTIVE') RETURNING id`, [emails.admin, passwordHash])).id;
    await client.query(`SELECT set_config('app.user_id', $1, true)`, [adminUser]);
    const companyId = (await one<{ id: string }>(`SELECT core.bootstrap_company($1, $2) AS id`, [`T${suffix}`, `Société de test ${suffix}`])).id;
    await client.query(`SELECT set_config('app.company_id', $1, true), set_config('app.branch_ids', '*', true)`, [companyId]);
    const branchA = (await one<{ id: string }>(`SELECT core.create_branch($1, 'BA', 'Agence A', 16::smallint) AS id`, [companyId])).id;
    const branchB = (await one<{ id: string }>(`SELECT core.create_branch($1, 'BB', 'Agence B', 31::smallint) AS id`, [companyId])).id;
    const storeCodeA = `MA${suffix}`;
    const storeA = (await one<{ id: string }>(`SELECT core.create_store($1, $2, $3, 'Magasin A') AS id`, [companyId, branchA, storeCodeA])).id;
    const storeB = (await one<{ id: string }>(`SELECT core.create_store($1, $2, $3, 'Magasin B') AS id`, [companyId, branchB, `MB${suffix}`])).id;
    const storeLocationA = (await one<{ id: string }>(`SELECT default_location_id AS id FROM core.stores WHERE id = $1`, [storeA])).id;
    const storeLocationB = (await one<{ id: string }>(`SELECT default_location_id AS id FROM core.stores WHERE id = $1`, [storeB])).id;

    const user = async (email: string) => (await one<{ id: string }>(`INSERT INTO core.users (email, password_hash, status) VALUES ($1, $2, 'ACTIVE') RETURNING id`, [email, passwordHash])).id;
    const cashierA = await user(emails.cashierA);
    const cashierB = await user(emails.cashierB);
    const manager = await user(emails.manager);
    const assign = (userId: string, role: string, branch: string | null, store: string | null) =>
      client.query(
        `INSERT INTO core.user_role_assignments (user_id, role_id, company_id, branch_id, store_id, assigned_by)
         SELECT $1, id, $2, $3, $4, $5 FROM core.roles WHERE code = $6 AND company_id IS NULL`,
        [userId, companyId, branch, store, adminUser, role],
      );
    // L'administrateur reçoit ses droits d'un autre compte (aucune auto-attribution).
    await client.query(
      `INSERT INTO core.user_role_assignments (user_id, role_id, company_id, assigned_by)
       SELECT $1, id, $2, $3 FROM core.roles WHERE code = 'SUPER_ADMIN' AND company_id IS NULL`,
      [adminUser, companyId, manager],
    );
    await assign(cashierA, 'CASHIER', branchA, storeA);
    await assign(cashierB, 'CASHIER', branchB, storeB);
    await assign(manager, 'STORE_MANAGER', branchA, storeA);

    const tax = (await one<{ id: string }>(`INSERT INTO catalog.tax_rates (company_id, code, rate, valid_from) VALUES ($1, 'TVA19', 19, '2024-01-01') RETURNING id`, [companyId])).id;
    const unit = (await one<{ id: string }>(`SELECT id FROM catalog.units WHERE code = 'PCE'`)).id;
    const category = (await one<{ id: string }>(`INSERT INTO catalog.categories (company_id, slug, is_published) VALUES ($1, 'test', true) RETURNING id`, [companyId])).id;
    const product = (
      await one<{ id: string }>(
        `INSERT INTO catalog.products (company_id, category_id, tax_rate_id, base_unit_id, code, slug, status, is_published)
         VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', true) RETURNING id`,
        [companyId, category, tax, unit, `ART-${suffix}`, `article-${suffix.toLowerCase()}`],
      )
    ).id;
    await client.query(`INSERT INTO catalog.product_translations (product_id, locale, name) VALUES ($1, 'fr', 'Article de test')`, [product]);
    const variantId = (await one<{ id: string }>(`INSERT INTO catalog.product_variants (product_id, sku, is_default) VALUES ($1, $2, true) RETURNING id`, [product, `SKU-${suffix}`])).id;
    const productUnitId = (await one<{ id: string }>(`INSERT INTO catalog.product_units (variant_id, unit_id, factor) VALUES ($1, $2, 1) RETURNING id`, [variantId, unit])).id;
    await client.query(
      `INSERT INTO catalog.price_list_items (price_list_id, variant_id, min_qty, unit_price, validity)
       SELECT id, $2, 1, 1000.00, tstzrange('2024-01-01', NULL) FROM catalog.price_lists WHERE company_id = $1 AND code = 'PUBLIC_B2C'`,
      [companyId, variantId],
    );
    const supplier = (await one<{ id: string }>(`SELECT core.virtual_location($1, 'SUPPLIER') AS id`, [companyId])).id;
    if (options.stockA > 0) {
      await client.query(`SELECT inventory.move_stock($1, $2, NULL, $3, $4, $5, 'RECEIPT', 'OPENING', $1, $6, 600)`, [companyId, variantId, supplier, storeLocationA, options.stockA, adminUser]);
    }
    await client.query(`SELECT inventory.move_stock($1, $2, NULL, $3, $4, 10, 'RECEIPT', 'OPENING', $1, $5, 600)`, [companyId, variantId, supplier, storeLocationB, adminUser]);

    await client.query(`INSERT INTO finance.cash_accounts (company_id, branch_id, type, name) VALUES ($1, $2, 'SAFE', 'Coffre A'), ($1, $3, 'SAFE', 'Coffre B')`, [companyId, branchA, branchB]);
    const terminal = async (store: string, branch: string, code: string, cashier: string) => {
      const drawer = (await one<{ id: string }>(`INSERT INTO finance.cash_accounts (company_id, branch_id, type, name) VALUES ($1, $2, 'POS_DRAWER', $3) RETURNING id`, [companyId, branch, `Tiroir ${code}`])).id;
      const id = (await one<{ id: string }>(`INSERT INTO pos.pos_terminals (store_id, code, cash_account_id) VALUES ($1, $2, $3) RETURNING id`, [store, code, drawer])).id;
      await client.query(`INSERT INTO pos.pos_sessions (terminal_id, opened_by, opening_float) VALUES ($1, $2, 0)`, [id, cashier]);
      return { id, drawer };
    };
    const terminalsA: string[] = [];
    const drawersA: string[] = [];
    for (let i = 1; i <= options.terminalsA; i++) {
      const t = await terminal(storeA, branchA, `C${String(i).padStart(2, '0')}`, cashierA);
      terminalsA.push(t.id);
      drawersA.push(t.drawer);
    }
    const terminalB = (await terminal(storeB, branchB, 'C01', cashierB)).id;

    const customerId = (
      await one<{ id: string }>(
        `INSERT INTO sales.customers (company_id, code, type, display_name, credit_limit) VALUES ($1, 'CLI-T', 'BUSINESS', 'Client à crédit', $2) RETURNING id`,
        [companyId, options.creditLimit],
      )
    ).id;
    await client.query('COMMIT');
    world = {
      companyId, branchA, branchB, storeA, storeB, storeLocationA, variantId, productUnitId, terminalsA, terminalB, drawersA, customerId,
      users: { admin: adminUser, cashierA, cashierB, manager }, emails, storeCodeA,
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  return {
    app,
    admin,
    world,
    close: async () => {
      await app.close();
      await admin.end();
    },
  };
}

export async function login(app: NestFastifyApplication, surface: 'pos' | 'erp' | 'shop', email: string): Promise<string> {
  // Une adresse par compte : le plafond de connexions par IP (30/min) protège la production, pas la suite de tests.
  const octet = [...email].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 250, 7) + 1;
  const attempt = () =>
    app.inject({
      method: 'POST',
      url: `/${surface}/v1/auth/login`,
      remoteAddress: `10.0.${octet}.${(email.length % 250) + 1}`,
      payload: {
        identifier: email,
        password: PASSWORD,
        ...(surface === 'pos' ? { device: { uid: `TEST-DEVICE-${email}`, platform: 'POS', appVersion: '1.0.0' } } : {}),
      },
    });
  // 503 SERVICE_OVERLOADED (délestage sur une machine chargée) : réessayer comme le ferait un client.
  let response = await attempt();
  for (let i = 0; i < 5 && response.statusCode === 503; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    response = await attempt();
  }
  if (response.statusCode !== 200) throw new Error(`Connexion ${email} : ${response.statusCode} ${response.body}`);
  return (response.json() as { accessToken: string }).accessToken;
}

export function saleBody(world: World, terminalId: string, options: { quantity?: string; customerId?: string; paid?: boolean; expectedUnitPrice?: string } = {}) {
  const quantity = options.quantity ?? '1';
  const total = Money.of('1000.00').mul(quantity).round().toString();
  return {
    terminalId,
    ...(options.customerId ? { customerId: options.customerId } : {}),
    lines: [{ variantId: world.variantId, productUnitId: world.productUnitId, quantity, ...(options.expectedUnitPrice ? { expectedUnitPrice: options.expectedUnitPrice } : {}) }],
    payments: options.paid === false ? [] : [{ method: 'CASH', amount: total }],
  };
}

export const newKey = () => uuidv7();
