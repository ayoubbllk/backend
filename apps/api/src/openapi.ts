import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import type { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { ProblemDetails } from '@erp/contracts';
import { PERMISSION_KEY, PRIORITY_KEY, PUBLIC_KEY, ROUTE_DOC_KEY, type RouteDoc, SURFACE_KEY } from '@erp/modules/platform';
import { z } from 'zod';

type JsonSchema = Record<string, unknown>;

function toSchema(schema: z.ZodType): JsonSchema {
  const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as JsonSchema;
  delete json.$schema;
  return json;
}

function parametersFrom(schema: z.ZodType | undefined, location: 'query' | 'path'): JsonSchema[] {
  if (!schema) return [];
  const json = toSchema(schema);
  const properties = (json.properties ?? {}) as Record<string, JsonSchema>;
  const required = new Set((json.required as string[] | undefined) ?? []);
  return Object.entries(properties).map(([name, property]) => ({
    name,
    in: location,
    required: location === 'path' || required.has(name),
    schema: property,
  }));
}

const METHODS: Partial<Record<RequestMethod, string>> = {
  [RequestMethod.GET]: 'get',
  [RequestMethod.POST]: 'post',
  [RequestMethod.PUT]: 'put',
  [RequestMethod.PATCH]: 'patch',
  [RequestMethod.DELETE]: 'delete',
};

/**
 * Contrat OpenAPI 3.1 généré depuis le code : les schémas Zod qui valident les
 * entrées sont ceux qui documentent l'API. Il produit le SDK TypeScript partagé
 * par l'ERP, la caisse, la boutique et le mobile.
 */
export function buildOpenApi(discovery: DiscoveryService, scanner: MetadataScanner, reflector: Reflector, version: string): JsonSchema {
  const paths: Record<string, Record<string, JsonSchema>> = {};
  const problem = { 'application/problem+json': { schema: toSchema(ProblemDetails) } };

  for (const wrapper of discovery.getControllers()) {
    const instance: unknown = wrapper.instance;
    const metatype = wrapper.metatype;
    if (!instance || !metatype) continue;
    const controllerPath = String(Reflect.getMetadata(PATH_METADATA, metatype) ?? '');
    const prototype = Object.getPrototypeOf(instance) as object;

    for (const methodName of scanner.getAllMethodNames(prototype)) {
      const handler = (prototype as Record<string, unknown>)[methodName] as object;
      const requestMethod = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
      const routePath = Reflect.getMetadata(PATH_METADATA, handler) as string | undefined;
      const httpMethod = requestMethod !== undefined ? METHODS[requestMethod] : undefined;
      if (!httpMethod || routePath === undefined) continue;

      const doc = (Reflect.getMetadata(ROUTE_DOC_KEY, handler) as RouteDoc | undefined) ?? {};
      const targets = [handler as never, metatype as never];
      const isPublic = reflector.getAllAndOverride<boolean>(PUBLIC_KEY, targets);
      const required = reflector.getAllAndOverride<string | readonly string[] | undefined>(PERMISSION_KEY, targets);
      const permission = typeof required === 'string' ? required : required?.join(' | ');
      const surface = reflector.getAllAndOverride<string | undefined>(SURFACE_KEY, targets) ?? 'SYSTEM';
      const priority = reflector.getAllAndOverride<string | undefined>(PRIORITY_KEY, targets) ?? 'P2';

      const fullPath = `/${[controllerPath, routePath].filter(Boolean).join('/')}`.replace(/\/+/g, '/').replace(/(.)\/$/, '$1').replace(/:(\w+)/g, '{$1}');
      const status = String(doc.status ?? (httpMethod === 'post' ? 201 : 200));
      const headers: JsonSchema[] = [];
      if (doc.idempotent) headers.push({ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } });
      if (doc.ifMatch) headers.push({ name: 'If-Match', in: 'header', required: true, schema: { type: 'string' } });

      paths[fullPath] ??= {};
      paths[fullPath][httpMethod] = {
        operationId: `${metatype.name}_${methodName}`,
        tags: [surface],
        ...(doc.summary ? { summary: doc.summary } : {}),
        ...(permission ? { description: `Permission : \`${permission}\` · priorité ${priority}` } : { description: `Priorité ${priority}` }),
        ...(isPublic ? { security: [] } : {}),
        parameters: [...parametersFrom(doc.params, 'path'), ...parametersFrom(doc.query, 'query'), ...headers],
        ...(doc.body ? { requestBody: { required: true, content: { 'application/json': { schema: toSchema(doc.body) } } } } : {}),
        responses: {
          [status]: doc.response ? { description: 'Succès', content: { 'application/json': { schema: toSchema(doc.response) } } } : { description: 'Succès' },
          default: { description: 'Erreur (RFC 9457)', content: problem },
        },
      };
    }
  }

  return {
    openapi: '3.1.0',
    info: { title: 'ERP multi-agences — API', version },
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    security: [{ bearer: [] }],
    paths: Object.fromEntries(Object.entries(paths).sort(([a], [b]) => a.localeCompare(b))),
  };
}
