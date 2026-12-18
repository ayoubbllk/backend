import { z } from 'zod';
import { IsoDate, IsoDateTime, MoneyString, Uuid } from './common';
import { ArtisanTier, RequestStatus } from './artisan';

/**
 * Demande d'intervention envoyée par un client depuis l'application (compte
 * obligatoire). Elle arrive dans l'ERP (« Demandes de service ») où l'équipe
 * sollicite les artisans, saisit les devis et fixe le rendez-vous. Les photos et
 * la vidéo sont envoyées après la création, une par une.
 */

export const ClientRequestBody = z.strictObject({
  specialtyCode: z.string().trim().min(2).max(40).describe('Code du métier (PLUMBER, ELECTRICIAN…)'),
  description: z.string().trim().min(10, 'Décrivez le besoin en quelques mots (10 caractères au moins)').max(2000),
  addressId: Uuid.describe('Adresse du compte où intervenir'),
  desiredDate: IsoDate.optional().describe('Date souhaitée, aujourd’hui ou plus tard'),
});
export type ClientRequestBody = z.infer<typeof ClientRequestBody>;

export const ClientRequestIdParam = z.strictObject({ id: Uuid });
export const ClientRequestFileParam = z.strictObject({ id: Uuid, attachmentId: Uuid });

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
  specialtyCode: z.string(),
  specialty: z.string(),
  description: z.string(),
  status: RequestStatus,
  desiredDate: IsoDate.nullable(),
  address: z.string().nullable(),
  photos: z.number().int(),
  videos: z.number().int(),
  quotes: z.number().int(),
  appointmentAt: IsoDateTime.nullable(),
  createdAt: IsoDateTime,
});
export type ClientRequestSummary = z.infer<typeof ClientRequestSummary>;

/** Statut d'un artisan choisi pour une demande. */
export const InvitationStatus = z.enum(['INVITED', 'VIEWED', 'QUOTED', 'DECLINED', 'SELECTED', 'NOT_SELECTED']);
export type InvitationStatus = z.infer<typeof InvitationStatus>;

export const ClientRequestDetail = ClientRequestSummary.extend({
  attachments: z.array(ClientRequestAttachment),
  quoteList: z.array(
    z.object({
      id: Uuid,
      artisanId: Uuid.nullable(),
      businessName: z.string(),
      amount: MoneyString,
      description: z.string().nullable(),
      validUntil: IsoDate.nullable(),
      status: z.string(),
    }),
  ),
  artisans: z
    .array(
      z.object({
        artisanId: Uuid,
        businessName: z.string(),
        status: InvitationStatus,
        conversationId: Uuid.nullable(),
        unread: z.number().int().describe('Messages de l’artisan pas encore lus par le client'),
      }),
    )
    .describe('Artisans choisis par le client (ou sollicités par l’équipe)'),
});
export type ClientRequestDetail = z.infer<typeof ClientRequestDetail>;

// ------------------------------------------------- le client choisit l'artisan

export const ClientQuoteParam = z.strictObject({ id: Uuid, quoteId: Uuid });

/** Artisan vérifié du métier demandé, proposé au client. */
export const ArtisanChoice = z.object({
  artisanId: Uuid,
  businessName: z.string(),
  bio: z.string().nullable(),
  tier: ArtisanTier,
  ratingAvg: z.string(),
  ratingCount: z.number().int(),
  coversArea: z.boolean().describe('Intervient dans la wilaya de l’adresse'),
  chosen: z.boolean(),
});
export type ArtisanChoice = z.infer<typeof ArtisanChoice>;

export const ChooseArtisansBody = z.strictObject({
  artisanIds: z.array(Uuid).min(1).max(3).describe('Un à trois artisans à qui demander un devis'),
});
export type ChooseArtisansBody = z.infer<typeof ChooseArtisansBody>;

// ------------------------------------------------- côté artisan (application)

export const ArtisanJobSummary = z.object({
  id: Uuid,
  number: z.string(),
  specialty: z.string(),
  description: z.string(),
  requestStatus: RequestStatus,
  invitationStatus: InvitationStatus,
  clientName: z.string().describe('Prénom et initiale du client'),
  place: z.string().nullable().describe('Commune et wilaya, sans la rue avant acceptation'),
  desiredDate: IsoDate.nullable(),
  photos: z.number().int(),
  videos: z.number().int(),
  myQuote: z.object({ id: Uuid, amount: MoneyString, status: z.string() }).nullable(),
  conversationId: Uuid.nullable(),
  unread: z.number().int(),
  createdAt: IsoDateTime,
});
export type ArtisanJobSummary = z.infer<typeof ArtisanJobSummary>;

export const ArtisanJobDetail = ArtisanJobSummary.extend({
  address: z.string().nullable().describe('Adresse complète, une fois le devis accepté'),
  attachments: z.array(ClientRequestAttachment),
});
export type ArtisanJobDetail = z.infer<typeof ArtisanJobDetail>;

export const ArtisanQuoteBody = z.strictObject({
  amount: MoneyString.describe('Montant total TTC en DA'),
  description: z.string().trim().min(3).max(2000).describe('Ce qui est compris dans le prix'),
  validUntil: IsoDate.optional(),
});
export type ArtisanQuoteBody = z.infer<typeof ArtisanQuoteBody>;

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
  requestId: Uuid,
  number: z.string(),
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
