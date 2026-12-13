# Architecture backend — ERP multi-agences, Mobile, E-commerce

Dec 7, 2026 · @ayoub

## Résumé et principes directeurs

Le backend est un **monolithe modulaire NestJS** (adaptateur Fastify) posé sur **une seule base PostgreSQL 18**, déployé **d'abord sur un serveur unique, puis sur deux sites** et hébergé en Algérie. Tout ce qui est asynchrone tourne dans des **workers** alimentés par une **outbox** transactionnelle. Il est dimensionné pour trois réalités du terrain : les heures de pointe des magasins et des tournées, une connexion Internet qui peut tomber, et le risque de fraude sur l'argent liquide.

Il applique à la lettre le modèle de données v2.0 : vente unique dans `sales.orders`, journal de stock en partie double, registre de trésorerie unique, numérotation sans trous, idempotence et outbox.

**Quatorze principes non négociables**

1. **PostgreSQL est la seule source de vérité.** Redis sert au cache, aux files et au temps réel, jamais à une donnée métier qu'on ne pourrait pas reconstruire.
2. **Monolithe modulaire, pas microservices.** Les modules métier suivent les schémas de la base ; leurs frontières sont vérifiées automatiquement en CI.
3. **Une écriture métier = un use case = une transaction courte.** Aucune logique dans les controllers, aucune transaction distribuée, aucun appel réseau pendant une transaction.
4. **Les effets de bord passent par l'outbox** : notifications, cache, agrégats, PDF, comptabilité et webhooks sortants partent après le COMMIT, jamais pendant.
5. **Idempotence partout où un client peut rejouer** : caisse, checkout, paiements, synchronisation mobile, webhooks entrants.
6. **Le serveur décide.** Prix, remises, taxes, stock, crédit et droits sont calculés côté serveur ; les clients n'envoient que des intentions.
7. **Les journaux sont en insertion seule** (stock, trésorerie, comptes clients, audit). Les soldes sont des projections mises à jour dans la même transaction et recalculables.
8. **Contrat d'abord.** Le contrat OpenAPI est généré depuis le code et produit un SDK TypeScript unique, partagé par l'ERP, la caisse, le site et le mobile.
9. **Observable par défaut.** Chaque requête porte un identifiant de trace, de la passerelle jusqu'à la requête SQL et au job du worker.
10. **Sécurité en profondeur** : guard applicatif, puis RLS PostgreSQL, puis rôles PostgreSQL séparés, puis séparation des tâches métier.
11. **Les ventes passent avant tout le reste.** Caisse et synchronisation mobile ont leurs propres processus, pools de connexions et limites : un pic sur la boutique ou un rapport lourd ne peut pas les ralentir.
12. **Aucune vente ni donnée validée perdue en cas de panne** : en V1 sur un serveur unique grâce à la vente hors ligne et à l'archivage continu du journal de la base ; deux sites avec bascule automatique au palier 2.
13. **Vendre sans réseau.** La caisse et l'application distributeur continuent de vendre pendant une coupure, avec un seul protocole de synchronisation pour les deux.
14. **Mesurer avant de grossir.** Chaque palier de montée en charge est déclenché par une mesure, jamais par anticipation.

**Hors périmètre volontaire (V1)** : microservices, Kubernetes, GraphQL, event sourcing complet, base NoSQL. Chacun ajoute un coût d'exploitation que le volume visé ne justifie pas.

## Revue de robustesse

La revue de la base et du backend sous l'angle charge, pointe, panne et attaque a fait ressortir **20 points de rupture**. Deux étaient critiques : avec un seul serveur et une caisse dépendante d'Internet, le moindre incident arrêtait toutes les ventes. Tous sont traités dans ce document ; la dernière colonne indique où.

| # | Point de rupture | Gravité | Traitement (section) |
| --- | --- | --- | --- |
| 1 | Un serveur applicatif et une base uniques : une panne arrête toutes les ventes | Critique | V1 : vente hors ligne, journal archivé hors du serveur, reconstruction en moins d'une heure (Déploiement V1) ; palier 2 : deux sites et bascule automatique (Résilience) |
| 2 | La caisse ne vend plus si Internet ou le serveur tombe | Critique | Caisse résiliente : base locale, file d'opérations, même protocole que le mobile (Résilience) |
| 3 | Un pic sur la boutique ou un rapport lourd peut ralentir la caisse (mêmes processus, même pool) | Élevée | Deux déploiements d'API, pools séparés, priorités et délestage (Capacité) |
| 4 | Une seule ligne `document_sequences` par type et par année sérialise toutes les factures de la société | Élevée | Une série par établissement ou par caisse, verrou pris en dernier (PostgreSQL sous charge) |
| 5 | Soldes client et de trésorerie recalculés par `SUM` sur des journaux qui grossissent | Élevée | Tables de soldes projetés mises à jour dans la même transaction (PostgreSQL sous charge) |
| 6 | Deux commandes simultanées d'un même client passent toutes deux le contrôle de crédit | Élevée | Verrou sur le solde du client avant le contrôle (PostgreSQL sous charge) |
| 7 | Un seul Redis pour le cache et les files : l'éviction du cache peut effacer des jobs | Élevée | Deux instances : cache évictable, files persistantes sans éviction (Topologie) |
| 8 | Fraude sur espèces, remises, remboursements et encaissements des distributeurs | Élevée | Contrôles intégrés et détection d'anomalies (Fraude) |
| 9 | Transfert de données personnelles hors d'Algérie soumis à autorisation préalable | Élevée | Hébergement et sauvegardes en Algérie (Conformité) |
| 10 | Aucun lien entre l'ERP et la comptabilité | Élevée | Module `accounting` : écritures générées depuis les événements, export (Conformité) |
| 11 | Sauvegardes chiffrables par un rançongiciel | Élevée | Copies immuables et copie hors ligne (CI/CD) |
| 12 | Limites de coupons dépassables en concurrence | Moyenne | Compteur conditionnel atomique (PostgreSQL sous charge) |
| 13 | Clés étrangères sans index : jointures lentes, verrous longs | Moyenne | Index obligatoire sur chaque clé étrangère, vérifié en CI (PostgreSQL sous charge) |
| 14 | Politiques RLS réévaluées à chaque ligne | Moyenne | Paramètres lus une fois par requête, index adaptés (PostgreSQL sous charge) |
| 15 | Outbox et clés d'idempotence : tables à fort renouvellement qui gonflent | Moyenne | Partitions journalières supprimées au lieu de `DELETE` (PostgreSQL sous charge) |
| 16 | Node.js n'utilise qu'un cœur par processus ; le hachage des mots de passe sature à l'ouverture des magasins | Moyenne | Un processus par cœur, pool de threads dimensionné, coût de hachage mesuré (Capacité) |
| 17 | Paiements par carte en forte hausse sans rapprochement bancaire | Moyenne | Moyens de paiement extensibles, rapprochement des remises TPE (Conformité) |
| 18 | Facture électronique annoncée par l'administration fiscale | Moyenne | Adaptateur et champs prévus dès maintenant (Conformité) |
| 19 | Envoi d'OTP par SMS détournable pour gonfler la facture SMS | Moyenne | Limites par numéro, IP et appareil, défi anti-robot, plafond de coût (Fraude) |
| 20 | Mise en production pendant une période de pointe | Moyenne | Gel des déploiements aux périodes critiques (Capacité) |

## Topologie cible (palier 2)

La configuration cible, atteinte au palier 2, tourne sur **deux sites hébergés en Algérie**. Chaque site a un nœud applicatif complet ; la base PostgreSQL a un primaire sur un site et une réplique synchrone sur l'autre, pilotés par Patroni. Un témoin etcd assure le quorum de bascule, et le stockage objet et la supervision complètent l'ensemble.

&#91;embedded content: topologie cible (palier 2) · deux sites, base répliquée, caisse résiliente\]

Les deux nœuds applicatifs servent le trafic en permanence. HAProxy, sur chacun, envoie toujours les écritures au primaire du moment, quel que soit son site. La caisse et l'application distributeur continuent de vendre si l'entrée devient injoignable. Les fichiers ne transitent jamais par l'API : clients et worker les échangent directement avec le stockage objet par URL pré-signées. Redis ne contient rien qui ne puisse être reconstruit depuis la base.

## Déploiement V1 : un serveur de 2 vCore et 4 Go

La V1 tourne sur **un seul serveur** : Ubuntu 24.04, 2 vCore dédiés, 4 Go de RAM, 250 Go en RAID 10, 250 Mb/s, protection anti-DDoS. Le modèle de données, les 19 modules, les transactions, l'outbox, l'idempotence et la sécurité sont **inchangés** : seul le déploiement est replié. Ce serveur tient la charge d'un pilote. Son point faible est la panne ; elle est compensée par la vente hors ligne et par l'archivage continu de la base hors du serveur.

&#91;embedded content: déploiement V1 · un serveur 2 vCore / 4 Go, sauvegardes et supervision hors du serveur\]

Toute l'application tourne sur la machine ; seuls les sauvegardes, les métriques et l'éventuel serveur de secours sont à l'extérieur. Si le serveur tombe, la caisse et les distributeurs continuent de vendre, et la base se restaure depuis le journal archivé avec au plus une minute de données à reprendre.

**Ce que le serveur impose**

| Caractéristique | Conséquence |
| --- | --- |
| 2 vCore | PostgreSQL et l'API se partagent deux cœurs : pondération CPU en faveur de la base, travaux lourds plafonnés |
| 4 Go de RAM | Limite mémoire sur chaque conteneur ; ni Chromium ni pile de supervision sur la machine |
| 250 Go RAID 10 | Capacité large pour plusieurs années ; **type de disque à confirmer** (SSD ou disques mécaniques) |
| Un seul serveur | Panne = arrêt de l'API : caisse et mobile hors ligne obligatoires, sauvegardes hors du serveur, reconstruction scriptée |
| Accès root SSH | Durcissement obligatoire avant toute mise en ligne (section suivante) |

**Adaptations par rapport à la configuration cible**

| Configuration cible | V1 sur ce serveur | Garantie conservée |
| --- | --- | --- |
| Deux sites, Patroni, réplique synchrone | Un PostgreSQL ; journal WAL archivé hors du serveur au plus tard toutes les 60 s | Au plus une minute de données à reprendre ; aucune vente perdue grâce au hors ligne |
| Services `api-ops` et `api-shop` séparés | Un service API à 2 processus, avec **deux pools de connexions** (caisse et ERP : 12, boutique : 4) et les priorités P0 à P4 dans le code | La boutique ne peut pas affamer la caisse |
| `realtime` séparé | Intégré à l'API | Mêmes salles, mêmes contrôles |
| Workers sur un serveur dédié | Un processus worker, plafonné à 0,5 cœur | Jobs idempotents, outbox inchangée |
| Redis cache et files sur deux nœuds | Deux petites instances sur la machine : cache 96 Mo avec éviction, files 64 Mo sans éviction et persistées (AOF) | Aucun job jamais évincé |
| Gotenberg (Chromium) pour les PDF | **Typst** appelé par le worker : moteur PDF compact, quelques dizaines de Mo au lieu de plusieurs centaines | Gabarits FR et AR ; rendu arabe à valider par un prototype de facture dès le lot 1 |
| Prometheus, Grafana, Loki | Agents légers sur la machine ; sonde de disponibilité et tableaux de bord externes qui ne reçoivent **que des métriques** ; logs JSON conservés sur le serveur avec rotation | Aucune donnée personnelle hors du serveur |

**Budget mémoire et CPU** (limites Docker ; à vérifier en test de charge)

| Conteneur | Mémoire max | CPU | Remarque |
| --- | --- | --- | --- |
| Système, Docker, Caddy, PgBouncer | 450 Mo | — | — |
| PostgreSQL 18 | 1,3 Go | Poids prioritaire | `shared_buffers` 768 Mo ; protégé contre l'arrêt forcé en cas de manque de mémoire |
| API, 2 processus (temps réel inclus) | 2 × 300 Mo | Poids normal | Tas Node limité à 224 Mo par processus |
| Worker (PDF Typst inclus) | 350 Mo | 0,5 cœur maximum | Un PDF à la fois |
| Redis cache + Redis files | 200 Mo | — | — |
| Agents de supervision | 80 Mo | — | node\_exporter, postgres\_exporter |
| **Total** | **\~3 Go** |  | Le dernier Go sert de cache disque à PostgreSQL ; swap de 2 Go en filet, `swappiness` 10 |

