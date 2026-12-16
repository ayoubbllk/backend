# Routes de l'application mobile Flutter (bigpod) : proposition v1

Proposition de contrat entre l'application Flutter **bigpod** et le backend. À valider ensemble avant de coder.

L'application est **une seule app avec 5 profils**. Chaque profil passe par une surface existante du backend :

| Profil (dossier Flutter) | Surface | Audience du jeton |
| --- | --- | --- |
| Client : catalogue, panier, commandes (`catalog`) | `/shop/v1` | `WEB` |
| Client : demandes d'artisan, maintenance (`services`) | `/shop/v1` | `WEB` |
| Artisan (`artisan`) | `/shop/v1/artisan` | `WEB` |
| Distributeur, tournée (`distributor`) | `/mobile/v1` | `MOBILE` |
| Superviseur société (`company`) | `/mobile/v1/supervisor` | `MOBILE` |

**Point à trancher :** l'architecture prévoit un mobile en React Native qui utilise le SDK TypeScript. Le mobile est en **Flutter**. Le client Dart sera généré depuis `openapi.json` (`openapi-generator`, cible `dart-dio`). `openapi.json` doit donc rester complet et à jour pour ces routes.

Légende : ✅ existe · 🟡 existe en partie · ❌ à faire

---

## Conventions que l'application Flutter respectera

- Identifiants UUIDv7 générés par l'application ; `Idempotency-Key` sur tout `POST` qui touche au stock ou à l'argent.
- Montants et quantités en chaînes décimales ; dates en ISO 8601 UTC.
- Erreurs `application/problem+json` : l'application traduit à partir du `code`.
- En-têtes `Accept-Language` (`fr`, `ar`), `X-App-Version` ; réponse `426` si la version est trop ancienne.
- Mobile : `refreshToken` dans le corps (pas de cookie), rangé dans le stockage sécurisé ; `device` envoyé au login.
- Pagination par curseur `?limit=&cursor=`.

**Question :** pour `/shop/v1`, le refresh passe par un cookie `HttpOnly`. Ça ne convient pas à une application Flutter. Proposition : audience `WEB` avec `refreshToken` dans le corps quand `device.platform` vaut `IOS` ou `ANDROID`.

---

## 1. Authentification

