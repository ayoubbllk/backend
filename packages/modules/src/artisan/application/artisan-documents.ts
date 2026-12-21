import { createHash } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Injectable } from '@nestjs/common';
import type { Artisan } from '@erp/contracts';
import { AppError, newId, type RequestContext, requireUserId } from '@erp/kernel';
import type { DB } from '@erp/db';
import { sql, type Transaction } from 'kysely';
import { notFound, UnitOfWork } from '../../platform';

type Db = Transaction<DB>;

/** Fichiers acceptés : photo (JPEG, PNG) ou PDF, 8 Mo au plus. */
export const DOCUMENT_MAX_BYTES = 8 * 1024 * 1024;
export const DOCUMENT_MIME_TYPES = ['image/jpeg', 'image/png', 'application/pdf'] as const;
const EXTENSION: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'application/pdf': 'pdf' };
/** Au plus deux pièces vivantes par type (recto et verso d'une carte). */
const MAX_PER_TYPE = 2;

/** Dossier des fichiers (disque du serveur). Plus tard : stockage objet, même clé. */
function storageRoot(): string {
  return resolve(process.env.FILE_STORAGE_DIR ?? join(process.cwd(), 'storage'));
}

/** Vérifie le contenu réel du fichier, pas seulement l'en-tête Content-Type annoncé. */
function sniff(buffer: Buffer): string | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  return null;
}

interface DocumentRow {
  id: string;
  type: string;
  status: string;
  mime: string;
  side: string | null;
  size_bytes: string | number;
  created_at: Date;
}

const toView = (d: DocumentRow): Artisan.ArtisanDocument => ({
  id: d.id,
  type: d.type as Artisan.ArtisanDocumentType,
  status: d.status as Artisan.ArtisanDocumentStatus,
  mime: d.mime,
  side: (d.side ?? null) as Artisan.ArtisanDocumentSide | null,
  sizeBytes: Number(d.size_bytes),
  createdAt: new Date(d.created_at).toISOString(),
});

/**
 * Justificatifs de la demande « Devenir artisan ».
 *
 * L'artisan les envoie depuis l'application (pièce d'identité obligatoire,
 * carte d'artisan et autres pièces facultatives) ; l'ERP les ouvre, les accepte
 * ou les refuse. La vérification du profil exige une pièce d'identité acceptée.
 */
@Injectable()
export class ArtisanDocuments {
  constructor(private readonly uow: UnitOfWork) {}

  // ---------------------------------------------------------------- application

  async upload(ctx: RequestContext, type: Artisan.ArtisanDocumentType, mime: string, file: Buffer, side?: Artisan.ArtisanDocumentSide): Promise<Artisan.ArtisanDocument> {
    const userId = requireUserId(ctx);
    if (!file.length) throw new AppError('VALIDATION_FAILED', 'Fichier vide');
    if (file.length > DOCUMENT_MAX_BYTES) throw new AppError('PAYLOAD_TOO_LARGE', 'Fichier trop lourd (8 Mo au plus)');
    const real = sniff(file);
    if (!real || real !== mime) throw new AppError('VALIDATION_FAILED', 'Photo (JPEG, PNG) ou PDF uniquement');

    const id = newId();
    const key = `artisan-documents/${ctx.companyId}/${id}.${EXTENSION[real]}`;
    const path = join(storageRoot(), key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, file);
    try {
      await this.uow.run(ctx, { reason: `Justificatif artisan envoyé (${type})` }, async (tx) => {
        const profile = await this.ownProfile(tx.db, userId);
        if (profile.status !== 'PENDING' && profile.status !== 'REJECTED') {
          throw new AppError('BUSINESS_RULE_VIOLATED', 'Demande déjà validée : justificatifs fermés');
        }
        const alive = await sql<{ n: number }>`
          SELECT count(*)::int AS n FROM artisan.artisan_documents
          WHERE artisan_id = ${profile.id}::uuid AND type = ${type} AND status IN ('PENDING', 'ACCEPTED')`.execute(tx.db);
        if (alive.rows[0]!.n >= MAX_PER_TYPE) {
          throw new AppError('BUSINESS_RULE_VIOLATED', 'Deux fichiers au plus par type : supprimez-en un d’abord');
        }
        if (side) {
          const same = await sql<{ n: number }>`
            SELECT count(*)::int AS n FROM artisan.artisan_documents
            WHERE artisan_id = ${profile.id}::uuid AND type = ${type} AND side = ${side} AND status IN ('PENDING', 'ACCEPTED')`.execute(tx.db);
          if (same.rows[0]!.n > 0) {
            throw new AppError('BUSINESS_RULE_VIOLATED', side === 'FRONT' ? 'Recto déjà envoyé : supprimez-le d’abord' : 'Verso déjà envoyé : supprimez-le d’abord');
          }
        }
        const attachmentId = newId();
        await sql`
          INSERT INTO core.attachments (id, company_id, owner_type, owner_id, s3_key, mime, size_bytes, checksum_sha256, is_private)
          VALUES (${attachmentId}::uuid, ${ctx.companyId}::uuid, 'artisan_document', ${id}::uuid, ${key}, ${real}, ${file.length},
                  ${createHash('sha256').update(file).digest('hex')}, true)`.execute(tx.db);
        await sql`
          INSERT INTO artisan.artisan_documents (id, artisan_id, type, attachment_id, status, side)
          VALUES (${id}::uuid, ${profile.id}::uuid, ${type}, ${attachmentId}::uuid, 'PENDING', ${side ?? null})`.execute(tx.db);
      });
    } catch (error) {
      await unlink(path).catch(() => undefined);
      throw error;
    }
    return this.uow.read(ctx, async (db) => toView(await this.row(db, id)));
  }