**Réglages PostgreSQL pour 4 Go**

| Paramètre | Valeur |
| --- | --- |
| `shared_buffers` / `effective_cache_size` | 768 Mo / 2 Go |
| `work_mem` / `maintenance_work_mem` | 4 Mo / 128 Mo |
| `max_connections` | 40 (PgBouncer ouvre au plus 22 connexions : caisse 12, boutique 4, worker 4, réserve 2) |
| `archive_mode` / `archive_timeout` | on / 60 s, via pgBackRest |
| `wal_compression` | lz4 |
| `synchronous_commit` | **on, toujours** : une vente validée n'est jamais sacrifiée pour gagner en vitesse |
| `random_page_cost` / `effective_io_concurrency` | 1.1 / 200 sur SSD ; 3 / 2 sur disques mécaniques |
| `checkpoint_timeout` / `max_wal_size` | 15 min / 2 Go |
| `jit` | off |

**Réglages Node.js.** Deux processus (un par cœur), `UV_THREADPOOL_SIZE=4`, Argon2id au paramétrage minimal recommandé par l'OWASP (19 Mo, 2 itérations) mesuré sur le serveur. Les caissiers s'identifient par PIN sur un poste déjà authentifié, donc l'ouverture des magasins ne déclenche pas de rafale de hachages.

**Type de disque.** « Disque dur » laisse penser à des disques mécaniques. Les volumes du pilote restent compatibles : quelques transactions d'écriture par seconde, une base qui tient en mémoire au début. Mais chaque validation attend l'écriture du journal sur disque, ce qui prend plusieurs millisecondes sur des disques mécaniques. Il faut demander à l'hébergeur si les disques sont SSD et si le RAID a un cache d'écriture protégé, et choisir l'offre SSD si elle existe.

**Sauvegarde et reprise**