| Méthode | Route | Statut | Écran |
| --- | --- | --- | --- |
| POST | `/{shop,mobile}/v1/auth/login` | ✅ | login |
| POST | `/{shop,mobile}/v1/auth/refresh` | ✅ ; shop depuis l'app : ✅ branche (`refreshToken` dans le corps si le login a envoyé `device.platform` = IOS/ANDROID) | — |
| POST | `/{shop,mobile}/v1/auth/logout` | ✅ | account |
| GET | `/{shop,mobile}/v1/auth/me` | ✅ | démarrage |
| POST | `/shop/v1/auth/register` | ✅ branche (202 ; compte PENDING + code 6 chiffres par e-mail, 10 min, 5 essais) | signup |
| POST | `/shop/v1/auth/verify-email` | ✅ branche (204 ; compte ACTIVE, fiche client reprise par téléphone ou créée, rôle CUSTOMER ; puis `login`) | otp |
| POST | `/shop/v1/auth/resend-code` | ✅ branche (202) | otp |
| POST | `/shop/v1/auth/forgot-password` | ✅ branche (202, même réponse que l'adresse ait un compte ou non) | forgot_password |
| POST | `/shop/v1/auth/reset-password` | ✅ branche (204 ; `{email, code, newPassword}` ; déconnecte toutes les sessions → refaire login) | reset_password |
| POST | `/shop/v1/auth/change-password` (et `/mobile/v1/…`, `/erp/v1/…`) | ✅ branche (204 ; `{currentPassword, newPassword}` ; 8 car. client / 12 personnel ; la session en cours reste ouverte, les autres appareils sont déconnectés) | change_password |
| POST | `/shop/v1/account/delete` | ✅ branche (204 ; `{password}` ; exigé par App Store / Play Store). Refus 409 `ACCOUNT_DELETION_BLOCKED`, `details.reason` : `OPEN_ORDERS`, `BALANCE_NOT_ZERO`, `STAFF_ACCOUNT`, `ARTISAN_ACCOUNT` (dès qu'une demande artisan existe ; provisoire, en attendant l'effacement du profil artisan). Succès : l'app efface ses jetons | delete_account |
| POST | `/mobile/v1/auth/accept-invitation` | ✅ branche (204 ; `{email, code, password}` 12 car. min ; code valable 72 h ; ensuite `/mobile/v1/auth/login`) | accept_invitation (distributeur, admin entreprise) |
| POST | `/erp/v1/auth/accept-invitation` | ✅ branche (même chose côté ERP) | — |
| POST | `/erp/v1/users/invitations` | ✅ branche (201 ; permission `users.manage` ; écran ERP à faire par Ayoub) | — |

> **Comptes du personnel** : pas d'inscription. L'admin invite depuis l'ERP (`roleCode` : DISTRIBUTOR, COMPANY_ADMIN…, périmètre agence/magasin/entrepôt optionnel) → code par e-mail → l'employé choisit son mot de passe dans l'app. Un admin des comptes donne les rôles métier mais pas plus de pouvoir d'administration que le sien ; seul un super admin crée un super admin. Les rôles CUSTOMER et ARTISAN ne s'obtiennent pas par invitation.
| PUT | `/{shop,mobile}/v1/devices/push-token` | ❌ | — (FCM) |

## 2. Client : boutique (`/shop/v1`)

| Méthode | Route | Statut | Écran |
| --- | --- | --- | --- |
| GET | `/shop/v1/products` | ✅ | client_catalog, client_home |
| GET | `/shop/v1/products/{slug}` | ✅ branche `feat/shop-mobile-reads` : variantes + unités de vente (`productUnitId` pour le panier) | client_product |
| GET | `/shop/v1/categories` | ✅ branche | client_home |
| GET | `/shop/v1/cart` | ✅ | client_cart |
| PUT | `/shop/v1/cart/items` | ✅ | client_product, client_cart |
| DELETE | `/shop/v1/cart/items/{id}` | ✅ | client_cart |
| GET | `/shop/v1/shipping-rates?wilayaCode=` | ✅ branche | client_delivery |
| GET | `/shop/v1/account/addresses` | ✅ branche | client_delivery, client_account |
| POST | `/shop/v1/account/addresses` | ✅ branche (nécessaire au checkout : `addressId`) | client_delivery |
| POST | `/shop/v1/checkout` | ✅ | client_delivery → client_order_confirmed |
| GET | `/shop/v1/orders` | ✅ branche | client_orders |
| GET | `/shop/v1/orders/{id}` | ✅ branche | client_orders |
| GET | `/shop/v1/orders/{id}/tracking` | ✅ branche | client_tracking |
| GET / PATCH | `/shop/v1/account` | ❌ | client_account |
| GET | `/shop/v1/notifications` | ❌ | client_notifications |
| POST | `/shop/v1/notifications/{id}/read` | ❌ | client_notifications |

## 3. Client : services et artisans (`/shop/v1`), module `artisan` à créer

| Méthode | Route | Statut | Écran |
| --- | --- | --- | --- |
| GET | `/shop/v1/specialties` | ❌ | services |
| GET | `/shop/v1/artisans?specialty=&zone=` | ❌ | artisans |
| GET | `/shop/v1/artisans/{id}` | ❌ (profil, portfolio, avis) | artisan_profile |
| GET | `/shop/v1/artisans/{id}/availability` | ❌ | artisan_request |
| POST | `/shop/v1/service-requests` | ❌ | artisan_request, maintenance → request_sent |
| GET | `/shop/v1/service-requests` | ❌ | my_requests |
| GET | `/shop/v1/service-requests/{id}` | ❌ | maintenance_tracking |
| GET | `/shop/v1/service-requests/{id}/quotes` | ❌ | quote |
| POST | `/shop/v1/quotes/{id}/accept` | ❌ | quote → appointment_confirmed |
| POST | `/shop/v1/quotes/{id}/decline` | ❌ | quote |
| POST | `/shop/v1/artisans/{id}/reviews` | ❌ | my_requests |

**À confirmer :** « maintenance » est-il une demande de service d'un type particulier (`service_requests.type`) ou une entité à part ?

## 4. Artisan (`/shop/v1/artisan`), module `artisan` (créé, V027)

**Devenir artisan** : l'artisan s'inscrit d'abord comme un client (`register` + `verify-email` + `login`), puis l'app enchaîne sur ce formulaire. En attendant la validation il achète comme un client ; validé, il reçoit le rôle ARTISAN (se reconnecter ou rafraîchir le jeton pour avoir les nouveaux droits).

| Méthode | Route | Statut | Écran |
| --- | --- | --- | --- |
| GET | `/shop/v1/artisan/specialties` | ✅ branche (public : code, nom fr/ar, couleur, icône) | artisan_signup |
| POST | `/shop/v1/artisan/application` | ✅ branche (`{businessName, bio?, specialtyCodes[1..5], areas[{wilayaCode, commune?}][1..10]}` ; modifiable en attente ; refusée → renvoyer la remet en attente ; 409 si déjà artisan) | artisan_signup |
| GET | `/shop/v1/artisan/application` | ✅ branche (`status` PENDING / VERIFIED / REJECTED + `reviewNote` / SUSPENDED ; 404 si aucune demande) | artisan_pending |
| GET | `/erp/v1/artisans?status=PENDING` | ✅ (ERP d'Ayoub, permission `artisans.verify`) | — (écran ERP d'Ayoub) |
| POST | `/erp/v1/artisans/{id}/verify` · `/reject` `{reason}` | ✅ (ERP d'Ayoub ; verify donne le rôle ARTISAN, le motif du refus est affiché à l'artisan) | — (écran ERP d'Ayoub) |
| GET / PATCH | `/shop/v1/artisan/profile` | ❌ | artisan_profile |
| POST | `/shop/v1/artisan/documents/upload-url` | ❌ (URL pré-signée) | artisan_profile |
| GET | `/shop/v1/artisan/requests` | ❌ | artisan_requests |
| GET | `/shop/v1/artisan/requests/{id}` | ❌ | artisan_request_detail |
| POST | `/shop/v1/artisan/requests/{id}/quotes` | ❌ | artisan_quote → artisan_quote_sent |
| GET | `/shop/v1/artisan/appointments?from=&to=` | ❌ | artisan_agenda |
| PUT | `/shop/v1/artisan/availability` | ❌ | artisan_agenda |
| GET | `/shop/v1/conversations` | ❌ | artisan_messages |
| GET | `/shop/v1/conversations/{id}/messages` | ❌ | artisan_messages |
| POST | `/shop/v1/conversations/{id}/messages` | ❌ | artisan_messages |
| GET | `/shop/v1/artisan/benefits` | ❌ (tarif artisan, stats d'achat) | artisan_shop |

## 5. Distributeur (`/mobile/v1/distribution`), module `distribution` (créé, V028 + V029)

Rôle DISTRIBUTOR. Le compte doit avoir un profil distributeur ACTIF (employé RH lié) : sinon 403. Une tournée, un arrêt ou une livraison d'un autre distributeur répond 404. Les actions envoient `occurredAt` (heure du téléphone, hors ligne possible).

Renvoi après coupure réseau : une action déjà faite répond la même chose sans rien refaire. Vente, retour et dépense portent un `clientOperationId` (UUIDv7 créé par le téléphone) ; la confirmation de livraison et la clôture utilisent l'identifiant de la livraison / de la tournée.

Ce que le téléphone ENVOIE est ici. La validation (chargement du camion, dépenses, rapprochement du soir, inspection des retours) se fait dans l'ERP (Ayoub) ; ses routes de lecture pour le mobile viendront ensuite.

| Méthode | Route | Permission | Statut | Écran |
| --- | --- | --- | --- | --- |
| GET | `/mobile/v1/distribution/routes/today` | `routes.execute` | ✅ véhicule, zone, arrêts (client, adresse, lat/lng) et, par arrêt, les commandes à livrer avec leurs lignes ; 404 si pas de tournée | round |
| GET | `/mobile/v1/distribution/routes/{id}` | `routes.execute` | ✅ | round |
| POST | `/mobile/v1/distribution/routes/{id}/start` | `routes.execute` | ✅ LOADED → IN_PROGRESS (camion chargé dans l'ERP) | round |
| POST | `/mobile/v1/distribution/stops/{id}/arrive` | `routes.execute` | ✅ | stop |
| POST | `/mobile/v1/distribution/stops/{id}/complete` | `routes.execute` | ✅ `outcome` DONE / SKIPPED / FAILED ; `failureReason` obligatoire si FAILED (CUSTOMER_ABSENT, ADDRESS_NOT_FOUND, CUSTOMER_REFUSED, NO_MONEY, OTHER). DONE refusé tant qu'une livraison de l'arrêt n'est pas confirmée ; FAILED/SKIPPED met les livraisons en échec et la commande redevient « prête » | stop |
| POST | `/mobile/v1/distribution/deliveries/{id}/confirm` | `deliveries.execute` | ✅ quantités remises par ligne (partielle possible), espèces encaissées, photo/signature (`proofAttachmentId`). Stock sorti du camion, espèces dans le portefeuille, facture + paiement au compte client, plafond de crédit vérifié | stop, delivery |
| GET | `/mobile/v1/distribution/sale-offer?customerId=` | `field_sales.create` | ✅ articles du camion, quantité libre, unités de vente et prix du client | sale |
| POST | `/mobile/v1/distribution/field-sales` | `field_sales.create` | ✅ `payment` CASH ou CREDIT (+ `cashAmount` d'acompte) ; répond le reçu. Crédit : client obligatoire, plafond par vente du distributeur et plafond du client. Prix affiché différent → 409 PRICE_CHANGED | sale |
| GET | `/mobile/v1/distribution/field-sales/last` | `field_sales.create` | ✅ reçu de la dernière vente de la tournée | receipt |
| GET | `/mobile/v1/distribution/field-sales/{id}` | `field_sales.create` | ✅ reçu (réimpression) | receipt |
| GET | `/mobile/v1/distribution/returnable?customerId=` | `returns.manage` | ✅ lignes vendues au client depuis 30 jours, quantité encore reprenable (livraison partielle : ce qui a été remis) | return |
| POST | `/mobile/v1/distribution/returns` | `returns.manage` | ✅ raison par ligne (CUSTOMER_REFUSAL, DAMAGED, DELIVERY_ERROR, OTHER) + note ; marchandise reçue dans le camion (statut RECEIVED), avoir décidé dans l'ERP | return |
| GET | `/mobile/v1/distribution/expense-categories` | `expenses.submit` | ✅ | expense |
| POST | `/mobile/v1/distribution/expenses` | `expenses.submit` | ✅ montant, catégorie, photo du ticket (`attachmentId`) ; statut SUBMITTED, validée dans l'ERP | expense |
| GET | `/mobile/v1/distribution/routes/{id}/expenses` | `expenses.submit` | ✅ | expense, closing |
| GET | `/mobile/v1/distribution/routes/{id}/closing` | `routes.execute` | ✅ arrêts faits / en échec / restants, livraisons en attente, espèces attendues, dépenses, stock par article (chargé, repris, vendu, livré, restant) | closing |
| POST | `/mobile/v1/distribution/routes/{id}/submit` | `routes.execute` | ✅ espèces comptées + stock compté (facultatif) ; refusé s'il reste des livraisons en attente ; tournée → SUBMITTED, l'ERP valide | closing → closing_sent |
| POST | `/mobile/v1/distribution/routes/{id}/events` | `routes.execute` | ✅ PAUSE, RESUME, NETWORK_LOST, NETWORK_RESTORED, GPS_DISABLED | arrière-plan |
| POST | `/mobile/v1/distribution/routes/{id}/positions` | `routes.execute` | ✅ lots de 1 à 200 points ; renvoi sans doublon ; `{accepted, ignored}` | arrière-plan |
| GET | `/mobile/v1/distribution/vehicle/stock` | `routes.execute` | ✅ stock du camion de la tournée du jour | truck |
| POST | envoi de photo (preuve de livraison, ticket de dépense) | | ❌ route d'upload `core.attachments` à faire | stop, expense |
| GET/POST | `/mobile/v1/sync/pull`, `/mobile/v1/sync/push` | | ❌ pas nécessaire au départ : chaque envoi ci-dessus se rejoue sans doublon | distributor_async |

Événements publiés pour l'ERP : `distribution.delivery.confirmed`, `distribution.delivery.failed`, `distribution.return.received`, `distribution.expense.submitted`, `distribution.route.submitted`, et `sales.order.completed` (canal DISTRIBUTION) pour chaque vente terrain.

Numéros : série `TRN-<code agence>` (ex. `CMD-TRN-ALG-2026/000001`, `PAY-TRN-…`, `RET-TRN-…`).

## 6. Superviseur société (`/mobile/v1/supervisor`)

Rôle `COMPANY_ADMIN` (audience `MOBILE`, migration V022). Affecté sans `branch_id` : il voit toutes les agences. Un dirigeant garde son rôle ERP (ex. `DIRECTION`) sur le même compte.

| Méthode | Route | Statut | Écran |
| --- | --- | --- | --- |
| GET | `/mobile/v1/supervisor/dashboard` | ❌ (lecture `reporting`) | company_dashboard |
| GET | `/mobile/v1/supervisor/routes?date=` | ❌ | company_map |
| GET | `/mobile/v1/supervisor/routes/{id}` | ❌ | company_round_detail |
| GET | `/mobile/v1/supervisor/routes/live` | ❌ (positions depuis Redis `route:{id}:last`) | company_map |
| POST | `/mobile/v1/supervisor/routes/{id}/assign` | ❌ | company_assign |
| GET | `/mobile/v1/supervisor/reconciliations?status=SUBMITTED` | ❌ | company_closings |
| POST | `/mobile/v1/supervisor/reconciliations/{id}/approve` | ❌ | company_closings |
| POST | `/mobile/v1/supervisor/reconciliations/{id}/reject` | ❌ | company_closings |
| GET | `/mobile/v1/supervisor/maintenance` | ❌ (à préciser) | company_maintenance |

---

## Ordre de réalisation proposé

1. Auth `shop` complète (signup, OTP, mot de passe, refresh sans cookie) et push token : débloque tous les profils.
2. Boutique client (section 2) : le module `ecommerce` existe déjà, il reste surtout des lectures.
3. Module `artisan` (sections 3 et 4).
4. Module `distribution` et moteur de sync (section 5) : le plus risqué, à tester avec un vrai téléphone hors ligne.
5. Superviseur (section 6).
