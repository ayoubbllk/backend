import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { newId, systemContext } from '@erp/kernel';
import { Credentials } from '@erp/modules/identity';
import { ApiConfigSchema, loadConfig } from '@erp/modules/platform';
import { API_VERSION } from './app.module';
import { createApp } from './bootstrap';
import { createLogger } from './logging';
import { buildOpenApi } from './openapi';

/**
 * Commandes d'exploitation :
 *   cli set-password <email|téléphone>   (mot de passe lu sur l'entrée standard, jamais en argument)
 *   cli set-pin <email|téléphone>        (PIN caissier / responsable)
 *   cli openapi <fichier>                (contrat OpenAPI pour la génération du SDK)
 */
async function readSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8').trim();
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const value = await rl.question(prompt);
  rl.close();
  return value.trim();
}

async function main(): Promise<void> {
  const [command, argument] = process.argv.slice(2);
  if (!command || !argument) {
    throw new Error('Usage : cli <set-password|set-pin|openapi> <identifiant|fichier>');
  }
  const config = loadConfig(ApiConfigSchema);
  const logger = createLogger('warn', false);
  const app = await createApp(config, logger);
  try {
    const ctx = systemContext(`cli:${command}`, { requestId: newId(), traceId: newId().replace(/-/g, '') });
    switch (command) {
      case 'set-password': {
        const userId = await app.get(Credentials).setPassword(ctx, argument, await readSecret('Nouveau mot de passe : '));
        process.stdout.write(`Mot de passe défini pour ${userId}\n`);
        break;
      }
      case 'set-pin': {
        const userId = await app.get(Credentials).setPin(ctx, argument, await readSecret('PIN : '));
        process.stdout.write(`PIN défini pour ${userId}\n`);
        break;
      }
      case 'openapi': {
        const document = buildOpenApi(app.get(DiscoveryService), app.get(MetadataScanner), app.get(Reflector), API_VERSION);
        writeFileSync(argument, `${JSON.stringify(document, null, 2)}\n`);
        process.stdout.write(`Contrat écrit dans ${argument}\n`);
        break;
      }
      default:
        throw new Error(`Commande inconnue : ${command}`);
    }
  } finally {
    await app.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