  mine(ctx: RequestContext): Promise<Artisan.ArtisanDocument[]> {
    const userId = requireUserId(ctx);
    return this.uow.read(ctx, async (db) => {
      const profile = await this.ownProfile(db, userId);
      return (await this.rows(db, profile.id)).map(toView);
    });
  }

  /** L'artisan retire un fichier pas encore contrôlé (mauvaise photo…). */
  async remove(ctx: RequestContext, documentId: string): Promise<void> {
    const userId = requireUserId(ctx);
    const key = await this.uow.run(ctx, { reason: 'Justificatif artisan retiré' }, async (tx) => {
      const profile = await this.ownProfile(tx.db, userId);
      const doc = (
        await sql<{ status: string; attachment_id: string; s3_key: string }>`
          SELECT d.status, d.attachment_id, a.s3_key FROM artisan.artisan_documents d
          JOIN core.attachments a ON a.id = d.attachment_id
          WHERE d.id = ${documentId}::uuid AND d.artisan_id = ${profile.id}::uuid FOR UPDATE OF d`.execute(tx.db)
      ).rows[0];
      if (!doc) throw notFound('artisan_document');
      if (doc.status === 'ACCEPTED') throw new AppError('BUSINESS_RULE_VIOLATED', 'Pièce déjà acceptée : elle ne peut plus être retirée');
      await sql`DELETE FROM artisan.artisan_documents WHERE id = ${documentId}::uuid`.execute(tx.db);
      await sql`DELETE FROM core.attachments WHERE id = ${doc.attachment_id}::uuid`.execute(tx.db);
      return doc.s3_key;
    });
    await unlink(join(storageRoot(), key)).catch(() => undefined);
  }

  // ------------------------------------------------------------------------ ERP

  list(ctx: RequestContext, artisanId: string): Promise<Artisan.ArtisanDocument[]> {
    return this.uow.read(ctx, async (db) => {
      await this.erpProfile(db, ctx, artisanId);
      return (await this.rows(db, artisanId)).map(toView);
    });
  }

  async file(ctx: RequestContext, artisanId: string, documentId: string): Promise<{ mime: string; content: Buffer }> {
    const found = await this.uow.read(ctx, async (db) => {
      await this.erpProfile(db, ctx, artisanId);
      return (
        await sql<{ mime: string; s3_key: string }>`
          SELECT a.mime, a.s3_key FROM artisan.artisan_documents d JOIN core.attachments a ON a.id = d.attachment_id
          WHERE d.id = ${documentId}::uuid AND d.artisan_id = ${artisanId}::uuid`.execute(db)
      ).rows[0];
    });
    if (!found) throw notFound('artisan_document');
    const content = await readFile(join(storageRoot(), found.s3_key)).catch(() => {
      throw new AppError('NOT_FOUND', 'Fichier introuvable sur le serveur', { entity: 'artisan_document_file' });
    });
    return { mime: found.mime, content };
  }

