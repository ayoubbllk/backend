import { z } from 'zod';
import { IsoDate, IsoDateTime, Uuid } from './common';
import { ArtisanTier, RequestStatus } from './artisan';

/**
 * Demande d'intervention envoyée par un client depuis l'application (compte
 * obligatoire). Le client choisit qui la traite :
 *
 * - BIGPOD : l'équipe la voit dans l'ERP, appelle le client, puis la clôture.
 * - ARTISAN : le client choisit jusqu'à 3 artisans vérifiés et discute avec
 *   chacun. Un artisan répond « J'accepte », le client le confirme ; à la fin
 *   le client clique « C'est fait ». Pas de prix dans l'application : ils
 *   s'entendent dans la discussion.
 *
 * Les photos et la vidéo sont envoyées après la création, une par une.
 */

export const HandledBy = z.enum(['BIGPOD', 'ARTISAN']);
export type HandledBy = z.infer<typeof HandledBy>;

/** Qui a clôturé la demande (statistiques). */
export const ClosedReason = z.enum(['CLIENT_CONFIRMED', 'AUTO_AFTER_ARTISAN_DONE', 'NO_CONFIRMATION', 'ERP_CLOSED']);
export type ClosedReason = z.infer<typeof ClosedReason>;

export const ClientRequestBody = z.strictObject({
  handledBy: HandledBy.default('BIGPOD').describe('BIGPOD : l’équipe appelle le client. ARTISAN : il choisit ses artisans.'),
  specialtyCode: z.string().trim().min(2).max(40).describe('Code du métier (PLUMBER, ELECTRICIAN…)'),
  description: z.string().trim().min(10, 'Décrivez le besoin en quelques mots (10 caractères au moins)').max(2000),
  addressId: Uuid.describe('Adresse du compte où intervenir'),
  desiredDate: IsoDate.optional().describe('Date souhaitée, aujourd’hui ou plus tard'),
  contactPhone: z
    .string()
    .trim()
    .transform((v) => v.replace(/[\s.\-()]/g, ''))
    .pipe(z.string().regex(/^\+?[0-9]{8,15}$/, 'Numéro de téléphone invalide'))
    .describe('Numéro où l’équipe ou l’artisan appelle le client (obligatoire)'),
  artisanId: Uuid.optional().describe('« Choisir un artisan » : la demande part directement à cet artisan (ARTISAN seulement)'),
});
export type ClientRequestBody = z.infer<typeof ClientRequestBody>;

export const ClientRequestIdParam = z.strictObject({ id: Uuid });
export const ClientRequestFileParam = z.strictObject({ id: Uuid, attachmentId: Uuid });
export const ClientArtisanParam = z.strictObject({ id: Uuid, artisanId: Uuid });

export const AttachmentKind = z.enum(['PHOTO', 'VIDEO']);
export type AttachmentKind = z.infer<typeof AttachmentKind>;

export const ClientRequestAttachment = z.object({
  id: Uuid,
  kind: AttachmentKind,
  mime: z.string(),
  sizeBytes: z.number().int(),
  createdAt: IsoDateTime,
});
export type ClientRequestAttachment = z.infer<typeof ClientRequestAttachment>;

export const ClientRequestSummary = z.object({
  id: Uuid,
  number: z.string().describe('Référence courte affichée au client (DI-XXXXXX)'),
  handledBy: HandledBy,
  specialtyCode: z.string(),
  specialty: z.string(),
  description: z.string(),
  status: RequestStatus,
  desiredDate: IsoDate.nullable(),
  address: z.string().nullable(),
  photos: z.number().int(),
  videos: z.number().int(),
  artisanName: z.string().nullable().describe('Artisan confirmé (parcours ARTISAN)'),
  confirmedAt: IsoDateTime.nullable(),
  artisanDoneAt: IsoDateTime.nullable().describe('L’artisan a déclaré le travail terminé'),
  closedAt: IsoDateTime.nullable(),
  closedReason: ClosedReason.nullable(),
  changesLeft: z.number().int().describe('« Changer d’artisan » encore possibles'),
  unread: z.number().int().describe('Messages des artisans pas encore lus'),
  createdAt: IsoDateTime,
});
export type ClientRequestSummary = z.infer<typeof ClientRequestSummary>;

