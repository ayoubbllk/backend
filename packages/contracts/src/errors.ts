/**
 * Registre des codes d'erreur métier : un code ajouté est un code documenté et
 * traduit. Les clients traduisent à partir du `code`, jamais du texte.
 */
export interface ErrorDefinition {
  readonly status: number;
  readonly title: { readonly fr: string; readonly ar: string };
  /** Vrai si le client peut réessayer à l'identique (même clé d'idempotence). */
  readonly retryable?: boolean;
}

export const ERRORS = {
  VALIDATION_FAILED: { status: 400, title: { fr: 'Requête invalide', ar: 'طلب غير صالح' } },
  UNAUTHENTICATED: { status: 401, title: { fr: 'Authentification requise', ar: 'المصادقة مطلوبة' } },
  INVALID_CREDENTIALS: { status: 401, title: { fr: 'Identifiants incorrects', ar: 'بيانات الدخول غير صحيحة' } },
  MFA_REQUIRED: { status: 401, title: { fr: 'Code de vérification requis', ar: 'رمز التحقق مطلوب' } },
  SESSION_REVOKED: { status: 401, title: { fr: 'Session révoquée', ar: 'تم إلغاء الجلسة' } },
  TOKEN_REUSED: { status: 401, title: { fr: 'Jeton déjà utilisé : sessions révoquées', ar: 'رمز مستعمل سابقا: تم إلغاء الجلسات' } },
  DEVICE_REVOKED: { status: 401, title: { fr: 'Appareil révoqué', ar: 'تم إلغاء الجهاز' } },
  FORBIDDEN: { status: 403, title: { fr: 'Accès refusé', ar: 'الوصول مرفوض' } },
  AUDIENCE_FORBIDDEN: { status: 403, title: { fr: 'Accès refusé pour cette application', ar: 'الوصول مرفوض لهذا التطبيق' } },
  COMPANY_REQUIRED: { status: 403, title: { fr: 'Choix de la société requis', ar: 'يجب اختيار الشركة' } },
  NOT_FOUND: { status: 404, title: { fr: 'Introuvable', ar: 'غير موجود' } },
  PAYLOAD_TOO_LARGE: { status: 413, title: { fr: 'Requête trop volumineuse', ar: 'الطلب كبير جدا' } },
  CONFLICT: { status: 409, title: { fr: 'Conflit', ar: 'تعارض' } },
  PHONE_ALREADY_USED: { status: 409, title: { fr: 'Ce numéro est déjà lié à un autre compte', ar: 'هذا الرقم مرتبط بحساب آخر' } },
  ACCOUNT_DELETION_BLOCKED: {
    status: 409,
    title: { fr: 'Le compte ne peut pas être supprimé pour le moment', ar: 'لا يمكن حذف الحساب حاليا' },
  },
  VERSION_CONFLICT: { status: 409, title: { fr: 'La ressource a été modifiée entre-temps', ar: 'تم تعديل المورد في الأثناء' } },
  IDEMPOTENCY_KEY_REUSED: { status: 409, title: { fr: "Clé d'idempotence déjà utilisée pour une autre requête", ar: 'مفتاح عدم التكرار مستعمل لطلب آخر' } },
  INVALID_TRANSITION: { status: 409, title: { fr: 'Changement de statut interdit', ar: 'تغيير الحالة غير مسموح' } },
  DOCUMENT_FROZEN: { status: 409, title: { fr: 'Document figé', ar: 'مستند مجمد' } },
  RESERVATION_INVALID: { status: 409, title: { fr: 'Réservation invalide', ar: 'حجز غير صالح' } },
  POS_SESSION_CLOSED: { status: 409, title: { fr: 'Session de caisse fermée', ar: 'جلسة الصندوق مغلقة' } },
  POS_SESSION_ALREADY_OPEN: { status: 409, title: { fr: 'Une session est déjà ouverte sur ce poste', ar: 'جلسة مفتوحة بالفعل على هذا الجهاز' } },
  PRECONDITION_FAILED: { status: 412, title: { fr: 'En-tête If-Match absent ou périmé', ar: 'رأس If-Match مفقود أو قديم' } },
  STOCK_INSUFFICIENT: { status: 422, title: { fr: 'Stock insuffisant', ar: 'مخزون غير كاف' } },
  PRICE_CHANGED: { status: 422, title: { fr: 'Le prix a changé', ar: 'تغير السعر' } },
  PRICE_NOT_FOUND: { status: 422, title: { fr: 'Aucun prix pour cet article', ar: 'لا يوجد سعر لهذا المنتج' } },
  CREDIT_LIMIT_EXCEEDED: { status: 422, title: { fr: 'Plafond de crédit dépassé', ar: 'تم تجاوز حد الائتمان' } },
  CUSTOMER_BLOCKED: { status: 422, title: { fr: 'Client bloqué', ar: 'العميل محظور' } },
  APPROVAL_REQUIRED: { status: 422, title: { fr: "Validation d'un responsable requise", ar: 'مطلوب موافقة المسؤول' } },
  SEGREGATION_OF_DUTIES: { status: 422, title: { fr: "L'approbateur doit être une autre personne", ar: 'يجب أن يكون المصادق شخصا آخر' } },
  INVALID_REFERENCE: { status: 422, title: { fr: 'Référence invalide', ar: 'مرجع غير صالح' } },
  BUSINESS_RULE_VIOLATED: { status: 422, title: { fr: 'Règle métier non respectée', ar: 'قاعدة عمل غير محترمة' } },
  PAYMENT_MISMATCH: { status: 422, title: { fr: 'Paiements incohérents avec le total', ar: 'المدفوعات لا تطابق المجموع' } },
  PAYMENT_OVER_ALLOCATED: { status: 422, title: { fr: 'Paiement sur-affecté', ar: 'دفعة موزعة أكثر من قيمتها' } },
  CASH_INSUFFICIENT: { status: 422, title: { fr: 'Solde de trésorerie insuffisant', ar: 'رصيد الخزينة غير كاف' } },
  CONFIG_MISSING: { status: 422, title: { fr: 'Paramétrage manquant', ar: 'إعداد ناقص' } },
  CART_EMPTY: { status: 422, title: { fr: 'Panier vide', ar: 'السلة فارغة' } },
  VERIFICATION_CODE_INVALID: { status: 422, title: { fr: 'Code incorrect', ar: 'الرمز غير صحيح' } },
  VERIFICATION_CODE_EXPIRED: { status: 422, title: { fr: 'Code expiré : demandez-en un nouveau', ar: 'انتهت صلاحية الرمز: اطلب رمزا جديدا' } },
  APP_VERSION_UNSUPPORTED: { status: 426, title: { fr: "Version de l'application trop ancienne", ar: 'إصدار التطبيق قديم جدا' } },
  RATE_LIMITED: { status: 429, title: { fr: 'Trop de requêtes', ar: 'طلبات كثيرة جدا' }, retryable: true },
  INTERNAL_ERROR: { status: 500, title: { fr: 'Erreur interne', ar: 'خطأ داخلي' } },
  SERVICE_OVERLOADED: { status: 503, title: { fr: 'Service saturé, réessayez', ar: 'الخدمة مشغولة، أعد المحاولة' }, retryable: true },
  SERVICE_UNAVAILABLE: { status: 503, title: { fr: 'Service momentanément indisponible', ar: 'الخدمة غير متوفرة مؤقتا' }, retryable: true },
  LOCK_TIMEOUT: { status: 503, title: { fr: 'Ressource occupée, réessayez', ar: 'المورد مشغول، أعد المحاولة' }, retryable: true },
} as const satisfies Record<string, ErrorDefinition>;

export type ErrorCode = keyof typeof ERRORS;

export function isErrorCode(code: string): code is ErrorCode {
  return Object.hasOwn(ERRORS, code);
}

export function errorDefinition(code: string): ErrorDefinition {
  return isErrorCode(code) ? ERRORS[code] : ERRORS.INTERNAL_ERROR;
}