1. pgBackRest : sauvegarde complète hebdomadaire, différentielle quotidienne, journal WAL envoyé au moins toutes les 60 s vers un stockage objet **chez un autre fournisseur en Algérie**, chiffré et verrouillé contre l'effacement.
2. Reconstruction scriptée (script d'installation + Docker Compose versionnés) : nouveau serveur, restauration, bascule de l'adresse, en **moins d'une heure**. Testée chaque mois.
3. Pendant la panne, la caisse et l'application distributeur continuent de vendre, puis synchronisent au retour.
4. **Option peu coûteuse recommandée** : un petit serveur secondaire (1 vCore, 2 Go) en réplique en continu. La perte de données devient quasi nulle, la reconstruction plus rapide, et ce serveur deviendra le témoin du quorum au palier 2.

**Périmètre supporté et passage au palier 2.** Ce serveur convient à un pilote de 1 à 3 magasins, une équipe ERP réduite, une vingtaine de distributeurs et une boutique à trafic modéré (hypothèses à confirmer par les tests de charge). Le passage à deux sites se décide dès qu'un de ces signaux apparaît : CPU au-dessus de 70 % en pointe plusieurs jours de suite, swap utilisé régulièrement, vente en caisse au-delà de 300 ms en p95, plus de 3 magasins, campagne publicitaire vers la boutique, ou engagement de disponibilité demandé par le client.

## Durcissement du serveur

Un serveur unique exposé à Internet avec un accès root est la première cible d'attaque. Seuls les ports 80 et 443 sont ouverts au public ; tout le reste passe par un tunnel privé. Aucune mise en ligne avant que cette liste soit entièrement cochée.

- [ ] **Accès** : un utilisateur nominatif avec `sudo`, clés SSH ed25519, `PermitRootLogin no`, `PasswordAuthentication no` ; SSH joignable uniquement par le tunnel WireGuard.
- [ ] **Pare-feu** : ufw n'ouvre que 80, 443 et le port UDP de WireGuard. Docker contournant ufw, aucun conteneur sauf Caddy ne publie de port, et la chaîne `DOCKER-USER` bloque le reste.
- [ ] **Services internes** : PostgreSQL, PgBouncer et Redis n'écoutent que sur le réseau Docker interne ; authentification `scram-sha-256` pour PostgreSQL, ACL et mot de passe pour Redis.
- [ ] **Interfaces d'administration** (tableau des files, métriques, santé détaillée) accessibles uniquement par le tunnel.
- [ ] **Conteneurs** : images épinglées par empreinte, utilisateur non root, système de fichiers en lecture seule quand c'est possible, `no-new-privileges`, capacités Linux retirées, limites mémoire et CPU.
- [ ] **Mises à jour** : correctifs de sécurité automatiques, redémarrage éventuel à 4 h, jamais en période de pointe.
- [ ] **Protection active** : CrowdSec ou fail2ban sur SSH et sur les journaux de Caddy, en plus de l'anti-DDoS de l'hébergeur et des limites de débit de l'API.
- [ ] **Secrets** : fichiers chiffrés (sops + age), droits `600`, jamais dans les images ni dans le dépôt.
- [ ] **Horloge** : chrony synchronisé, car l'horodatage des ventes, des jetons et de l'audit en dépend.
- [ ] **Journaux** : journald persistant avec taille plafonnée, rotation des logs Docker (50 Mo × 5 fichiers), auditd sur `sudo` et SSH.
- [ ] **Sauvegardes** chiffrées hors du serveur, restauration testée une première fois avant la mise en ligne.
- [ ] **Chiffrement du disque** (LUKS) si l'hébergeur le permet ; sinon, le chiffrement applicatif des colonnes sensibles reste la protection des données au repos.
- [ ] **Scan externe** des ports et de la configuration TLS après chaque changement d'infrastructure.

## Capacité, heures de pointe et priorités de charge

Aux heures de pointe, le risque n'est pas le débit brut : un PostgreSQL bien réglé traite des milliers de transactions par seconde, et ce système en demande quelques dizaines. Le vrai risque, c'est la **contention** sur quelques lignes, les **requêtes lentes** et un **trafic secondaire qui prend la place des ventes**. L'architecture traite ces trois points explicitement.

**Profil de pointe à prévoir**

| Période | Ce qui se passe | Effet sur le système | Réponse |
| --- | --- | --- | --- |
| Ouverture des magasins | Ouverture des sessions de caisse, connexions en masse | Rafale de hachages de mots de passe, caches vides | Caches préchauffés par un job avant l'ouverture ; caissiers identifiés par PIN sur un poste déjà authentifié |
| Pics de caisse | Ventes continues sur toutes les caisses | Lignes de stock des meilleures ventes très sollicitées | Transactions de vente sous 50 ms, ordre de verrouillage fixe |
| Retour des tournées | Tous les distributeurs synchronisent et clôturent | Rafale de push de synchronisation | Concurrence limitée sur la file de synchronisation, `Retry-After` |
| Soirées de Ramadan, veille de l'Aïd, rentrée scolaire, promotions | Trafic multiplié en magasin et en ligne | Pointe saisonnière | Tests de charge calibrés sur cette pointe, gel des déploiements |
| Fin de mois | Paie, inventaires, rapports mensuels | Requêtes lourdes | Calculs la nuit, lectures sur la réplique |

**Ordre de grandeur (hypothèses à remplacer par les chiffres du client)**

| Flux | Hypothèse de pointe | Charge résultante |
| --- | --- | --- |
| Caisse | 20 caisses, 1 vente toutes les 30 s chacune | Moins d'une vente par seconde |
| Boutique | 300 visiteurs simultanés, 2 checkouts par seconde au pic | Environ 50 lectures par seconde, servies surtout par le cache |
| Mobile | 50 distributeurs, 50 opérations chacun synchronisées en 10 minutes | Environ 4 opérations par seconde |
| ERP | 100 utilisateurs actifs | Environ 20 requêtes par seconde |

**Isolation par surface.** Dans la configuration cible, la même image est déployée en deux services d'API (en V1, les deux pools vivent dans un même service), chacun avec son utilisateur PostgreSQL et son pool PgBouncer. Une rafale sur la boutique épuise son propre pool, jamais celui de la caisse.

| Service | Trafic | Pool PgBouncer (configuration cible) |
| --- | --- | --- |
| `api-ops` | Caisse, ERP, mobile, webhooks de paiement | 30 connexions |
| `api-shop` | Boutique publique et comptes clients | 10 connexions |
| `worker` | Outbox, jobs, PDF, imports | 8 connexions |
| `reporting` | Rapports et exports, sur la réplique | 4 connexions |

**Priorités et délestage.** Chaque route déclare une priorité. Quand un service sature (file d'attente du pool ou latence de la boucle d'événements au-delà de 100 ms), il refuse d'abord le trafic le moins prioritaire avec `503` et `Retry-After`, au lieu de ralentir tout le monde.

| Priorité | Trafic | En saturation |
| --- | --- | --- |
| P0 | Vente en caisse, paiements | Jamais délesté |
| P1 | Synchronisation mobile, webhooks de paiement | Mis en attente, le client réessaie |
| P2 | Écrans ERP, checkout de la boutique | Attente limitée à 1 s, puis `503` |
| P3 | Navigation et recherche boutique | Cache et CDN, puis `503` |
| P4 | Rapports, exports, imports | Mis en file, exécutés hors pointe |

**Modèle d'exécution Node.js.** Node n'utilise qu'un cœur par processus : chaque service lance **un processus par cœur** disponible. Le pool de threads (`UV_THREADPOOL_SIZE`) est relevé à 16 pour le hachage, la compression et les fichiers. Le coût d'Argon2id est réglé pour environ 50 ms par hachage, mesuré sur le serveur réel. Les réponses sont sérialisées par schéma (Fastify), compressées par Caddy, et les corps limités à 1 Mo (5 Mo pour la synchronisation).

**Calendrier d'exploitation.** Jobs lourds entre 1 h et 5 h. Préchauffage des caches avant l'ouverture. Aucune mise en production pendant les périodes critiques (veille de l'Aïd, soirées de Ramadan, fin de mois) sauf correctif urgent.

**Serveurs de la configuration cible (hypothèse à confirmer par les tests de charge)** : deux nœuds applicatifs de 8 vCPU et 16 Go ; deux nœuds de base de 8 vCPU, 32 Go et disques NVMe, de taille identique puisque la réplique doit pouvoir devenir primaire ; un petit nœud témoin pour le quorum de bascule.

## Choix technologiques

La pile reste TypeScript de bout en bout : un seul langage pour l'API, les workers, l'ERP, le site et le mobile, et des types partagés entre tous. Chaque choix ci-dessous sert une contrainte du modèle de données : verrous, partitionnement, contraintes d'exclusion, numeric, PostGIS.

| Couche | Choix | Pourquoi | Écarté |
| --- | --- | --- | --- |
| Runtime | Node.js 24 LTS, TypeScript `strict` | Un langage pour tout le produit, types partagés | — |
| Framework | NestJS 11 + adaptateur **Fastify** | Modules, injection, guards, intercepteurs ; Fastify encaisse nettement plus de requêtes qu'Express | Express (plus lent), Hono (trop peu structurant pour un ERP) |
| Accès base | **Kysely** (query builder typé) + SQL explicite | Garde la main sur `FOR UPDATE`, `SKIP LOCKED`, CTE, fonctions SQL ; types générés depuis la base (`kysely-codegen`) | Prisma (verrous, partitions, exclusions mal couverts), TypeORM |
| Migrations | Fichiers **SQL purs** versionnés (dbmate) + lint **Squawk** | La base est la source du schéma ; Squawk bloque les migrations dangereuses (verrou long, index non concurrent) | Migrations générées par ORM |
| Pool | **PgBouncer** en mode transaction | Des centaines de connexions applicatives, 30 à 50 connexions PostgreSQL réelles | Connexions directes |
| Validation | **Zod** dans un paquet `contracts` partagé | Une définition sert à la validation, aux types et à l'OpenAPI | class-validator (types dupliqués) |
| Files et planification | **BullMQ** sur Redis 7 / Valkey 8 | Retries, priorités, délais, jobs planifiés, file morte | RabbitMQ / Kafka (surdimensionnés en V1) |
| Cache et temps réel | Redis + **Socket.IO** (adaptateur Redis) | Salles par agence ou tournée, reconnexion automatique | Polling |
| Stockage fichiers | API **S3** (URL pré-signées) | Aucun fichier ne transite par l'API ; fournisseur interchangeable | Disque local du serveur |
| PDF | **Gotenberg** (Chromium en conteneur) | Gabarits HTML FR/AR avec RTL, rendu fidèle | Génération PDF bas niveau |
| Montants | **decimal.js** dans un objet `Money` | Le driver renvoie `numeric` en chaîne ; jamais de `number` pour l'argent | Flottants JS |
| Auth | JWT courts (ES256) + refresh opaque avec rotation, **Argon2id** | Révocation par session et par appareil | Sessions serveur seules (mobile hors ligne) |
| Observabilité | **OpenTelemetry** → Grafana (Prometheus, Loki, Tempo) + **Sentry** | Traces de l'API au SQL et aux jobs | Logs texte non structurés |
| Tests | **Vitest**, **Testcontainers** (vrai PostgreSQL), **k6**, fast-check | Les invariants se testent sur une vraie base | Mocks de la base |
| Monorepo | **pnpm** workspaces + **Turborepo** | Builds incrémentaux, paquets partagés | Dépôts séparés |
| Livraison | Docker, Caddy (TLS auto), GitHub Actions, registre GHCR | Simple à opérer sur VPS | Kubernetes en V1 |
| Haute disponibilité base | Patroni + etcd + HAProxy | Bascule automatique du primaire ; les écritures suivent le primaire sans adresse en dur | Bascule manuelle (trop lente un jour de pointe) |
| Redis | Deux instances : cache (éviction LRU) et files (sans éviction, AOF) | Le cache peut perdre des clés, les files jamais | Instance unique partagée |
| Caisse | Application installée (Tauri) + SQLite chiffré | Vente hors ligne ; pilotage de l'imprimante, du tiroir et du lecteur de codes-barres | Simple page web (pas de mode hors ligne fiable) |
| Hébergement | Fournisseur local en Algérie (deux sites au palier 2) | Loi sur les données personnelles, latence vers les magasins, indépendance vis-à-vis des liaisons internationales | Cloud à l'étranger (transfert soumis à autorisation) |

L'application ne dépend que de l'API S3, de PostgreSQL et de variables d'environnement : changer de fournisseur d'hébergement local ne demande aucune modification de code.

## Monolithe modulaire et structure du dépôt

Le backend est découpé en **19 modules métier**, chacun propriétaire de ses tables. Un module n'écrit **que** dans ses propres tables ; pour agir sur celles d'un autre, il appelle l'API publique de ce module, dans la même transaction.

| Module | Tables possédées | Appelle (synchrone, même transaction) |
| --- | --- | --- |
| `platform` (noyau partagé) | `core.document_sequences`, `attachments`, `outbox_events`, `idempotency_keys`, `settings` | — |
| `organization` | `core.companies`, `branches`, `stores`, `warehouses`, `departments` | platform |
| `identity` | `core.users`, `roles`, `permissions`, `user_role_assignments`, `devices`, `sessions` | organization |
| `catalog` | produits, variantes, unités, codes-barres, traductions, taxes | platform |
| `pricing` | listes de prix, promotions, coupons, dérogations | catalog (le profil client est fourni par l'appelant) |
| `inventory` | tout le schéma `inventory` | catalog |
| `purchasing` | tout le schéma `purchasing` | inventory, finance |
| `sales` | clients, commandes, factures, retours, compte client | pricing, inventory, finance, platform |
| `pos` | tout le schéma `pos` | sales, finance |
| `finance` | tout le schéma `finance` | platform |
| `distribution` | schémas `distribution` + `tracking` | inventory, sales, finance |
| `ecommerce` | tout le schéma `ecommerce` | sales, pricing, inventory |
| `artisan` | tout le schéma `artisan` | sales (fiche client), pricing (attribution du tarif artisan à la vérification) |
| `hr` / `payroll` | schéma `hr` (deux modules : administration et paie) | finance (paiement des salaires) |
| `crm` | schéma `crm` | — |
| `notification` | schéma `notification` | — |
| `audit` | schéma `audit` | — |
| `reporting` | schéma `reporting` (alimenté par événements uniquement) | — |
| accounting | schéma accounting (plan de comptes, écritures, périodes) + adaptateur de facture électronique | — (alimenté uniquement par événements) |

**Règles de frontière**, vérifiées en CI par `dependency-cruiser` :

- Chaque module expose un seul point d'entrée (`index.ts`) : ses services publics et ses types. Importer un fichier interne d'un autre module fait échouer le build.
- Les dépendances suivent le tableau et ne forment **aucun cycle**. Quand un module doit réagir à un autre sans en dépendre (reporting, notification, artisan stats), il passe par un **événement**.
- **Synchrone** quand la cohérence doit être atomique : vente + stock + caisse dans une même transaction. **Événement** quand quelques secondes de décalage sont acceptables : notification, agrégat, cache, PDF.
- La **lecture** croisée passe par des requêtes déclarées dans le module propriétaire (read models) ; aucun module ne lit directement les tables d'un autre dans son propre code SQL.

**Structure du monorepo**

```text
apps/
  api/            # NestJS : déployé en api-ops (caisse, ERP, mobile, webhooks) et api-shop (boutique)
  worker/         # NestJS sans HTTP : consommateurs BullMQ, jobs planifiés, relais outbox
  realtime/       # passerelle Socket.IO
  erp/            # React (Vite)
  pos/            # caisse installée (Tauri + SQLite), mode hors ligne
  shop/           # site e-commerce (Next.js, rendu serveur pour le SEO)
  mobile/         # React Native (Expo), application distributeur
packages/
  modules/        # les 19 modules métier (domain, application, infrastructure)
  sync-engine/    # protocole de synchronisation partagé par la caisse et le mobile
  contracts/      # schémas Zod, DTO, codes d'erreur, statuts, événements
  api-client/     # SDK TypeScript généré depuis l'OpenAPI
  db/             # migrations SQL, types Kysely générés, seeds, fonctions SQL
  kernel/         # Money, Quantity, ids UUIDv7, Result, horloge, contexte de requête
  config/         # eslint, tsconfig, dependency-cruiser partagés
infra/
  docker/  caddy/  haproxy/  patroni/  grafana/  k6/
docs/
  adr/  runbooks/
```

`api`, `worker` et `realtime` sont **la même image Docker** lancée avec une commande différente : un seul build, une seule version de code en production.

## Architecture interne d'un module

Chaque module suit les **mêmes quatre couches**, et les dépendances vont toujours vers l'intérieur. Les règles métier vivent dans le domaine, en TypeScript pur, testables sans base ni HTTP.

| Couche | Contenu | Peut dépendre de |
| --- | --- | --- |
| `interface` | Controllers HTTP, gateways WebSocket, processeurs de jobs, handlers d'événements. Validation Zod, mapping DTO, rien d'autre. | application |
| `application` | Un fichier par use case (`ConfirmPosSale`, `SubmitRouteReconciliation`). Ouvre la transaction, vérifie les droits métier, orchestre, écrit l'outbox. Requêtes de lecture séparées. | domain, ports |
| `domain` | Entités, objets valeur (`Money`, `Quantity`), politiques pures : calcul de prix, taxes, machine à états de commande, calcul de paie. Aucun import de framework. | kernel |
| `infrastructure` | Repositories Kysely, appels SQL (`inventory.move_stock`), adaptateurs externes (SMS, paiement, S3). Implémente les ports. | domain, kernel |

**CQRS léger.** Les **commandes** passent par le domaine et une transaction. Les **lectures** (listes, écrans, recherches) sont des requêtes SQL directes qui renvoient le DTO attendu, sans reconstruire d'entités : c'est là que se gagne la performance des écrans ERP.

**Exemple : une vente en caisse.** Un use case, une transaction ; le stock et la trésorerie sont appelés via l'API publique de leur module, dans la même transaction.

```typescript
@UseCase()
export class ConfirmPosSale {
  constructor(
    private readonly uow: UnitOfWork,              // transaction + contexte RLS
    private readonly pricing: PricingApi,          // module pricing (public)
    private readonly inventory: InventoryApi,      // module inventory (public)
    private readonly finance: FinanceApi,          // module finance (public)
    private readonly orders: OrderRepository,
    private readonly sessions: PosSessionRepository,
  ) {}

  async execute(cmd: ConfirmPosSaleCommand, ctx: RequestContext): Promise<PosSaleResult> {
    return this.uow.run(ctx, { idempotencyKey: cmd.idempotencyKey }, async (tx) => {
      const session = await this.sessions.getOpenForUpdate(tx, cmd.terminalId);   // 409 si fermée
      const priced = await this.pricing.priceLines(tx, cmd.lines, session.priceContext(cmd.customer));

      const order = Order.createPos({ session, customer: cmd.customer, lines: priced });  // règles du domaine
      await this.orders.insert(tx, order);

      // lignes triées par variant_id à l'intérieur de l'API : pas d'interblocage
      await this.inventory.issueForSale(tx, { from: session.storeLocationId, order });
      await this.finance.recordPayments(tx, { order, payments: cmd.payments, cashAccountId: session.cashAccountId });

      tx.outbox.publish('sales.order.completed', { orderId: order.id, channel: 'POS' });
      return PosSaleResult.from(order);
    });   // COMMIT ici — ou ROLLBACK complet : aucune vente sans stock ni argent
  }
}
```

**Ce que `UnitOfWork.run` garantit** : vérification et enregistrement de la clé d'idempotence, `BEGIN`, positionnement du contexte RLS et des timeouts, propagation de la transaction par `AsyncLocalStorage`, écriture des événements outbox avant le `COMMIT`, et nouvel essai automatique sur interblocage ou conflit de sérialisation.

## Couche données

Toutes les écritures passent par `UnitOfWork`, en isolation **READ COMMITTED** avec des verrous explicites et des mises à jour conditionnelles. C'est le réglage qui tient le mieux la charge sur les lignes très sollicitées (stock, séquences, caisses).

**Début de chaque transaction applicative**

```sql
BEGIN;
SELECT set_config('app.company_id', $1, true),   -- périmètre lu par les politiques RLS
       set_config('app.branch_ids', $2, true),
       set_config('app.user_id',    $3, true),   -- lu par les triggers d'audit
       set_config('app.request_id', $4, true);   -- relie l'audit à la trace
SET LOCAL statement_timeout = '5s';              -- 60s dans les workers
SET LOCAL lock_timeout      = '2s';
```

**Règles de transaction**

- **Aucun appel réseau dans une transaction** : pas de HTTP, pas de S3, pas de SMS. Ce qui doit sortir passe par l'outbox.
- **Ordre de verrouillage fixe** : sessions de caisse, puis lignes de stock triées par `(location_id, variant_id)`, puis comptes de trésorerie, puis `document_sequences` **en dernier** (verrou le plus court).
- **Nouvel essai automatique** (3 fois, délai aléatoire) sur `40P01` (interblocage) et `40001` (sérialisation), uniquement pour les use cases idempotents.
- `SERIALIZABLE` réservé à quelques cas (clôture de paie, clôture de période), toujours avec nouvel essai.
- `idle_in_transaction_session_timeout = 10s` côté serveur : une transaction oubliée ne bloque jamais la base.

**Connexions.** Chaque processus a un pool `pg` de 10 à 20 connexions vers PgBouncer (mode transaction, `max_prepared_statements` activé). PgBouncer en ouvre 30 à 50 vers PostgreSQL. Le contexte RLS utilise `set_config(…, true)` justement parce qu'il ne survit pas à la transaction, donc fonctionne avec ce mode.

**Lecture.** Un second handle `readDb` est prévu dès la V1 pour les rapports et exports. Il pointe vers la base principale au départ, puis vers un réplica sans changer le code. Les écrans qui affichent une donnée juste écrite lisent toujours sur la base principale.

**Types métier en TypeScript**

- `numeric` arrive en chaîne et devient `Money` ou `Quantity` (decimal.js). Arrondi au centime uniquement en fin de calcul, règle unique dans `kernel`.
- `timestamptz` circule en ISO 8601 UTC. Les bornes de « journée métier » (clôtures, rapports quotidiens) sont calculées en `Africa/Algiers`.
- Identifiants générés par l'application en **UUIDv7** : l'identifiant d'un document est connu avant l'insertion, y compris sur le mobile hors ligne.

**Migrations**

1. Fichier SQL relu en revue, linté par Squawk (refuse `CREATE INDEX` non concurrent, `ALTER` bloquant, `NOT NULL` sans défaut sur une grosse table).
2. Pattern **expand / contract** : ajouter, écrire des deux côtés, reprendre les données, basculer, supprimer dans une version suivante.
3. Exécutées par un job de déploiement dédié, avec le rôle `app_owner`, **avant** le redémarrage des conteneurs. L'API ne possède jamais les droits DDL.
4. Après chaque migration, `kysely-codegen` régénère les types ; la CI échoue si les types committés ne correspondent plus.

**Ajouts au modèle de données v2.0** exigés par le backend :

| Ajout | Raison |
| --- | --- |
| `core.consumed_events (event_id, consumer, processed_at)`, clé `(event_id, consumer)` | Chaque consommateur d'événements traite un événement une seule fois, même rejoué |
| `updated_at` indexé + `deleted_at` (pierre tombale) sur les tables synchronisées vers le mobile | Le mobile doit apprendre les suppressions, pas seulement les ajouts |
| `key_version smallint` à côté de chaque colonne `*_enc` | Rotation de la clé de chiffrement sans tout déchiffrer d'un coup |
| `price_lists.version` incrémenté à chaque changement de prix | Le mobile sait si ses prix préchargés sont encore valides |
| `core.feature_flags (key, company_id, branch_id, enabled)` | Activation progressive d'une fonctionnalité par agence |

## PostgreSQL sous forte charge

Sous charge, une base OLTP ralentit presque toujours pour les mêmes raisons : quelques **lignes chaudes** que tout le monde verrouille, des **soldes recalculés** à chaque lecture, des **index manquants** et des tables qui **gonflent** faute d'entretien. Chacune a une réponse précise dans ce modèle.

**Lignes chaudes**

| Ligne chaude | Risque | Traitement |
| --- | --- | --- |
| `stock_balances` des meilleures ventes | Files d'attente de verrous en pointe | `UPDATE` conditionnel atomique, transactions sous 50 ms, lignes triées par `(location_id, variant_id)` |
| `document_sequences` | Une seule ligne par type et par année sérialise toutes les factures de la société | **Une série par établissement ou par caisse** (`series` = code de l'établissement), numérotation continue dans chaque série ; principe à valider par le comptable |
| Solde client | Deux commandes simultanées passent le contrôle de crédit | Nouvelle table `sales.customer_balances`, verrouillée avant le contrôle |
| Solde de trésorerie | `SUM` sur un journal de plus en plus long | Nouvelle table `finance.cash_account_balances`, mise à jour dans la transaction de l'écriture ; chaque tiroir de caisse est un compte distinct, donc aucune ligne partagée entre caisses |
| Coupons | Limite d'utilisation dépassée en concurrence | Compteur `coupons.used_count` incrémenté sous condition |
| Compteurs de tableau de bord | Une ligne mise à jour par chaque vente | Interdits dans les transactions : alimentés par événements |

```sql
-- Crédit client : verrou sur le solde AVANT le contrôle (une seule commande à la fois par client)
SELECT balance, credit_limit
FROM sales.customer_balances cb JOIN sales.customers c ON c.id = cb.customer_id
WHERE cb.customer_id = $1
FOR UPDATE OF cb;
-- si balance + montant_commande > credit_limit : CREDIT_LIMIT_EXCEEDED
UPDATE sales.customer_balances SET balance = balance + $2, version = version + 1 WHERE customer_id = $1;

-- Coupon : réservation atomique d'une utilisation
UPDATE catalog.coupons SET used_count = used_count + 1
WHERE id = $1 AND (max_uses IS NULL OR used_count < max_uses)
RETURNING used_count;          -- 0 ligne = coupon épuisé
```

Chaque nuit, un job compare chaque solde projeté à la somme de son journal et lève une alerte au premier centime d'écart.

**Mises à jour HOT.** `stock_balances` est mise à jour en permanence. Avec `fillfactor = 85` et **aucun index sur `on_hand` ni `reserved`**, PostgreSQL réécrit la ligne dans la même page sans toucher aux index : moins d'écritures, moins de gonflement. Même réglage pour `customer_balances`, `cash_account_balances` et `carts`.

**Règles d'indexation**

- **Toute clé étrangère est indexée.** PostgreSQL ne le fait pas seul ; une requête de CI sur le catalogue système fait échouer le build si une clé étrangère n'a pas d'index.
- Index composites qui commencent par `company_id` ou `branch_id`, la colonne de périmètre présente dans presque chaque requête.
- Index partiels pour les files de travail (`WHERE status IN ('PENDING','CONFIRMED')`), index couvrants (`INCLUDE`) pour les listes les plus consultées, BRIN pour les grandes tables triées par date, GIN trigram pour la recherche.
- Revue mensuelle de `pg_stat_user_indexes` : un index jamais lu est supprimé, car il ralentit chaque écriture.

**RLS sans coût caché.** Les politiques lisent le contexte avec `(SELECT current_setting('app.company_id')::uuid)` : la sous-requête est évaluée une fois par requête, pas une fois par ligne. Aucune fonction applicative dans une politique. Les plans d'exécution des requêtes critiques sont vérifiés avec RLS active.

**Tables à fort renouvellement**

| Table | Stratégie |
| --- | --- |
| `core.outbox_events` | Partition par jour ; une partition dont tous les événements sont publiés depuis 7 jours est supprimée d'un bloc |
| `core.idempotency_keys` | Partition par jour, rétention 7 jours |
| `audit.sync_operations` | Partition par mois, rétention 12 mois |
| `stock_balances`, `carts`, soldes projetés | Autovacuum agressif par table (`autovacuum_vacuum_scale_factor` = 0,02, `autovacuum_analyze_scale_factor` = 0,01) |

**Réglages de la configuration cible** (serveur de 32 Go, disques NVMe ; à ajuster après les tests de charge)

| Paramètre | Valeur | Raison |
| --- | --- | --- |
| `shared_buffers` | 8 Go | Environ 25 % de la mémoire |
| `effective_cache_size` | 24 Go | Cache du système inclus |
| `work_mem` | 32 Mo | Tris et jointures en mémoire sans risque de saturation |
| `maintenance_work_mem` | 1 Go | Index et vacuum rapides |
| `max_connections` | 150 | Les clients passent par PgBouncer |
| `random_page_cost` | 1.1 | Disques NVMe |
| `jit` | off | Inutile, voire coûteux, pour des requêtes OLTP courtes |
| `max_wal_size` / `checkpoint_timeout` | 8 Go / 15 min | Points de contrôle espacés et lissés |
| `synchronous_standby_names` | `ANY 1 (*)` | Aucune vente validée n'est perdue en cas de bascule |
| `idle_in_transaction_session_timeout` | 10 s | Une transaction oubliée ne bloque jamais la base |
| `log_min_duration_statement` | 200 ms | Toute requête lente est journalisée |
| `track_io_timing`, `pg_stat_statements` | on | Diagnostic des lenteurs |

## Authentification et autorisation

Un seul service d'identité sert l'ERP, le mobile et la boutique. Les jetons sont courts et révocables. Les permissions ne sont **jamais** dans le jeton : elles sont résolues à chaque requête depuis un cache invalidé par événement.

| Surface | Jeton d'accès | Jeton de renouvellement | Particularités |
| --- | --- | --- | --- |
| ERP web | JWT ES256, 15 min, en mémoire | Opaque, cookie `HttpOnly` `Secure` `SameSite=Strict`, 12 h glissantes | MFA TOTP obligatoire pour les rôles sensibles |
| Mobile distributeur | JWT 15 min | Opaque, Keychain / Keystore, lié à l'appareil, 30 jours | Appareil révocable : révocation = effacement des données locales à la connexion suivante |
| Boutique (clients, artisans) | JWT 15 min, audience `WEB` | Cookie, 30 jours | Aucune permission ERP possible sur cette audience |
| Caisse | JWT 15 min, émis pour le poste | Jeton d'appareil lié au poste enregistré, 30 jours | Caissier identifié par PIN personnel sur le poste ; verrouillage après 2 minutes d'inactivité ; vente possible hors ligne |

**Contenu du jeton d'accès** : `sub` (utilisateur), `sid` (session), `did` (appareil), `aud`, `cid` (société active), `pv` (version des permissions). Rien d'autre.

**Rotation du renouvellement.** Chaque usage émet un nouveau jeton et invalide l'ancien. Si un ancien jeton est réutilisé (vol probable), toute la famille de sessions est révoquée et un événement de sécurité est écrit.

**Chaîne de contrôle d'une requête**

1. `AuthGuard` : signature, expiration, session non révoquée (liste de révocation en Redis jusqu'à expiration du jeton).
2. `ContextInterceptor` : construit le `RequestContext` (utilisateur, société, agences autorisées, appareil, langue, trace).
3. `PermissionGuard` : lit la permission déclarée sur la route et son périmètre, par exemple `@RequirePermission('stock.adjust', { scope: 'branch', from: 'body.branchId' })`. Les permissions effectives viennent du cache `perm:{userId}:{pv}`, sinon de la requête sur `user_role_assignments`.
4. Le **use case** vérifie les règles métier : approbateur différent du demandeur, plafond de remise, périmètre du document lui-même.
5. **PostgreSQL RLS** filtre en dernier recours si une requête a oublié un filtre.

Changer un rôle incrémente `pv` : la requête suivante recharge les droits, sans attendre l'expiration du jeton.

**Actions sensibles (confirmation renforcée).** Remboursement au-dessus d'un seuil, dérogation de prix, ajustement de stock, validation d'écart de caisse ou de tournée, approbation de paie. Elles exigent une ré-authentification de moins de 5 minutes, ou en caisse le **code PIN d'un responsable**. L'identité de l'approbateur est enregistrée dans l'audit avec le motif.

**Protection des connexions.** Limitation par identifiant et par IP (fenêtre glissante Redis), blocage progressif, mots de passe en Argon2id, comparaison en temps constant.

**Appels sans utilisateur.** Les workers utilisent un contexte système explicite (`actor = system:<job>`), jamais un faux utilisateur. Les webhooks entrants sont authentifiés par signature HMAC du fournisseur et horodatage.

## Contrat d'API

L'API est en **REST JSON**, découpée en quatre surfaces dans la même application. Chacune a ses guards, ses limites de débit et des réponses taillées pour son client.

| Surface | Préfixe | Client | Caractéristiques |
| --- | --- | --- | --- |
| ERP | `/erp/v1` | Back-office React | Listes riches, filtres, exports asynchrones |
| Mobile | `/mobile/v1` | Application distributeur | Charges compactes, synchronisation par lots, version minimale de l'app |
| Boutique | `/shop/v1` | Site et app e-commerce | Catalogue public cacheable, panier, checkout, compte client |
| Webhooks | `/webhooks/{fournisseur}` | Paiement, transporteurs, SMS | Signature vérifiée, réponse immédiate, traitement asynchrone |

**Conventions**

- Ressources au pluriel ; actions métier en sous-ressource verbale : `POST /erp/v1/orders/{id}/confirm`, `POST /erp/v1/routes/{id}/reconciliation/submit`. Jamais un `PATCH status`.
- Montants et quantités **en chaînes décimales** (`"1250.00"`) avec la devise ; dates en ISO 8601 UTC ; identifiants UUIDv7.
- Pagination **par curseur** (`?limit=50&cursor=…`, maximum 200) ; filtres et tris sur liste blanche.
- **Concurrence optimiste** : `ETag` = `version` de la ressource, `If-Match` obligatoire sur toute modification d'une fiche éditable.
- **Idempotence** : en-tête `Idempotency-Key` obligatoire sur tout `POST` qui touche au stock ou à l'argent. Même clé et même corps : la réponse stockée est renvoyée. Même clé et corps différent : `409`.
- Langue des messages par `Accept-Language` (`fr`, `ar`) ; les clients traduisent à partir du `code`, jamais du texte.

**Format d'erreur** (RFC 9457, `application/problem+json`) avec un code métier stable :

```json
{
  "type": "https://api.exemple.dz/errors/STOCK_INSUFFICIENT",
  "title": "Stock insuffisant",
  "status": 422,
  "code": "STOCK_INSUFFICIENT",
  "detail": "2 disponibles, 5 demandés",
  "meta": { "variantId": "0193…", "available": "2.000", "requested": "5.000" },
  "traceId": "4bf92f3577b34da6a3ce929d0e0e4736"
}
```

| Statut | Usage |
| --- | --- |
| 400 | Corps invalide (détail par champ dans `errors[]`) |
| 401 / 403 | Non authentifié / permission ou périmètre insuffisant |
| 404 | Introuvable **ou hors périmètre** (on ne révèle pas l'existence) |
| 409 | Conflit : version obsolète, clé d'idempotence réutilisée, session de caisse fermée |
| 412 | `If-Match` absent ou périmé |
| 422 | Règle métier : `STOCK_INSUFFICIENT`, `PRICE_CHANGED`, `CREDIT_LIMIT_EXCEEDED`, `APPROVAL_REQUIRED` |
| 426 | Version de l'application mobile trop ancienne |
| 429 | Limite de débit, avec `Retry-After` |

Le **registre des codes d'erreur** vit dans `packages/contracts` : un code ajouté est un code documenté et traduit.

**OpenAPI et SDK.** Les schémas Zod génèrent l'OpenAPI 3.1, qui génère `packages/api-client` (openapi-typescript + openapi-fetch). L'ERP, la boutique et le mobile utilisent ce SDK : une rupture de contrat casse leur compilation en CI, pas la production. `oasdiff` bloque toute modification incompatible dans une version publiée.

**Versioning.** Les ajouts restent dans `v1`. Une rupture crée `v2` pour la seule surface concernée ; `v1` est maintenue au moins 6 mois pour le mobile, car d'anciennes versions de l'application tournent sur le terrain. Le mobile envoie `X-App-Version` ; sous la version minimale, l'API répond `426` et l'application impose la mise à jour.

## Flux critiques de bout en bout

Les huit flux ci-dessous concentrent l'essentiel du risque : ils touchent au stock, à l'argent ou aux deux. Chacun a une frontière de transaction unique et une clé d'idempotence.

| Flux | Transaction (tout ou rien) | Idempotence | Événement émis | Cible p95 |
| --- | --- | --- | --- | --- |
| Vente en caisse | commande + lignes + ticket + sortie STORE → CUSTOMER + paiements + écritures tiroir (+ facture) | clé générée par la caisse | `sales.order.completed` | 300 ms |
| Checkout web / mobile | commande PENDING + lignes figées + réservations + panier converti | `Idempotency-Key` + `orders.client_ref` | `sales.order.placed` | 500 ms |
| Webhook de paiement | réception brute seule ; puis, dans le worker : paiement CONFIRMED + affectation + commande CONFIRMED | `provider_ref` unique | `finance.payment.confirmed` | réponse < 200 ms |
| Expiration des réservations | lots de 200 réservations, `SKIP LOCKED`, `reserved` décrémenté | statut ACTIVE → EXPIRED | `inventory.reservation.expired` | job chaque minute |
| Chargement véhicule | transfert validé + mouvements WAREHOUSE → VEHICLE + réservations rattachées au véhicule | statut du transfert | `distribution.route.loaded` | 1 s |
| Vente terrain (hors ligne) | une transaction **par opération** synchronisée | `(device_id, client_operation_id)` | `sales.order.completed` | 2 s par lot de 50 |
| Clôture de tournée | rapprochement calculé depuis le journal + déchargement + transfert portefeuille → coffre | statut de la tournée | `distribution.route.reconciled` | 1 s |
| Paie | calcul par lot dans le worker, puis clôture `SERIALIZABLE` qui fige les bulletins | statut du lot | `payroll.run.closed` | job |

**Vente en caisse, étape par étape**

1. La caisse génère l'UUIDv7 de la vente et l'utilise comme `Idempotency-Key`. Une coupure suivie d'un renvoi ne crée jamais deux ventes.
2. Verrou de la session (`FOR UPDATE`) : elle doit être OPEN.
3. Le module pricing recalcule chaque ligne (liste de prix, palier, promotion, TVA). Un prix affiché différent d'un prix calculé renvoie `PRICE_CHANGED` avec les nouveaux prix.
4. Insertion de la commande (`POS`, `COMPLETED`), des lignes figées et du ticket.
5. `inventory.move_stock` par ligne, triées par variante ; une ligne en rupture annule toute la vente (`STOCK_INSUFFICIENT`).
6. Paiements CONFIRMED et écritures dans le compte `POS_DRAWER` de la session.
7. Facture demandée : numéro tiré de `document_sequences` **en dernier**.
8. Outbox, puis `COMMIT`. Le ticket est imprimé à partir de la réponse ; le PDF de facture est produit ensuite par le worker.

**Webhook de paiement en ligne**

1. Vérification de la signature et de l'horodatage, puis insertion de la charge brute dans `payment_attempts` (`provider_ref` unique). Réponse `200` immédiate.
2. Le worker confirme le paiement, l'affecte à la commande et passe la commande en CONFIRMED, dans une transaction.
3. Un job de rapprochement interroge le fournisseur toutes les 15 minutes pour les tentatives restées PENDING. Un webhook perdu ne laisse jamais une commande payée en attente.

**Clôture de tournée**

1. Le distributeur soumet le comptage du véhicule et l'argent déclaré ; toutes ses opérations doivent être synchronisées (aucune opération en attente).
2. Le serveur calcule le rapprochement depuis `stock_movements` et `cash_ledger_entries`, le fige dans `reconciliation_lines` et passe la tournée en SUBMITTED.
3. Le superviseur valide. Au-delà d'un seuil d'écart paramétré, une validation de niveau supérieur est requise.
4. À la validation : transfert VEHICLE\_UNLOAD, transfert d'argent portefeuille → coffre (`transfer_group_id`), écarts passés en ajustements motivés, tournée RECONCILED.

## Événements, outbox et workers

Un événement n'existe que s'il est écrit dans `core.outbox_events` **dans la même transaction** que le fait métier. Un relais le distribue ensuite à une file BullMQ **par abonné** : chaque consommateur réessaie de son côté sans bloquer les autres.

**Chaîne de distribution**

1. Le use case écrit l'événement ; un trigger `AFTER INSERT` envoie un `pg_notify('outbox')` qui réveille le relais immédiatement. Un sondage toutes les 500 ms couvre une notification perdue.
2. Le relais (dans le worker) lit par lots de 200 avec `FOR UPDATE SKIP LOCKED`, crée un job par abonné, puis marque `published_at`. Plusieurs relais peuvent tourner sans doublon.
3. Chaque consommateur insère `(event_id, consumer)` dans `core.consumed_events` dans sa propre transaction : un événement rejoué n'a aucun effet.
4. Après le nombre maximal d'essais, le job part en **file morte**, une alerte est levée et un administrateur peut le rejouer depuis Bull Board (accessible seulement sur le réseau d'administration, avec MFA).

**Format d'événement** : `{ id, type: "sales.order.completed", version: 1, occurredAt, companyId, branchId, actor, traceparent, data }`. Le nom suit `contexte.entité.verbe_au_passé`. `traceparent` prolonge la trace de la requête d'origine jusqu'au job. Un changement incompatible de `data` crée la `version` 2, et les deux coexistent le temps de migrer les consommateurs.

| File | Contenu | Concurrence | Essais | Priorité |
| --- | --- | --- | --- | --- |
| `critical` | Paiements reçus, expiration des réservations, annulation des commandes non payées | 10 | 10, exponentiel | Haute |
| `notifications` | Push, SMS, e-mail, in-app, diffusion WebSocket | 20 | 5 | Normale |
| `documents` | PDF de factures, bulletins, bons de livraison ; redimensionnement d'images | 4 | 3 | Normale |
| `integrations` | Transporteurs, fournisseur SMS, webhooks sortants | 5 | 8, exponentiel | Normale |
| `reporting` | Agrégats quotidiens, statistiques artisans, index de recherche | 2 | 5 | Basse |
| `imports-exports` | Imports CSV/XLSX, exports volumineux | 2 | 1 | Basse |

**Jobs planifiés** (planificateurs BullMQ, dédupliqués dans Redis : une seule exécution même avec plusieurs workers)

| Fréquence | Job |
| --- | --- |
| Chaque minute | Expiration des réservations ; relance des paiements PENDING de plus de 15 min |
| Toutes les 15 min | Rapprochement avec le fournisseur de paiement ; contrôle du retard de l'outbox |
| Chaque nuit | Agrégats `reporting`, photo du stock, palier ARTISAN\_PREMIUM, purge des clés d'idempotence expirées |
| Chaque mois | Création des partitions des 3 mois suivants ; suppression des partitions hors rétention (GPS, notifications) |
| Chaque mois | Vérification automatique d'une restauration de sauvegarde |

**Arrêt propre.** À chaque déploiement, le worker cesse de prendre des jobs, termine ceux en cours (30 s maximum), puis s'arrête. Un job interrompu est repris par un autre worker : tous les jobs sont idempotents.

## Synchronisation mobile hors ligne

Le serveur fait toujours foi. Le mobile envoie des **opérations** (des intentions horodatées), jamais des lignes de table, et reçoit en retour des **jeux de données** filtrés sur son périmètre. La vente terrain est sûre hors ligne parce que le stock du véhicule n'est vendu que par son distributeur.

**Envoi (push)** — `POST /mobile/v1/sync/push`, lots de 50 opérations au plus, dans l'ordre de saisie.

```json
{
  "deviceId": "0193…",
  "operations": [{
    "opId": "0193a1…",                    
    "type": "FIELD_SALE",
    "deviceTime": "2026-12-07T10:42:13+01:00",
    "priceListVersion": 42,
    "payload": { "routeId": "…", "stopId": "…", "customerId": "…", "lines": […], "payments": […] }
  }]
}
```

- Chaque opération est traitée dans **sa propre transaction** : une opération refusée ne bloque pas les suivantes, sauf dépendance explicite (un paiement sur une vente refusée est refusé aussi).
- `INSERT … ON CONFLICT (device_id, client_operation_id) DO NOTHING` dans `audit.sync_operations` : une opération déjà traitée renvoie son résultat stocké.
- Réponse par opération : `APPLIED` (avec les identifiants et numéros serveur), `REJECTED` (motif et code), ou `CONFLICT` (résolution par un superviseur).

**Réception (pull)** — `GET /mobile/v1/sync/pull?since=<curseur>&sets=catalog,prices,customers,route,vehicle_stock`

| Jeu | Contenu | Rafraîchissement |
| --- | --- | --- |
| `catalog` | Variantes actives, unités, codes-barres, libellés FR/AR | Incrémental |
| `prices` | Prix de la liste du distributeur + `version` + date de validité | Incrémental |
| `customers` | Clients de la zone, plafond et encours de crédit | Incrémental |
| `route` | Tournée du jour, arrêts, commandes à livrer | Complet au démarrage, puis incrémental |
| `vehicle_stock` | Solde serveur du véhicule | Complet après chaque push |

**Curseur.** Chaque jeu avance sur le couple `(updated_at, id)`, et les suppressions arrivent par `deleted_at`. Une transaction longue peut valider une ligne avec un `updated_at` antérieur au curseur déjà envoyé. Pour ne rien perdre, chaque pull **relit une fenêtre de 5 minutes** avant le curseur ; le mobile applique les lignes par `(id, version)`, donc les doublons sont sans effet.

**Règles de conflit**

| Situation | Décision |
| --- | --- |
| Prix préchargé périmé mais encore valide à `deviceTime` | Accepté au prix préchargé : le client a payé ce prix, l'écart est tracé |
| Prix préchargé déjà invalide à `deviceTime` | `CONFLICT`, validation du superviseur |
| Stock véhicule insuffisant côté serveur | `CONFLICT` : écart de stock à expliquer lors du rapprochement |
| Plafond de crédit dépassé | `REJECTED` si vente à crédit ; acceptée si payée comptant |
| `deviceTime` incohérent (plus de 24 h d'écart) | Accepté, marqué pour contrôle ; l'heure serveur fait foi |
| Appareil révoqué | `401`, opérations conservées pour examen, données locales effacées |

**Garde-fous côté mobile** : base SQLite chiffrée ; durée maximale hors ligne paramétrable (par exemple 48 h), au-delà de laquelle une synchronisation est exigée avant toute nouvelle vente ; numéros de ticket provisoires préfixés par l'appareil, remplacés par le numéro légal à la synchronisation.

## Résilience, haute disponibilité et caisse hors ligne

Aucune panne isolée ne doit faire perdre une vente. En V1, sur un serveur unique, ce sont la **caisse hors ligne** et l'**archivage continu de la base** qui le garantissent. Au palier 2, la production passe sur **deux sites**, avec une base **répliquée de façon synchrone et une bascule automatique**. Les mécanismes ci-dessous décrivent cette configuration cible ; la reprise de la V1 est décrite dans la section Déploiement V1.

**Haute disponibilité de la base**

- **Patroni** pilote un primaire et une réplique, avec un quorum etcd à trois membres (les deux nœuds de base et un petit nœud témoin). En cas de perte du primaire, la réplique est promue automatiquement, en général en moins de 30 secondes.
- **Réplication synchrone** (`ANY 1`) : une vente confirmée à la caisse existe sur les deux serveurs. Aucune transaction validée n'est perdue lors d'une bascule.
- Sur chaque nœud applicatif, **HAProxy** interroge l'API de santé de Patroni : les écritures vont toujours au primaire du moment, les lectures de rapports à la réplique. Aucune adresse de base n'est écrite en dur.
- Si la réplique tombe, Patroni repasse en réplication asynchrone pour que les ventes continuent, et une alerte part immédiatement. C'est un choix assumé : la disponibilité de la caisse passe avant la redondance pendant la réparation.
- Les deux sites doivent être proches (même ville ou région) pour que la réplication synchrone n'ajoute que quelques millisecondes à chaque validation.

**Modes de panne et comportement prévu**

| Panne | Ce que voit l'utilisateur | Comportement | Reprise |
| --- | --- | --- | --- |
| Un nœud applicatif | Rien | Le répartiteur le retire, l'autre nœud absorbe la charge | Automatique |
| Base primaire | Quelques secondes d'erreurs, réessayées par les clients sans doublon (idempotence) | Promotion de la réplique, HAProxy suit le nouveau primaire | Automatique, moins d'une minute |
| Réplique | Rien | Passage temporaire en asynchrone, alerte | Reconstruction de la réplique |
| Redis de cache | Légère lenteur | Lecture directe en base | Automatique |
| Redis des files | Notifications et PDF retardés | Les événements restent 7 jours dans l'outbox et sont rejoués ; les consommateurs ignorent les doublons | Relance du relais |
| Stockage objet | Pièces jointes et PDF momentanément indisponibles | Les ventes continuent ; les PDF sont produits plus tard | Automatique |
| Internet d'un magasin | La caisse passe en mode hors ligne | Ventes enregistrées localement, synchronisées au retour du réseau | Automatique |
| Un site entier | Brève interruption | Bascule sur le second site | Automatique |
| Fournisseur de paiement en ligne | Paiement par carte en ligne indisponible | Disjoncteur ouvert, paiement à la livraison proposé | Automatique à la réouverture du disjoncteur |
| Fournisseur SMS | OTP et alertes retardés | Bascule sur un second fournisseur, ou sur push et e-mail | Automatique |

**Délais, nouvelles tentatives et disjoncteurs**

- Tout appel externe a un délai explicite (connexion 2 s, total 5 s). Sans délai, un fournisseur lent bloque des processus entiers.
- Nouvelles tentatives uniquement sur les opérations idempotentes, avec attente exponentielle et aléatoire.
- Un **disjoncteur** par fournisseur (paiement, SMS, transporteur) s'ouvre au-delà de 50 % d'échecs sur 20 appels, puis teste à nouveau après 30 s.
- Le SDK client réessaie automatiquement sur `429` et `503` en respectant `Retry-After`, **avec la même clé d'idempotence**.

**Caisse résiliente**

La caisse est une application installée sur le poste (Tauri, ou PWA installée), avec une base SQLite locale chiffrée. Elle pilote le matériel du point de vente : imprimante de tickets ESC/POS, tiroir-caisse, lecteur de codes-barres, afficheur client. C'est la raison de préférer une application installée à un simple onglet de navigateur.

1. **En ligne**, elle appelle l'API normalement et garde localement le catalogue, les codes-barres, les prix du magasin et sa session à jour.
2. **Hors ligne** (réseau ou serveur injoignable), elle continue de vendre : chaque vente devient une opération `POS_SALE` avec un UUIDv7 et un numéro de ticket provisoire propre au terminal. Paiements acceptés : espèces et carte sur TPE autonome. Ventes à crédit, coupons et dérogations de prix sont suspendus.
3. **Au retour du réseau**, les opérations remontent par le **même protocole que le mobile** (`/pos/v1/sync/push`, même moteur, même idempotence).
4. Une vente physiquement faite est toujours acceptée. Si le stock serveur est insuffisant, un ajustement est créé automatiquement, marqué « écart à expliquer » et placé dans la file de contrôle du responsable. L'invariant « stock jamais négatif » est préservé et l'écart reste traçable.
5. La durée hors ligne est plafonnée (par exemple 24 h) et le responsable est alerté dès qu'une caisse passe hors ligne plus de 15 minutes.

**Exercices de panne.** Une bascule de base, l'arrêt d'un nœud applicatif et une coupure réseau en magasin sont provoqués volontairement en préproduction chaque mois, et en production chaque trimestre hors période de pointe. Une procédure jamais testée ne fonctionne pas le jour où on en a besoin.

## Temps réel, notifications et GPS

Le temps réel ne transporte que des **signaux** produits après le `COMMIT` ; il n'écrit jamais en base. Si la passerelle tombe, rien n'est perdu : les écrans rechargent leurs données par l'API.

**Passerelle WebSocket (Socket.IO + adaptateur Redis)**

- Authentification au handshake avec le jeton d'accès ; reconnexion avec un jeton renouvelé.
- Salles : `user:{id}`, `branch:{id}`, `store:{id}`, `route:{id}`. L'abonnement à une salle vérifie la permission et le périmètre, comme une route HTTP.
- Messages légers (`{ type, id, version }`) : le client recharge la ressource par l'API. Aucune donnée sensible ne circule par ce canal.
- Usages : suivi des tournées en direct, nouvelles commandes à préparer en magasin, alertes de caisse, notifications in-app, tableaux de bord.

**Ingestion GPS**

1. Le mobile envoie ses positions par lots de 30 à 60 points (`POST /mobile/v1/tracking/positions`), uniquement si la tournée est `IN_PROGRESS`.
2. L'API valide le lot et l'insère en une seule requête multi-lignes dans la partition du jour. Les points aberrants (vitesse impossible, précision > 100 m) sont marqués, pas supprimés.
3. La dernière position est écrite dans Redis (`route:{id}:last`, expiration 10 min). La carte en direct lit Redis, **jamais la table GPS**.
4. La diffusion aux superviseurs est limitée à un message toutes les 10 secondes par tournée.

**Notifications multicanal**

| Canal | Adaptateur | Remarques |
| --- | --- | --- |
| Push | Firebase Cloud Messaging (Android et iOS) | Jetons dans `core.devices`, jetons invalides retirés automatiquement |
| SMS | Interface `SmsProvider`, fournisseur local à choisir | Changer de fournisseur = un nouvel adaptateur, aucun changement métier |
| E-mail | SMTP transactionnel | Gabarits FR/AR |
| In-app | Table `notification.notifications` + WebSocket | Historique consultable |

Le module notification décide **qui** reçoit **quoi** sur **quel** canal : règles par type d'événement, préférences de l'utilisateur, consentements (`crm.consents`) et heures calmes. Chaque envoi est journalisé dans `notification_deliveries` avec la réponse du fournisseur.

## Fichiers, PDF, imports et exports

Aucun fichier ne transite par l'API : les clients déposent et téléchargent directement sur le stockage objet par **URL pré-signées**, et l'API ne gère que les métadonnées (`core.attachments`) et les droits.

**Dépôt d'un fichier**

1. Le client demande une URL de dépôt en indiquant le type métier (photo produit, justificatif artisan, preuve de livraison). L'API vérifie la permission et renvoie une URL valable 5 minutes, limitée en taille et en type MIME.
2. Le client dépose le fichier, puis confirme. L'API vérifie la taille, la signature réelle du fichier et la somme SHA-256, puis crée la pièce jointe.
3. Les documents déposés par des tiers (artisans, candidats) passent par un antivirus (ClamAV) dans le worker avant d'être visibles.

**Lecture.** Le bucket est privé. Un téléchargement = contrôle de la permission, puis URL signée de 5 minutes. Seules les images publiées du catalogue sont servies publiquement, via un cache CDN, en variantes WebP générées par le worker.

**PDF.** Factures, avoirs, bons de livraison, bulletins de paie et tickets récapitulatifs sont produits par Gotenberg à partir de gabarits HTML (français et arabe en RTL). Une facture est générée une fois après émission, stockée, et son empreinte est enregistrée : une régénération doit produire le même contenu.

**Imports (catalogue, clients, stock initial, employés).** Indispensables pour la mise en service.

1. Dépôt CSV ou XLSX, puis validation complète dans le worker, **sans rien écrire**.
2. Rapport ligne par ligne (erreurs, doublons, créations, mises à jour) présenté à l'utilisateur.
3. Application après confirmation, par lots de 500 lignes, une transaction par lot, chaque ligne idempotente sur sa clé métier (SKU, code client, matricule).
4. Le stock initial passe par des mouvements `ADJUSTMENT → emplacement` avec un coût : jamais d'écriture directe dans les soldes.

**Exports.** Toujours asynchrones au-delà de 5 000 lignes : job, fichier déposé sur le stockage, notification avec un lien signé. Les exports lisent le handle `readDb`.

## Cache, recherche et performance

Le cache accélère les **lectures répétitives** ; il ne participe jamais à une décision qui engage le stock ou l'argent. Au moment d'une vente ou d'un checkout, prix et stock sont relus en base, dans la transaction.

| Donnée en cache | Clé Redis | Durée | Invalidation |
| --- | --- | --- | --- |
| Fiche produit publiée | `cat:{variantId}:{locale}` | 1 h | Événement `catalog.product.updated` |
| Prix résolu pour l'affichage | `price:{listId}:{v}:{variantId}` | 15 min | Incrément de `price_lists.version` |
| Permissions effectives | `perm:{userId}:{pv}` | 30 min | Nouvelle valeur de `pv` |
| Paramètres société | `settings:{companyId}` | 10 min | Événement `platform.settings.updated` |
| Sessions révoquées | `revoked:{sid}` | Durée de vie du jeton | — |
| Dernière position GPS | `route:{id}:last` | 10 min | Écrasée à chaque lot |

**Règles** : lecture puis remplissage en cas d'absence, verrou court pour qu'une seule requête recalcule une clé expirée, et repli automatique sur la base si Redis est indisponible. **Redis en panne ne bloque ni une vente ni une synchronisation.**

**Cache HTTP de la boutique.** Pages et listes de catalogue publiques avec `ETag` et `Cache-Control: s-maxage` derrière un CDN. Le panier et le compte client ne sont jamais mis en cache.

**Recherche.** En V1, PostgreSQL suffit : `tsvector` FR et AR avec `unaccent`, `pg_trgm` pour les fautes de frappe sur nom et SKU, index exact sur les codes-barres. Un moteur dédié (Meilisearch) ne sera ajouté que si les mesures l'exigent ; il serait alimenté par l'outbox.

**Budgets de performance (p95, mesurés en production)**

| Opération | p95 | p99 |
| --- | --- | --- |
| Lecture simple, fiche, liste paginée | 100 ms | 250 ms |
| Recherche catalogue | 200 ms | 400 ms |
| Vente en caisse | 300 ms | 800 ms |
| Checkout | 500 ms | 1 s |
| Push de synchronisation (50 opérations) | 2 s | 4 s |
| Tableau de bord (agrégats) | 1 s | 2 s |

Sur les flux critiques, aucune requête SQL ne doit dépasser 50 ms. Les tests d'intégration comptent les requêtes par appel d'API : une boucle de requêtes (N+1) fait échouer la CI.

## Observabilité

Un incident doit pouvoir être suivi **de l'écran au SQL en un clic** : chaque log, trace, erreur et écriture d'audit porte le même `traceId`, y compris dans les jobs déclenchés par l'outbox.

- **Logs** : JSON structuré (pino), envoyés à Loki. Champs fixes : `traceId`, `userId`, `companyId`, `branchId`, `route`, `durationMs`, `errorCode`. Téléphones, e-mails et identifiants nationaux sont masqués avant écriture.
- **Traces** : OpenTelemetry instrumente Fastify, `pg`, Redis et BullMQ ; envoi vers Tempo. La trace traverse l'outbox grâce au champ `traceparent` de l'événement.
- **Métriques** : Prometheus. Requêtes, erreurs et durées par route ; exporteurs PostgreSQL et PgBouncer ; profondeur des files ; retard de l'outbox.
- **Erreurs** : Sentry sur l'API, le worker, l'ERP, la boutique et le mobile, liées à la version déployée.
- **Métriques métier** sur un tableau de bord dédié : ventes par minute et par canal, refus pour stock insuffisant, échecs de paiement, opérations mobiles refusées, écarts de caisse et de tournée.

| Alerte | Seuil | Action |
| --- | --- | --- |
| Retard de l'outbox | > 60 s pendant 5 min | Astreinte : relais ou Redis en panne |
| File morte non vide | ≥ 1 job | Analyser, corriger, rejouer |
| p95 vente en caisse | > 800 ms pendant 5 min | Requêtes lentes, verrous |
| Taux d'erreurs 5xx | > 1 % pendant 5 min | Astreinte |
| Connexions PostgreSQL | > 80 % du maximum | PgBouncer, fuite de transaction |
| Espace disque base | > 80 % | Partitions, rétention, extension disque |
| Sauvegarde ou archivage WAL | Échec | Immédiat : la restauration est en jeu |
| Opérations mobiles refusées | > 5 % sur 1 h | Prix ou règles désynchronisés |

**Objectifs de service (V1)** : disponibilité mensuelle de l'API de 99,5 % ; 99 % des opérations mobiles appliquées en moins de 5 minutes après retour du réseau ; perte de données maximale de 15 minutes en cas de sinistre. La pile de supervision tourne hors du serveur applicatif : une panne du serveur doit rester visible.

## Sécurité

La cible est le **niveau 2 de l'OWASP ASVS**, avec un test d'intrusion externe avant la mise en production. Les contrôles ci-dessous sont des exigences de livraison, pas des options.

| Domaine | Mesure |
| --- | --- |
| Entrées | Validation Zod de chaque corps, paramètre et en-tête ; champs inconnus refusés (pas d'affectation de masse) |
| Sorties | Sérialiseurs explicites par surface : une entité n'est jamais renvoyée telle quelle |
| SQL | Requêtes paramétrées uniquement (Kysely, `sql` taggé) ; aucune concaténation de chaînes |
| Accès aux données | Guard applicatif + RLS + rôles PostgreSQL séparés (`app_api`, `app_worker`, `app_hr`, `app_readonly`, `app_owner`) |
| Transport | TLS 1.2+ via Caddy, HSTS, CORS en liste blanche par surface, cookies `Secure` `HttpOnly` `SameSite=Strict` |
| Données sensibles | Chiffrement applicatif AES-256-GCM des colonnes `*_enc` ; clé maître hors base, versionnée (`key_version`) |
| Secrets | Jamais dans le dépôt ; fichiers chiffrés (sops) ou secrets Docker ; clés différentes par environnement ; rotation planifiée |
| Abus | Limites de débit par IP, par utilisateur et par route (Redis) ; protection anti-robot sur connexion, inscription et checkout |
| Dépendances | Renovate, audit des paquets, Semgrep (analyse statique) et Trivy (images) dans la CI ; une faille critique bloque le déploiement |
| Production | Accès SSH par clé et bastion, sans mot de passe ; base jamais exposée sur Internet ; journal des accès administrateur |
| Traçabilité | Audit par trigger sur prix, ajustements, remboursements, droits, paie, clôtures ; événements de sécurité (réutilisation de jeton, élévation de droits) |

**Données personnelles.** Le système traite des données de clients, d'artisans, de salariés et des positions GPS. Les obligations légales et leurs conséquences techniques (hébergement en Algérie, délégué à la protection des données, registre, notification des violations) sont détaillées dans la section Conformité. Côté technique : consentements, rétention par partitions, masquage dans les logs, export et anonymisation d'une personne sur demande.

**Mobile.** Base locale chiffrée, jetons dans le stockage sécurisé du système, effacement à distance par révocation de l'appareil.

## Fraude et contrôle interne

Dans le commerce et la distribution, l'essentiel des pertes vient de l'intérieur : espèces non enregistrées, remises de complaisance, faux remboursements, casse fictive. Le système rend ces gestes **impossibles sans trace** et les **signale** quand ils deviennent anormaux.

| Scénario | Contrôle intégré | Indicateur surveillé |
| --- | --- | --- |
| Vente encaissée puis annulée | Annulation après paiement impossible sans PIN d'un responsable et motif ; le tiroir ne s'ouvre que sur une vente ou un comptage | Annulations par caissier et par heure |
| Écart de caisse masqué | **Comptage à l'aveugle** : le caissier saisit son comptage sans voir le montant attendu | Écarts récurrents par caissier |
| Remise de complaisance | Plafond de remise par rôle ; au-delà, PIN du responsable | Montant des remises par caissier |
| Faux remboursement | Remboursement rattaché à la vente d'origine, sur le même moyen de paiement, plafonné, approuvé par une autre personne | Remboursements sans client identifié |
| Ajustement de stock pour couvrir un vol | Motif obligatoire, photo pour la casse, validation par une autre personne | Ajustements par emplacement et par utilisateur |
| Distributeur : encaissement non déclaré ou casse fictive | Rapprochement depuis les journaux, photo de casse, crédit plafonné par vente et par client | Écarts récurrents, casse anormale |
| Distributeur : vente fictive | Position GPS de la vente comparée à l'adresse du client | Ventes enregistrées loin du client |
| Poste de caisse partagé | Poste authentifié, puis PIN personnel par caissier ; verrouillage après 2 minutes d'inactivité ; chaque action attribuée à une personne | — |
| Envoi massif d'OTP par SMS pour gonfler la facture | Limites par numéro, IP et appareil ; défi anti-robot après 2 demandes ; numéros hors Algérie refusés ; plafond quotidien de dépense SMS | Volume d'OTP par heure |
| Administrateur malveillant | MFA, séparation des tâches, droits revus chaque mois | Changements de droits et actions hors horaires |

**Journal d'audit infalsifiable.** Chaque ligne d'audit et chaque facture émise stockent l'empreinte SHA-256 de la ligne précédente et de leur propre contenu. Chaque nuit, l'empreinte finale est copiée hors de la base. Modifier ou supprimer une ligne, même avec un accès administrateur à PostgreSQL, casse la chaîne et se détecte au contrôle suivant.

**Rapport de contrôle interne.** Un job de nuit calcule ces indicateurs par caissier, par magasin et par distributeur, les compare à la médiane du groupe et envoie au responsable les cas qui s'en écartent nettement. Les seuils se règlent sans développement.

## Conformité : données, archives, facturation, paiements, comptabilité

Quatre règles algériennes pèsent directement sur l'architecture : la loi sur les données personnelles impose en pratique un **hébergement en Algérie**, les pièces comptables se gardent **10 ans**, la **facture électronique** arrive, et le **paiement par carte** devient la norme en magasin. Les points juridiques restent à valider par un juriste et un comptable.

**Données personnelles.** La loi 18-07 du 10 juin 2018 a été modifiée par la loi 25-11 du 24 juillet 2025, qui ajoute notamment un délégué à la protection des données, un registre des traitements, la journalisation et la notification des violations ([CMS](https://cms.law/en/int/expert-guides/cms-expert-guide-to-data-protection-and-cyber-security-laws/algeria2)). Le transfert de données personnelles à l'étranger est soumis à l'autorisation préalable de l'ANPDP, sauf exceptions ([Gide](https://www.gide.com/en/news-insights/protection-of-personal-data-focus-on-algerian-regulations/)). Conséquences :

- **Base primaire, réplique, stockage objet et sauvegardes hébergés en Algérie**, chez deux fournisseurs locaux ou sur deux centres de données d'un même fournisseur. Aucun grand fournisseur de cloud international n'a de région en Algérie ([AlgeriaTech](https://algeriatech.news/?p=26395)).
- Les services tiers situés à l'étranger (suivi des erreurs, notifications push) ne reçoivent **aucune donnée personnelle** : nettoyage automatique des erreurs, notifications sans nom ni montant. La supervision est auto-hébergée en Algérie.
- Le client désigne un délégué à la protection des données ; le registre des traitements et la procédure de notification de violation sont fournis avec le projet.
- Droits des personnes : export, rectification et anonymisation sur demande. Les pièces comptables, elles, restent conservées pendant la durée légale.

**Conservation 10 ans.** Les livres et pièces justificatives se conservent 10 ans au titre de l'article 12 du Code de commerce ([VATupdate](https://www.vatupdate.com/2026/01/31/briefing-document-podcast-e-invoicing-e-reporting-in-algeria/)). Les partitions comptables anciennes (factures, journaux de stock et de trésorerie) passent en lecture seule sur un stockage d'archive au lieu d'être supprimées, et les PDF de factures sont stockés avec verrouillage d'objet pendant 10 ans. Seules les données opérationnelles (GPS, logs, notifications) ont une rétention courte.

**Facture électronique.** Elle n'est pas encore obligatoire : un pilote volontaire existe depuis 2023, et l'obligation est attendue au plus tôt en 2027 pour les grandes entreprises, probablement pas avant 2028 pour les PME, avec un format XML structuré, un identifiant attribué par l'administration fiscale et peut-être un QR code ([VATupdate](https://www.vatupdate.com/2026/01/31/briefing-document-podcast-e-invoicing-e-reporting-in-algeria/)). Le modèle est déjà prêt : factures immuables et données structurées. Un adaptateur du module `accounting` consommera l'événement `sales.invoice.issued` le jour venu, sans toucher au flux de vente.

**Paiement électronique.** Les commerçants doivent proposer un moyen de paiement électronique au consommateur ([Econostrum](https://econostrum.info/algerie/terminaux-de-paiement-electronique-commercants/)), et la Banque d'Algérie restreint fortement les versements d'espèces sur les comptes commerciaux depuis le 23 décembre 2025 ([TSA](https://www.tsa-algerie.com/interdiction-du-cash-en-algerie-ruee-des-commercants-sur-les-tpe/)). Les paiements par carte vont donc croître en caisse :

- Moyens de paiement extensibles : espèces, carte sur TPE (CIB, Edahabia), paiement par QR code, virement, chèque, paiement à la livraison.
- Pour un paiement TPE, seuls le numéro d'autorisation et les 4 derniers chiffres de la carte sont enregistrés, jamais le numéro complet.
- **Rapprochement bancaire** : import des relevés et des remises de la banque, appariement automatique avec les paiements par date, montant et numéro d'autorisation, écarts en file de contrôle.

**Comptabilité.** Un ERP sans lien comptable oblige à tout ressaisir. Le module `accounting` transforme les événements (ventes, achats, encaissements, variations de stock, paie) en écritures équilibrées selon un paramétrage du plan de comptes fait par le comptable, interdit toute écriture dans une période clôturée, et exporte vers le logiciel comptable du client (format à convenir).

**Ajouts au modèle de données issus de cette revue**

| Ajout | Raison |
| --- | --- |
| `sales.customer_balances`, `finance.cash_account_balances` | Soldes projetés, verrouillables, sans `SUM` |
| `coupons.used_count` | Limite d'utilisation atomique |
| `document_sequences.series` = code de l'établissement ou de la caisse | Numérotation sans goulot d'étranglement |
| `pos.pos_terminals.offline_seq`, `pos_tickets.provisional_number` | Numéros provisoires de la caisse hors ligne |
| `finance.bank_statement_lines`, `finance.card_settlements`, `finance.reconciliation_matches` | Rapprochement des paiements carte et des virements |
| `payments.auth_code`, `payments.card_last4` | Traçabilité TPE sans données de carte sensibles |
| `accounting.accounts_mapping`, `accounting.journal_entries`, `accounting.journal_lines`, `accounting.periods` | Écritures comptables équilibrées (contrainte débit = crédit) et clôtures de période |
| `sales.invoices.einvoice_status`, `einvoice_external_id`, `einvoice_qr`, `chain_hash` | Facture électronique à venir et chaîne d'empreintes |
| `audit.audit_logs.chain_hash` | Journal d'audit infalsifiable |

## Tests et qualité

Les tests qui comptent le plus tournent sur **un vrai PostgreSQL 18** : c'est la base qui garantit les invariants du stock et de l'argent, donc c'est elle qu'on teste. Les mocks de base de données sont interdits pour la couche infrastructure.

| Niveau | Outil | Ce qu'il prouve | Quand |
| --- | --- | --- | --- |
| Domaine | Vitest + fast-check | Prix, taxes, arrondis, paie, machines à états ; propriétés vérifiées sur des milliers de cas générés | Chaque commit, < 30 s |
| Base | Testcontainers (PostgreSQL 18 + PostGIS), migrations appliquées | Contraintes, fonctions SQL, RLS, concurrence | Chaque PR |
| API | `fastify.inject` sur base de test alimentée | Guards, périmètres, format d'erreur, idempotence, nombre de requêtes SQL | Chaque PR |
| Contrat | OpenAPI + `oasdiff` + compilation du SDK dans les 3 clients | Aucune rupture non versionnée | Chaque PR |
| Charge | k6 | Budgets de performance sous la charge de pointe | Avant chaque mise en production importante |
| Résilience | Arrêt forcé du worker, de Redis, coupure réseau mobile | Dégradation propre, aucune perte | Chaque lot |

**Invariants testés en concurrence** (ils doivent rester verts en permanence) :

- 100 ventes simultanées du dernier article : **1** acceptée, **99** refusées, aucun stock négatif.
- 50 émissions de factures en parallèle avec rollbacks aléatoires : numérotation continue, sans trou ni doublon.
- Une opération mobile rejouée 3 fois : une seule vente, un seul mouvement, une seule écriture de caisse.
- Pour chaque emplacement et chaque compte : solde = somme du journal.
- Pour chaque commande : somme des affectations de paiement ≤ total de la commande.
- Un utilisateur d'une agence ne lit aucune ligne d'une autre agence, même avec un filtre oublié (RLS).

**Scénarios de charge k6**

1. Rush en caisse : toutes les caisses encaissent en continu pendant 15 minutes.
2. Pic e-commerce : checkouts concurrents sur les 20 produits les plus vendus.
3. Retour de tournée : tous les distributeurs synchronisent en même temps en fin de journée.
4. Les trois scénarios ensemble, pendant qu'un export lourd tourne.

**Barrières de qualité en CI** : lint, typage strict, frontières entre modules, Squawk sur les migrations, tests, couverture du domaine ≥ 90 %, `oasdiff`, Semgrep, Trivy. Une barrière rouge bloque la fusion.

## CI/CD, environnements et déploiement

Chaque fusion sur `main` produit une image Docker testée, déployée automatiquement en préproduction, puis en production sur validation manuelle, **sans interruption de service**.

| Environnement | Rôle | Données |
| --- | --- | --- |
| Local | Docker Compose : PostgreSQL + PostGIS, PgBouncer, Redis, stockage S3 local, Gotenberg | Jeu de données de recette généré par script |
| CI | Conteneurs éphémères par exécution | Base vide + migrations + seed |
| Préproduction | Copie conforme de la production, taille réduite | Copie anonymisée de la production |
| Production | Voir la topologie | Réelles |

**Chaîne de livraison**

1. Pull request : toutes les barrières de qualité, plus l'application des migrations sur une base vide.
2. Fusion : build de l'image unique (api, worker, realtime), étiquetée par le SHA Git, poussée sur GHCR et scannée par Trivy.
3. Préproduction automatique : job de migrations, redémarrage progressif, tests de fumée sur les flux critiques.
4. Production sur approbation : job de migrations (phase *expand* uniquement), puis redémarrage des instances une par une derrière Caddy, chacune remise en service seulement quand `/health/ready` répond.
5. Tests de fumée en production et surveillance renforcée pendant 30 minutes ; retour arrière = redéploiement de l'image précédente (les migrations *expand* restent compatibles).
6. La phase *contract* des migrations part dans une version ultérieure, une fois l'ancien code retiré.

**Santé et arrêt.** `/health/live` (le processus répond) et `/health/ready` (base, PgBouncer et Redis joignables). À l'arrêt, l'API refuse les nouvelles requêtes, termine celles en cours (20 s maximum) et ferme ses connexions.

**Configuration.** Tout passe par variables d'environnement, validées par un schéma Zod au démarrage : une variable manquante empêche le démarrage, au lieu de provoquer une erreur plus tard. Les fonctionnalités risquées sont activées par agence via `core.feature_flags`.

**Sauvegardes et reprise (configuration cible ; V1 : voir Déploiement V1)**

- pgBackRest : sauvegarde complète hebdomadaire, différentielle quotidienne, archivage WAL continu, copies chiffrées sur le second site en Algérie.
- **Copies immuables** (verrouillage d'objets pendant 35 jours) et une copie hors ligne mensuelle : un rançongiciel qui prendrait la main sur les serveurs ne peut ni chiffrer ni effacer les sauvegardes.
- Objectifs : **aucune transaction validée perdue** lors d'une bascule (réplication synchrone) ; reprise en **moins d'une minute** après la perte d'un serveur ; restauration à un instant donné après une erreur humaine ou une corruption, avec **moins de 15 minutes** de données à reprendre et **moins de 4 heures** d'interruption.
- Restauration complète testée chaque mois sur un serveur jetable, avec une procédure écrite dans `docs/runbooks`.
- Stockage objet versionné ; Redis des files sauvegardé (AOF), et de toute façon reconstructible depuis l'outbox.

## Chemin de montée en charge

L'architecture est pensée pour grandir **sans réécriture** : chaque palier se franchit par de la configuration et de l'infrastructure, parce que les frontières (modules, outbox, `readDb`, processus séparés) existent dès la V1.

&#91;embedded content: montée en charge · 4 paliers, chacun déclenché par une mesure\]

Le palier 1 suffit pour le lancement. Chaque passage au palier suivant se décide sur les tableaux de bord de supervision, pas par anticipation : un palier franchi trop tôt ajoute un coût d'exploitation sans bénéfice.

## Équipe, conventions et décisions

Chaque module a **un responsable nommé**, et chaque décision d'architecture est écrite dans un ADR avant d'être codée. C'est ce qui garde le système cohérent quand l'équipe grandit ou change.

| Rôle | Responsabilités | Charge |
| --- | --- | --- |
| Tech lead / architecte | ADR, revue des migrations et des flux critiques, sécurité, performance | Temps plein |
| Développeurs backend (2) | Modules métier, use cases, tests de base de données | Temps plein |
| Développeur ERP (React) | Back-office, à partir du SDK généré | Temps plein |
| Développeur mobile (React Native) | Application distributeur, base locale, synchronisation | Temps plein |
| QA | Scénarios de recette, tests de charge, tests sur le terrain | Mi-temps |
| DevOps | Serveurs, CI/CD, supervision, sauvegardes | À la demande, forte au lancement |
| Product owner (côté client) | Priorités, recette, décisions métier | Disponible chaque semaine |

**Conventions de code**

- Branches courtes fusionnées dans `main` en moins de 2 jours ; messages de commit conventionnels (`feat(sales): …`).
- Pull requests de moins de 400 lignes, une relecture obligatoire, deux pour une migration ou un flux critique ; `CODEOWNERS` par module.
- Noms : use cases au verbe (`ConfirmPosSale`), événements au passé (`sales.order.completed`), codes d'erreur en majuscules (`CREDIT_LIMIT_EXCEEDED`).
- Aucune règle métier dans un controller, un repository ou un composant d'interface.

**Premiers ADR à rédiger** (dossier `docs/adr`, format : contexte, décision, conséquences)

1. Monolithe modulaire NestJS plutôt que microservices.
2. SQL d'abord : migrations SQL, Kysely, types générés.
3. Outbox transactionnelle et consommateurs idempotents.
4. Identifiants UUIDv7 générés par l'application.
5. RLS PostgreSQL en défense en profondeur.
6. Protocole de synchronisation commun à la caisse et au mobile (opérations, curseurs, conflits).
7. Montants en décimal (chaînes dans l'API, `Money` dans le code).
8. BullMQ comme système de files, sans courtier de messages dédié en V1.
9. Serveur unique en V1, puis haute disponibilité (Patroni, réplication synchrone, deux sites) au palier 2.
10. Isolation par surface : `api-ops` et `api-shop`, pools séparés, priorités de charge.
11. Hébergement en Algérie ; services tiers étrangers sans données personnelles.

**Définition de « terminé »** pour toute fonctionnalité :

- [ ] Tests du domaine et de base de données verts, y compris les cas de concurrence concernés
- [ ] Migration relue, validée par Squawk, compatible avec la version précédente du code
- [ ] Permissions déclarées et testées (accès autorisé, refusé, hors périmètre)
- [ ] Actions sensibles auditées, avec motif
- [ ] OpenAPI et codes d'erreur à jour, traductions FR/AR fournies
- [ ] Logs, métriques et alertes ajoutés pour les nouveaux flux
- [ ] Activée derrière un indicateur de fonctionnalité si elle est risquée
- [ ] Démontrée en préproduction au product owner

## Plan de réalisation et risques

Le projet avance par **lots livrables et facturables**, chacun fermé par une porte de sortie mesurable. Le lot 2 valide les trois piliers (stock, argent, commande) avant d'attaquer le lot le plus risqué techniquement, la distribution hors ligne.

&#91;embedded content: plan de réalisation · 6 lots, une porte de sortie mesurable par lot\]

Les lots 4 et 5 peuvent avancer en parallèle si l'équipe le permet : ils ne dépendent que du socle et du lot 2.

| Risque | Effet si rien n'est fait | Parade prévue |
| --- | --- | --- |
| Coupure d'Internet dans un magasin, ou perturbation nationale (coupures générales pendant le baccalauréat jusqu'en 2024, abandonnées depuis selon la presse : [TSA](https://www.tsa-algerie.com/bac-2026-lalgerie-met-fin-aux-coupures-generalisees-dinternet/)) | Caisse bloquée, ventes perdues | Caisse résiliente hors ligne, hébergement en Algérie |
| Fournisseur d'hébergement local sans disponibilité éprouvée | Interruption longue | V1 : vente hors ligne et reconstruction scriptée en moins d'une heure ; palier 2 : deux sites, bascule automatique, exercices de panne trimestriels |
| Intégration du paiement par carte en ligne (CIB / Edahabia) plus longue que prévu | Boutique sans paiement en ligne | Lancer avec paiement à la livraison ; le paiement en ligne arrive dans une livraison séparée |
| Reprise des données de l'ancien système | Stock et clients faux au démarrage | Imports avec rapport de validation, inventaire physique au démarrage, période courte de double saisie |
| Règles fiscales, comptables ou de paie mal spécifiées | Montants faux sur factures, écritures ou bulletins | Paramètres versionnés, validation par un expert, paie calculée en parallèle |
| Évolution réglementaire (données personnelles, facture électronique) | Mise en conformité dans l'urgence | Adaptateurs prévus, champs réservés, délégué à la protection des données désigné côté client |
| Adoption de l'application par les distributeurs | Saisies tardives, rapprochements faux | Tests avec de vrais distributeurs dès le lot 3, formation, mode hors ligne fiable |
| Glissement de périmètre | Retards et budget dépassé | Lots facturés séparément ; toute demande hors lot devient un avenant chiffré |
| Dépendance à une seule personne | Projet bloqué en cas d'absence | ADR, runbooks, revue de code systématique, deux responsables par module critique |