/**
 * Statut d'un artisan sollicité : INVITED, VIEWED (a ouvert la demande),
 * ACCEPTED (« J'accepte »), SELECTED (confirmé par le client), DECLINED (« Je ne
 * peux pas »), NOT_SELECTED (le client en a confirmé un autre), RELEASED
 * (remplacé après confirmation), NO_RESPONSE (48 h sans réponse). QUOTED :
 * ancien parcours avec devis.
 */
export const InvitationStatus = z.enum(['INVITED', 'VIEWED', 'QUOTED', 'DECLINED', 'SELECTED', 'NOT_SELECTED', 'ACCEPTED', 'RELEASED', 'NO_RESPONSE']);
export type InvitationStatus = z.infer<typeof InvitationStatus>;

export const ClientRequestDetail = ClientRequestSummary.extend({
  attachments: z.array(ClientRequestAttachment),
  artisans: z
    .array(
      z.object({
        artisanId: Uuid,
        businessName: z.string(),
        status: InvitationStatus,
        conversationId: Uuid.nullable(),
        unread: z.number().int().describe('Messages de l’artisan pas encore lus par le client'),
        chosenAt: IsoDateTime,
      }),
    )
    .describe('Artisans choisis par le client'),
});
export type ClientRequestDetail = z.infer<typeof ClientRequestDetail>;

// ------------------------------------------------- le client choisit l'artisan

/** Artisan vérifié proposé au client (tous ceux de l'enseigne : il choisit qui il veut). */
export const ArtisanChoice = z.object({
  artisanId: Uuid,
  businessName: z.string(),
  bio: z.string().nullable(),
  tier: ArtisanTier,
  ratingAvg: z.string(),
  ratingCount: z.number().int(),
  coversArea: z.boolean().describe('Intervient dans la wilaya de l’adresse'),
  chosen: z.boolean().describe('Déjà sollicité pour cette demande (même s’il a refusé)'),
  doesTrade: z.boolean().describe('Fait le métier demandé (affiché en premier)'),
  trades: z.array(z.string()).describe('Ses métiers'),
});
export type ArtisanChoice = z.infer<typeof ArtisanChoice>;

export const ChooseArtisansBody = z.strictObject({
  artisanIds: z.array(Uuid).min(1).max(3).describe('Un à trois artisans à contacter'),
});
export type ChooseArtisansBody = z.infer<typeof ChooseArtisansBody>;

// ------------------------------------------------- suivi par l'équipe (ERP)

/** Suivi d'une demande dans l'ERP : qui la traite, le client à appeler, les artisans contactés. */
export const ErpRequestFollowUp = ClientRequestSummary.extend({
  customerName: z.string(),
  customerPhone: z.string().nullable(),
  customerEmail: z.string().nullable(),
  artisans: z.array(z.object({ artisanId: Uuid, businessName: z.string(), status: InvitationStatus, chosenAt: IsoDateTime })),
});
export type ErpRequestFollowUp = z.infer<typeof ErpRequestFollowUp>;

// ------------------------------------------------- côté artisan (application)

export const ArtisanJobSummary = z.object({
  id: Uuid,
  number: z.string(),
  specialty: z.string(),
  description: z.string(),
  requestStatus: RequestStatus,
  invitationStatus: InvitationStatus,
  clientName: z.string().describe('Prénom et initiale du client'),
  place: z.string().nullable().describe('Commune et wilaya, sans la rue avant confirmation'),
  desiredDate: IsoDate.nullable(),
  photos: z.number().int(),
  videos: z.number().int(),
  confirmedAt: IsoDateTime.nullable().describe('Moment où le client l’a confirmé'),
  doneDeclaredAt: IsoDateTime.nullable().describe('Il a déclaré le travail terminé'),
  closedReason: ClosedReason.nullable(),
  conversationId: Uuid.nullable(),
  unread: z.number().int(),
  createdAt: IsoDateTime,
});
export type ArtisanJobSummary = z.infer<typeof ArtisanJobSummary>;