  /** Accepter ou refuser une pièce (motif tracé dans l'audit ; refus : l'artisan en renvoie une autre). */
  review(ctx: RequestContext, artisanId: string, documentId: string, decision: 'accept' | 'reject', reason: string): Promise<Artisan.ArtisanDocument[]> {
    const userId = requireUserId(ctx);
    const owned = ctx.grants.branchesFor('artisans.verify');
    if (owned !== '*' && !owned.length) throw new AppError('FORBIDDEN');
    const label = decision === 'accept' ? 'Justificatif accepté' : 'Justificatif refusé';
    return this.uow.run(ctx, { reason: `${label} — ${reason}` }, async (tx) => {
      const profile = await this.erpProfile(tx.db, ctx, artisanId);
      if (profile.user_id === userId) throw new AppError('SEGREGATION_OF_DUTIES');
      const doc = (
        await sql<{ status: string }>`
          SELECT status FROM artisan.artisan_documents WHERE id = ${documentId}::uuid AND artisan_id = ${artisanId}::uuid FOR UPDATE`.execute(tx.db)
      ).rows[0];
      if (!doc) throw notFound('artisan_document');
      await sql`
        UPDATE artisan.artisan_documents SET status = ${decision === 'accept' ? 'ACCEPTED' : 'REJECTED'}, reviewed_by = ${userId}::uuid
        WHERE id = ${documentId}::uuid`.execute(tx.db);
      return (await this.rows(tx.db, artisanId)).map(toView);
    });
  }

  /** Règle de vérification : au moins une pièce d'identité acceptée. */
  async hasAcceptedIdentity(db: Db, artisanId: string): Promise<boolean> {
    const r = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM artisan.artisan_documents
      WHERE artisan_id = ${artisanId}::uuid AND type = 'ID_CARD' AND status = 'ACCEPTED'`.execute(db);
    return r.rows[0]!.n > 0;
  }

  // ---------------------------------------------------------------------- outils

  private async ownProfile(db: Db, userId: string) {
    const p = (await sql<{ id: string; status: string }>`SELECT id, status FROM artisan.artisan_profiles WHERE user_id = ${userId}::uuid`.execute(db)).rows[0];
    if (!p) throw new AppError('BUSINESS_RULE_VIOLATED', 'Envoyez d’abord votre demande « Devenir artisan »');
    return p;
  }

  private async erpProfile(db: Db, ctx: RequestContext, artisanId: string) {
    const p = (
      await sql<{ id: string; user_id: string }>`
        SELECT p.id, p.user_id FROM artisan.artisan_profiles p
        JOIN sales.customers c ON c.id = p.customer_id AND c.company_id = ${ctx.companyId}::uuid
        WHERE p.id = ${artisanId}::uuid`.execute(db)
    ).rows[0];
    if (!p) throw notFound('artisan');
    return p;
  }

  private async rows(db: Db, artisanId: string): Promise<DocumentRow[]> {
    return (
      await sql<DocumentRow>`
        SELECT d.id, d.type, d.status, a.mime, d.side, a.size_bytes, d.created_at
        FROM artisan.artisan_documents d JOIN core.attachments a ON a.id = d.attachment_id
        WHERE d.artisan_id = ${artisanId}::uuid ORDER BY d.created_at`.execute(db)
    ).rows;
  }

  private async row(db: Db, id: string): Promise<DocumentRow> {
    return (
      await sql<DocumentRow>`
        SELECT d.id, d.type, d.status, a.mime, d.side, a.size_bytes, d.created_at
        FROM artisan.artisan_documents d JOIN core.attachments a ON a.id = d.attachment_id WHERE d.id = ${id}::uuid`.execute(db)
    ).rows[0]!;
  }
}
