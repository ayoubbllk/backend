/**
 * Frontières du monolithe modulaire, vérifiées en CI (dossier d'architecture,
 * « Règles de frontière ») : un module n'expose qu'un point d'entrée (index.ts),
 * les dépendances suivent le tableau des modules et ne forment aucun cycle, le
 * domaine reste du TypeScript pur.
 */
const MODULES = 'packages/modules/src';

/** Modules qu'un module n'a PAS le droit d'appeler (tableau « Appelle » du dossier). */
const FORBIDDEN_CALLS = {
  platform: ['identity', 'catalog', 'pricing', 'inventory', 'finance', 'sales', 'pos', 'ecommerce', 'reporting'],
  identity: ['catalog', 'pricing', 'inventory', 'finance', 'sales', 'pos', 'ecommerce', 'reporting'],
  catalog: ['identity', 'pricing', 'inventory', 'finance', 'sales', 'pos', 'ecommerce', 'reporting'],
  pricing: ['identity', 'inventory', 'finance', 'sales', 'pos', 'ecommerce', 'reporting'],
  inventory: ['identity', 'pricing', 'finance', 'sales', 'pos', 'ecommerce', 'reporting'],
  finance: ['identity', 'catalog', 'pricing', 'inventory', 'sales', 'pos', 'ecommerce', 'reporting'],
  sales: ['identity', 'pos', 'ecommerce', 'reporting'],
  pos: ['ecommerce', 'reporting'],
  ecommerce: ['identity', 'pos', 'finance', 'reporting'],
  reporting: ['identity', 'pos', 'ecommerce'],
  organization: ['identity', 'catalog', 'pricing', 'inventory', 'finance', 'sales', 'pos', 'ecommerce', 'reporting', 'audit'],
  audit: ['identity', 'organization', 'catalog', 'pricing', 'inventory', 'finance', 'sales', 'pos', 'ecommerce', 'reporting'],
  purchasing: ['identity', 'organization', 'pricing', 'sales', 'pos', 'ecommerce', 'reporting', 'audit', 'distribution'],
  // Distribution : livraison et vente terrain (mobile) passent par pricing, inventory, finance et sales,
  // comme la caisse ; jamais par la caisse elle-même.
  distribution: ['identity', 'organization', 'catalog', 'pos', 'ecommerce', 'reporting', 'audit', 'purchasing', 'hr', 'artisan'],
  hr: ['identity', 'organization', 'pricing', 'catalog', 'pos', 'ecommerce', 'reporting', 'audit', 'purchasing', 'sales', 'inventory'],
  notification: ['identity', 'organization', 'pricing', 'catalog', 'inventory', 'finance', 'pos', 'ecommerce', 'reporting', 'audit', 'purchasing', 'distribution', 'hr', 'sales', 'artisan', 'crm'],
  crm: ['identity', 'organization', 'pricing', 'catalog', 'inventory', 'finance', 'pos', 'ecommerce', 'reporting', 'audit', 'purchasing', 'distribution', 'hr', 'artisan'],
  // Artisans : appelle identity (rôle ARTISAN à la validation d'une candidature) et sales (fiche client).
  artisan: ['organization', 'pricing', 'catalog', 'inventory', 'finance', 'pos', 'ecommerce', 'reporting', 'audit', 'purchasing', 'distribution', 'hr'],
};

module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      comment: 'Aucun cycle : un module qui doit réagir à un autre sans en dépendre passe par un événement.',
      from: {},
      to: { circular: true },
    },
    {
      name: 'module-public-api-only',
      severity: 'error',
      comment: 'Un module importe un autre module uniquement par son index.ts (ses services publics et ses types).',
      from: { path: `^${MODULES}/([^/]+)/` },
      to: { path: `^${MODULES}/([^/]+)/.+`, pathNot: [`^${MODULES}/$1/`, `^${MODULES}/[^/]+/index\\.ts$`] },
    },
    ...Object.entries(FORBIDDEN_CALLS).map(([module, targets]) => ({
      name: `${module}-dependencies`,
      severity: 'error',
      comment: `Dépendances autorisées du module ${module} : voir le tableau des modules du dossier d'architecture.`,
      from: { path: `^${MODULES}/${module}/` },
      to: { path: `^${MODULES}/(${targets.join('|')})/` },
    })),
    {
      name: 'pure-domain',
      severity: 'error',
      comment: 'Le domaine est du TypeScript pur, testable sans base ni HTTP : aucun framework, aucune infrastructure.',
      from: { path: `^${MODULES}/[^/]+/domain/` },
      to: {
        path: ['node_modules/(@nestjs|kysely|pg|ioredis|bullmq|fastify|@fastify|zod)/', `^${MODULES}/[^/]+/(application|infrastructure|interface)/`],
      },
    },
    {
      name: 'application-not-interface',
      severity: 'error',
      comment: 'Les dépendances vont vers l’intérieur : un use case ne connaît pas ses controllers.',
      from: { path: `^${MODULES}/[^/]+/application/` },
      to: { path: `^${MODULES}/[^/]+/interface/` },
    },
    {
      name: 'kernel-is-leaf',
      severity: 'error',
      comment: 'Le noyau (Money, Quantity, ids, contexte) ne dépend d’aucun paquet du produit.',
      from: { path: '^packages/kernel/' },
      to: { path: '^(packages/(contracts|db|modules)|apps)/' },
    },
    {
      name: 'contracts-are-portable',
      severity: 'error',
      comment: 'Les contrats sont partagés avec l’ERP, la caisse, la boutique et le mobile : Zod seulement.',
      from: { path: '^packages/contracts/' },
      to: { path: ['^(packages/(kernel|db|modules)|apps)/', 'node_modules/'], pathNot: 'node_modules/zod/' },
    },
    {
      name: 'no-app-imports-from-packages',
      severity: 'error',
      from: { path: '^packages/' },
      to: { path: '^apps/' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(^|/)dist/|\\.test\\.ts$' },
    tsConfig: { fileName: 'tsconfig.base.json' },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: { exportsFields: ['exports'], conditionNames: ['import', 'require', 'node', 'default'] },
  },
};