export const ArtisanJobDetail = ArtisanJobSummary.extend({
  address: z.string().nullable().describe('Adresse complète, une fois confirmé par le client'),
  attachments: z.array(ClientRequestAttachment),
});
export type ArtisanJobDetail = z.infer<typeof ArtisanJobDetail>;

// --------------------------------------------- annuaire des artisans (client)

/**
 * « Choisir un artisan » : tous les artisans vérifiés de l'enseigne, tous
 * métiers. Le client ouvre un profil et clique « Discuter » : une discussion
 * directe s'ouvre, sans demande d'intervention.
 */
export const ArtisanDirectoryQuery = z.strictObject({
  specialtyCode: z.string().trim().min(2).max(40).optional().describe('Seulement ce métier (PLUMBER…)'),
  q: z.string().trim().max(80).optional().describe('Nom de l’artisan'),
});
export type ArtisanDirectoryQuery = z.infer<typeof ArtisanDirectoryQuery>;

export const ArtisanIdParam = z.strictObject({ artisanId: Uuid });

export const ArtisanCard = z.object({
  artisanId: Uuid,
  businessName: z.string(),
  bio: z.string().nullable(),
  tier: ArtisanTier,
  ratingAvg: z.string(),
  ratingCount: z.number().int(),
  trades: z.array(z.string()).describe('Ses métiers'),
  tradeCodes: z.array(z.string()).describe('Codes de ses métiers, dans le même ordre'),
  wilayas: z.array(z.number().int()).describe('Wilayas où il intervient (choisies à son inscription artisan)'),
});
export type ArtisanCard = z.infer<typeof ArtisanCard>;

export const ArtisanPublicProfile = ArtisanCard.extend({
  memberSince: IsoDateTime.nullable().describe('Vérifié par BigPod depuis'),
  areas: z.array(z.object({ wilayaCode: z.number().int(), commune: z.string().nullable() })),
});
export type ArtisanPublicProfile = z.infer<typeof ArtisanPublicProfile>;

// ----------------------------------------------------------- chat client ↔ artisan

export const ConversationIdParam = z.strictObject({ id: Uuid });
export const MessagesQuery = z.strictObject({
  after: IsoDateTime.optional().describe('Seulement les messages envoyés après cette date (rafraîchissement)'),
});

export const ChatMessage = z.object({
  id: Uuid,
  mine: z.boolean(),
  body: z.string(),
  sentAt: IsoDateTime,
  readAt: IsoDateTime.nullable(),
});
export type ChatMessage = z.infer<typeof ChatMessage>;

export const ConversationSummary = z.object({
  id: Uuid,
  requestId: Uuid.nullable().describe('Null pour une discussion directe, ouverte depuis le profil de l’artisan'),
  number: z.string().nullable().describe('Référence de la demande (DI-XXXXXX), null pour une discussion directe'),
  specialty: z.string(),
  otherName: z.string().describe('L’artisan pour le client, le client pour l’artisan'),
  myRole: z.enum(['CLIENT', 'ARTISAN']),
  lastMessage: z.string().nullable(),
  lastAt: IsoDateTime.nullable(),
  unread: z.number().int(),
  open: z.boolean().describe('Faux quand la demande est annulée, terminée ou attribuée à un autre artisan'),
});
export type ConversationSummary = z.infer<typeof ConversationSummary>;

export const ConversationMessages = ConversationSummary.extend({ messages: z.array(ChatMessage) });
export type ConversationMessages = z.infer<typeof ConversationMessages>;

export const SendMessageBody = z.strictObject({ body: z.string().trim().min(1).max(2000) });
export type SendMessageBody = z.infer<typeof SendMessageBody>;
