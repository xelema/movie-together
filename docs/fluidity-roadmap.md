# Fiche de route : une séance sans gel ni coupure

Étude du 2 janvier 2027, sur le commit `d01256f`. Rien n'est implémenté. Ce
document s'adresse à l'agent qui fera le travail, lot par lot.

Chaque affirmation est classée ainsi : **mesuré** (essai refait sur ce code),
**lu** (dans le code ou une source officielle), **supposé** (à vérifier avant de
s'appuyer dessus).

## 1. Ce qu'il faut retenir

Les gels ne viennent pas surtout d'un manque de tampon. Ils viennent de trois
réflexes du lecteur et de la salle :

1. **Un incident chez une personne arrête tout le monde, tout de suite.** Même avec
   50 s de film en mémoire chez chacun.
2. **Après une coupure, rien ne repart seul.** Deux secondes de Wi-Fi perdu suffisent
   à laisser la salle en pause jusqu'à ce que quelqu'un clique.
3. **Le lecteur abandonne trop vite.** Une panne réseau d'une minute finit sur
   « Rechargez la page », avec plusieurs minutes de film en réserve.

Agrandir la réserve sans corriger ces trois points ne changerait presque rien. C'est
pourquoi la fenêtre glissante de 10 minutes arrive au lot 7 et pas au lot 1.

### Mesures de départ

Application réelle en local, deux spectateurs, environ 50 s de tampon et 290 s de
réserve chacun. Un essai par cas, deux pour les segments injoignables 60 et 120 s.

| Incident chez un spectateur | Aujourd'hui | Objectif |
| --- | --- | --- |
| Réseau muet 2 s | gel de 0,6 à 1,2 s pour tous | aucun gel |
| Réseau muet 10 s | gel de 8 à 10 s pour tous | aucun gel |
| Réseau muet 30 s ou 60 s | pause jusqu'à un clic | aucun gel tant qu'il reste du film, reprise seule |
| Wi-Fi perdu 2 s (`offline`) | pause jusqu'à un clic | aucun gel |
| Websocket coupée puis rétablie après 2 s | pause jusqu'à un clic | aucun gel |
| Segments injoignables 60 s ou 120 s | lecteur mort, rechargement obligatoire | reprise seule en moins de 10 s |
| Segments injoignables 20 s, sans réserve | lecteur mort | reprise seule en moins de 10 s |
| Premier choix de sous-titres, Firefox, lien à 260 ms | gel de 1,7 s pour l'autre | aucun gel |
| Changement de langue audio, lien à 260 ms | gel de 0,8 à 2,2 s pour les deux | aucun gel pour l'autre |
| Arrivée d'un troisième, 260 ms et 10 Mbit/s | 10 s de gel cumulé pour les autres | moins de 0,5 s |
| Arrivée d'un troisième, 260 ms et 4 Mbit/s | 24 s de gel cumulé pour les autres | moins de 0,5 s |
| Redémarrage du serveur | séance perdue, code à ressaisir | reprise seule en moins de 10 s |

La séance réelle du 26 décembre (Firefox Windows) montre le même défaut. Le lecteur a
émis `waiting` 4 ms après le premier choix de sous-titres, avec 53 s d'avance, et la
salle a gelé un court instant. C'est le seul gel involontaire de cette séance, et le
lot 1 en supprime la cause. Le journal est dans `data/fluidity-lab/journal-26-decembre/`.
Les dossiers de recherche parlent par erreur de deux gels : l'autre arrêt est un
déplacement volontaire.

### Ce qu'aucun lot ne peut faire

- **Une connexion durablement plus lente que le film finit par l'arrêter.** Avec un
  film à 25 Mbit/s et un lien à 20, il faudrait 24 minutes d'avance pour tenir 2 h. Les
  seules réponses sont d'attendre avant de lancer (lot 8) ou une version allégée
  (décision D3).
- **La TV LG de 2 Go ne tiendra pas 8 minutes d'avance.** Sa mémoire permet environ 20 à
  40 s à 28 Mbit/s. Son stockage interne est trop petit : sur un modèle C2, la partition
  de données fait 722 Mo.
- **iPhone, iPad et Safari** lisent avec le moteur d'Apple. La réserve et les réglages de
  chargement ne s'y appliquent pas. Ils profitent seulement de la tolérance de la salle.

## 2. Règles pour l'agent

- Lire `AGENTS.md` et `CONTEXT.md` d'abord. Un lot donne une branche et une PR, dans
  l'ordre de la section 4, sauf mention contraire.
- **Écrire d'abord le test qui échoue** pour chaque ligne du tableau visée par le lot,
  puis corriger. Un lot sans ses tests n'est pas fini.
- Ne jamais modifier un test existant juste pour le faire passer. Les tests qui décrivent
  une règle volontairement changée sont nommés dans chaque lot.
- Garder l'image copiée à l'octet près. Aucun réencodage.
- Ne pas toucher à la production. Ce qui demande un vrai appareil est marqué **Humain**.
- Garder le code compact. Une brique qui remplace quatre correctifs vaut mieux que quatre
  correctifs.
- Mettre à jour avec le code `docs/playback.md`, `docs/telemetry.md`, le glossaire de
  `CONTEXT.md`, et `public/labels.js` pour tout nouveau message serveur.
- Seuils réels en production, lus le 2 janvier 2027 : `minBuffer` 8 s et `lowBuffer` 5 s,
  réglés dans l'admin. Les 20 s de `compose.yaml` ne sont qu'un défaut. `docs/playback.md`
  et certains dossiers de recherche annoncent encore 20 s : corriger la doc au passage.

Les bancs d'essai et les dossiers complets sont dans `data/fluidity-lab/` (ignoré par
git, présent seulement sur ce poste) : `coupures/` pour l'application entière,
`moteur/` et `relecture/` pour hls.js seul, `salle/` pour la machine à états, `dossiers/`
pour les constats détaillés et leurs sources.

## 3. Décisions du propriétaire

D1 et D3 sont tranchées par le propriétaire le 2 janvier 2027. Pour les autres, l'agent
applique la valeur par défaut tant que le propriétaire n'a pas dit autre chose.

| | Question | Par défaut |
| --- | --- | --- |
| D1 | Quelqu'un est en retard ou à court de film : attendre ou continuer ? | La salle attend, et un bouton « Continuer sans X » apparaît après 10 s. Jamais d'exclusion automatique pour lenteur. |
| D2 | Quelqu'un quitte avec le bouton Quitter : pause ? | Oui, comme aujourd'hui. Seules les coupures changent de règle. |
| D3 | Autoriser une version allégée 1080p en plus de l'original ? | Non, pas pour l'instant. Ne rien construire de la section 6. |
| D4 | Sur une TV : pas d'image de caméra, pas d'amplificateur de volume ? | Oui. LG indique que les deux ne sont pas pris en charge. |
| D5 | Combien de temps garder la place d'un spectateur coupé ? | 120 s (`OUTAGE_MAX`), puis pause comme aujourd'hui. |

## 4. Les lots

| Lot | Contenu | Taille | Profite à |
| --- | --- | --- | --- |
| 0 | Mesurer les gels, outillage de coupure | petite | tous |
| 1 | Chargement qui n'abandonne jamais, sous-titres et audio sans gel | moyenne | tous sauf Safari |
| 2 | Fin des fausses alertes | petite | tous |
| 3 | Sécurité TV et page d'autotest | petite | TV |
| 4 | Continuer pendant une coupure, revenir sans rien arrêter | grande | tous |
| 5 | Arrivées et membres bloquants | grande | tous |
| 6 | Redémarrage invisible, déploiement qui attend | moyenne | tous |
| 7 | Fenêtre glissante de 2 min derrière et 8 min devant | grande | PC, Android |
| 8 | Dire avant le film si la connexion tiendra | moyenne | tous sauf Safari |

Les lots 0 à 3 sont indépendants du protocole et suppriment déjà une bonne partie des
gels. La partie 6a peut passer à tout moment.

### Lot 0. Mesurer, et pouvoir couper

Sans mesure, aucun lot suivant ne peut être prouvé.

**Journal serveur** (`src/sync/hub.js`) :

- code de fermeture de la websocket dans `disconnect` (`ws.on('close')` l'ignore),
- `blockers` et `failure` dans `members` des événements `phase`,
- une ligne `summary` par séance à la suppression, à l'expiration et à l'arrêt : durée
  jouée, nombre de gels et secondes gelées par cause, pauses volontaires à part.

**Journal client** (`public/telemetry.js`) :

- `stall` : durée entre `waiting` et `playing`, secondes d'avance, dernière action de
  l'interface,
- plus long silence de la websocket (`wsGapMax`) par tranche de 10 s,
- blocage du fil principal, mesuré par la dérive d'une boucle existante, car Firefox
  n'expose pas `longtask`,
- corriger la sonde `mediaCaps` : elle teste un codec fixe au lieu de
  `rendition.codecs`.

**Rapport** (`scripts/telemetry-report.js`) : « gels subis : N, X s, soit Y par heure de
film », par cause et par membre. Un gel va de `playing` à `buffering` jusqu'au `playing`
suivant, hors déplacement et pause volontaires.

**Outillage e2e** : porter dans `e2e/helpers/` le relais et la sonde à 100 ms de
`data/fluidity-lab/coupures/lib.mjs`. Il faut pouvoir couper tout, la websocket seule ou
les médias seuls, et régler latence et débit. La source de test doit durer environ 300 s,
avec deux pistes audio et deux pistes de sous-titres (celle de `e2e/server.js` est trop
courte). Le serveur doit tourner dans un processus séparé pour le lot 6.

**Terminé quand** un journal synthétique avec deux gels et une pause donne exactement
deux gels et la bonne durée.

### Lot 1. Un chargement qui n'abandonne jamais

**Constats.** Quand le serveur refuse les connexions, le message fatal tombe en 11 s
(mesuré). Un manifeste injoignable laisse un écran muet pour toujours (mesuré).
`fragLoadingTimeOut` fixe aussi la durée totale à 30 s : à 8 Mbit/s, un segment de 35 Mo
est coupé et recommencé sans fin (mesuré). Une erreur de sous-titre est traitée comme une
erreur du film et le tue (mesuré).

**1a. Mettre hls.js à jour, seul dans sa PR.** De 1.7.2 à 1.7.5. La 1.7.5 répare une
régression : après un segment de sous-titres en échec, plus aucun ne se charge de la
session. Versionner l'URL `/vendor/hls.js`, aujourd'hui en cache un jour : un vieux hls.js
tournerait avec un nouveau `app.js`. Ajouter un test qui échoue si un point interne
surchargé change de nom (`toggleTrackModes`, `onTextTracksChanged`, `subtitlePollingInterval`,
`maxMaxBufferLength`, `loadprogress`, `readystatechange`, `requestTimeout`).

**1b. Un chargeur patient** dans `public/backends.js`, pour tout ce que hls.js charge. Il
réessaie lui-même, donc hls.js ne voit jamais la panne et n'arrête rien :

```js
const INACTIVITY_MS = 15_000;
const keepTrying = (config, count, timeout, response, retry) => retry || timeout || !response?.code;
const errorRetry = { maxNumRetry: Infinity, retryDelayMs: 1000, maxRetryDelayMs: 8000, shouldRetry: keepTrying };
// Un délai dépassé a déjà coûté son attente : on repart aussitôt.
const timeoutRetry = { maxNumRetry: Infinity, retryDelayMs: 0, maxRetryDelayMs: 0, shouldRetry: keepTrying };
export const patientLoader = Base => class extends Base {
  load(context, config, callbacks) {
    super.load(context, { ...config, loadPolicy: { ...config.loadPolicy, errorRetry, timeoutRetry } }, callbacks);
  }
  // Un segment de 35 Mo sur un lien lent est long, pas bloqué : seul le silence compte.
  arm() { clearTimeout(this.requestTimeout); this.requestTimeout = setTimeout(() => this.loadtimeout(), INACTIVITY_MS); }
  loadprogress(event) { super.loadprogress(event); this.arm(); }
  // hls.js réarme la limite totale à l'arrivée des en-têtes : la remplacer là aussi.
  readystatechange() { super.readystatechange(); if ([2, 3].includes(this.loader?.readyState)) this.arm(); }
};
```

Essayé sur Edge et Firefox : 30 s de connexions refusées ou de réponses 502, aucune
erreur fatale, reprise en 2 s, alors que le code actuel abandonne dans le même essai sous
Firefox. Essayés aussi sur les deux : réponse qui se tait après les en-têtes ou au milieu
du corps, lien lent, 404 remonté, aucune minuterie oubliée.

Points d'attention :

- passer cette classe comme `loader` **et** comme base de `ReserveLoader`. Sans le premier,
  les manifestes et les playlists ne sont pas couverts,
- remplacer les anciennes clés `fragLoading*`, `manifestLoading*` et `levelLoading*` par
  des politiques explicites : premier octet en 10 s, total à 600 s. Garder dans ces
  politiques des nombres d'essais **finis**. hls.js s'en sert pour les 4xx que le chargeur
  laisse passer, et un `Infinity` y bouclerait sans fin,
- le délai propre de `ReserveLoader` (`limit`, tiré de `maxLoadTimeMs`) et
  `FETCH_TIMEOUT_MS` de `reserve.js` deviennent aussi des délais d'inactivité,
- sur 401, 403, 404 ou 410, interroger `GET /api/rooms/:id` comme le fait déjà la
  websocket, pour distinguer « session expirée » de « film supprimé »,
- émettre un événement `retrying` pour la télémétrie. Afficher « Reconnexion au film »
  seulement quand l'avance passe sous `minBuffer`, et un message plus net après dix échecs
  sur un même fichier alors que les autres passent,
- garder le budget d'une reprise pour les erreurs de décodage (`MEDIA_ERROR`).

**1c. L'application seule maîtresse des sous-titres.** Aujourd'hui `pinSubtitleModes` met
les pistes en `hidden`, et hls.js prend alors la première pour un choix du spectateur. Il
la télécharge même quand les sous-titres sont coupés. À côté de la surcharge existante de
`toggleTrackModes` :

- `trackController.onTextTracksChanged = () => clearInterval(trackController.subtitlePollingInterval)`.
  Une fonction vide laisserait tourner une minuterie jusqu'à la fin du film,
- passer chaque nouveau nœud `<track>` en `hidden` dans le `MutationObserver` déjà en
  place, donc avant la lecture. C'est ce qui supprime le `waiting` de Firefox au premier
  choix (mesuré).

Les deux vont ensemble. Le second seul ferait télécharger une piste à tout le monde.

**1d. Changer de langue sans vider le son d'un coup.** Dans `applyChoices`, utiliser
`hls.nextAudioTrack` quand le film joue, `hls.audioTrack` seulement avant la première
image. L'avance audio baisse quand même un instant, et la salle peut encore geler pour
`low-buffer`. Le lot 4 traite ce reste.

**Terminé quand** : médias refusés 120 s puis rétablis, reprise en moins de 10 s sans clic
(moins de 15 s si le réseau était muet). Sous-titres coupés, aucune requête `sub_`. Dix
changements de sous-titres sur un lien à 260 ms, aucun gel chez l'autre. Dix changements de
langue, aucun `waiting` chez celui qui change. Un 404 affiche toujours une erreur. À
8 Mbit/s, tous les segments arrivent.

**Tests existants concernés** : dans `reserve.test.js`, « a pending fragment that outlasts
hls.js load timeout ». Dans `backends.test.js`, la partie réseau de « a healthy stretch
restores the fatal-error recovery budget ».

### Lot 2. Fin des fausses alertes

Client seulement : `public/sync-player.js` et `public/sync-core.js`.

1. **Un seul délai de grâce, `STALL_GRACE_MS = 1000`.** Il s'applique là où la
   disponibilité est calculée (`readyBlockers` et `report`), aux motifs `data`, `seeking`
   et `stalled`, avec trois conditions : phase `playing`, après `startsAt`, avance
   supérieure à `lowBuffer`. Hors de la lecture, il ferait démarrer la salle avant la fin
   d'un déplacement. Ne pas se contenter de retarder l'événement `waiting` : le rapport
   suivant, 200 ms plus tard, enverrait `ready:false` par le motif `data`. Une seconde
   reste sous le seuil de correction de 1,2 s, donc le hoquet ne laisse pas de trace.
2. **Ne plus relayer `seeking` avec hls.js.** hls.js déplace lui-même la lecture pour
   sauter un trou, et ce saut devient un déplacement de toute la salle. La barre et les
   touches passent déjà par `player.seek()`. Garder le relais pour `NativeHlsBackend`,
   dont le plein écran iOS a besoin.
3. **`offline` n'envoie plus de pause à la salle.** Retirer `command('pause')` de
   l'écouteur. Le gel lui-même reste jusqu'au lot 4, mais la lecture reprend seule si la
   websocket survit.
4. **Onglet caché.** Chrome peut ralentir ses minuteries à une par minute. Dans
   `ws.onmessage`, si la page est cachée et le dernier envoi vieux de plus de 500 ms,
   appeler `report()` et `ping()`. Le ping compte autant : sans lui, l'horloge se vide.

**Terminé quand** : `waiting` puis `playing` en moins d'une seconde avec 30 s d'avance ne
change pas l'`epoch`. Un vrai manque de film arrête toujours la salle sans délai. Un saut
de trou par hls.js n'envoie aucune commande.

**Test existant concerné** : le bloc `setOffline` de `e2e/watch.spec.js`, qui décrit
l'ancien contrat.

### Lot 3. Sécurité TV, et savoir enfin ce que vaut la TV

Une fonction `isTv()` lue dans l'agent utilisateur réel (`Web0S`, `Tizen`, `SmartTV`), avec
un forçage possible par `localStorage`. Ne jamais déduire la version de l'année du modèle :
LG met à jour ses TV depuis 2022.

À faire sans attendre de mesure :

- **Ne jamais lancer le rendu WebGL sur une TV**, sauf `forceShader`. Dans
  `updateColorPath`, une TV qui répond `standard` à `dynamic-range`, ou un
  `decodingInfo` négatif, enverrait un film 4K HDR dans un shader que la puce ne tient
  pas. Ce serait un ralentissement permanent. Ajouter la requête `video-dynamic-range`.
- **Pas d'amplificateur de volume.** LG écrit que `createMediaElementSource()` n'est pas
  pris en charge, et le branchement est irréversible. À ajouter dans
  `supportsAudioBoost()`.
- **Pas de vidéo de caméra distante.** LG n'accepte qu'une vidéo à la fois. Garder le nom
  de la personne.
- **Toujours une réserve**, d'au moins un segment d'avance, même si `deviceMemory` répond
  1 ou rien.
- Remplacer les trois `.at(-1)` de `public/`, absents de Chromium 87.

**Vérifier que la vitesse agit vraiment.** La dérive se corrige en jouant à 0,96 ou 1,04.
LG écrit que seule la vitesse 1,0 est prise en charge, mais des utilisateurs disent que
cela marche dans le navigateur de la TV. Mesurer en séance : si après 5 s à 1,04 la
progression reste sous 1,02, ne plus utiliser la vitesse pour cette séance. Un membre en
avance fait alors une courte pause locale. Un membre en retard utilise le rattrapage local
du lot 4. Pas de règle écrite d'avance selon la marque.

**Une page d'autotest** `public/device-test.html`, utilisable à la télécommande, un seul
gros bouton, résultats à l'écran. La télémétrie exige une séance : prévoir une route
dédiée, limitée en taille et en débit, ou ouvrir la page depuis une séance. Étapes, les plus
risquées à la fin :

1. agent utilisateur, `deviceMemory`, cœurs, `dynamic-range`, `video-dynamic-range`,
   `decodingInfo`,
2. quota MSE réel, par ajouts d'un vrai segment jusqu'au refus, et durée de chaque ajout,
3. pente de lecture à 1,04 et 0,96,
4. durée de cinq déplacements et de cinq `play()`,
5. débit soutenu pendant 60 s,
6. en option, avec un repère écrit avant chaque pas au cas où la page serait tuée :
   stockage disponible et mémoire.

**Terminé quand** un agent utilisateur `Web0S` simulé avec un écran annoncé `standard` lit
un film HDR sans créer de canvas, sans graphe audio et avec une seule balise vidéo, et que
la page d'autotest va au bout dans Chrome et Firefox.

**Humain** : ouvrir cette page dans le navigateur de la TV LG, pas dans une application.
Ses résultats décident du lot 9 et des réglages TV.

### Lot 4. Continuer pendant une coupure

C'est le lot central. Client et serveur partent ensemble, en deux PR dans cet ordre :
d'abord l'identité (4a), puis la tolérance (4b).

**Une seule durée, `OUTAGE_MAX` = 120 s** (D5), réglable dans `src/settings.js` et envoyée
dans `welcome.sync`. Elle borne à la fois la lecture sur sa lancée, la tolérance du serveur
et la place gardée. Trois durées différentes se contrediraient.

#### 4a. Une place qui survit à la connexion

L'URL de la websocket gagne `v=2` et `seat`, un identifiant aléatoire tiré en mémoire par
`SyncPlayer` avec `getRandomValues` (`randomUUID` manque sur les vieilles TV). Pas dans
`sessionStorage`, qu'un onglet dupliqué recopierait. `welcome` renvoie `protocol`, `bootId`
et `resumed`. Un client sans `v=2` garde le comportement actuel en entier.

Le membre du moteur porte son nom, sa session, son `seat` et **sa websocket courante**.

| Cas | Règle |
| --- | --- |
| Fermeture avec le code 1000, session expirée ou déconnexion | `leave()` comme aujourd'hui. `dispose()` ferme déjà avec 1000. |
| Toute autre fermeture, 1001 compris | Membre **absent** : place gardée `OUTAGE_MAX`, `wantsPlay` intact. |
| Retour, même session et même `seat` | Même identifiant, `sequence` à -1, `resumed: true`. Ni gel ni nouvel `epoch`. |
| Retour après expiration | Nouveau membre, `resumed: false`. |
| Nouveau `seat`, même session, un membre absent | Page rechargée : il prend cette place, l'ancien membre est retiré sans gel. |
| Nouveau `seat`, même session, l'autre onglet est vivant | Les deux coexistent. Ne plus remplacer un onglet vivant. |
| Place expirée | `leave()` : la salle passe en pause, comme aujourd'hui. |

Pièges, tous vérifiés dans le code :

- **Une websocket remplacée doit être ignorée partout.** Ses gestionnaires `message` et
  `close` n'appellent ni `join()` ni `leave()`. Sinon un message tardif lance
  « Participant already joined » hors du `try` de `hub.js`, ce qui arrête le processus, et
  sa fermeture supprime le membre revenu. Test obligatoire : l'ancienne websocket parle
  puis se ferme après le retour.
- Le contrôle `maxSocketsPerSession` passe avant l'acceptation. Ne pas y compter les
  websockets du même `seat`.
- `countSessions` et `memberName` ne lisent que les websockets ouvertes. Compter aussi les
  places gardées, sinon un tiers prend celle de l'absent dans une salle à deux.
- Caméra : `onclose` appelle `onWebcam(null)`, qui détruit la connexion WebRTC. Ne plus le
  faire pour une coupure. `peer-left` part à l'expiration de la place, et un retour
  `resumed` relance une négociation si la connexion est tombée.

#### 4b. Jouer sur sa lancée

**Côté client**

- Dans `decide()`, `silent`, `!online` et la perte de la websocket suivent la même règle :
  si la salle jouait, que le départ est passé et qu'il reste du film, continuer sur la
  dernière horloge connue, `OUTAGE_MAX` au plus. En pause ou en attente, rien ne change.
  Retirer aussi `offline` et `silent` des motifs de `readyBlockers` dans ce cas.
- Le bandeau de coupure ne couvre pas l'image tant que le film avance.
- `onclose` ne met plus en pause et n'efface ni `state`, ni `startTimer`, ni l'horloge,
  sauf pour 1000, 1008 et 4001. La nouvelle horloge se remplit à part et remplace
  l'ancienne après trois mesures, ou tout de suite si `bootId` a changé. `initialPings`
  doit tester la nouvelle, pas l'ancienne.
- **Remplacer une websocket muette.** Après 4 s sans message, ouvrir une nouvelle
  connexion. Une seule tentative à la fois, abandonnée au bout de 5 s, puis les délais de
  reprise actuels. Aujourd'hui le client attend une fermeture qui peut ne jamais venir.
- **Annoncer ce qu'il tient.** Nouveau champ `coverUntil` : jusqu'où ce client peut jouer
  sans réseau. C'est la fin du tampon MSE, prolongée par la réserve continue, au minimum
  de la vidéo et de l'audio. `Reserve.seconds` ne compte que la vidéo et doit être
  complété. Ne prolonger que si le segment demandé par hls.js est déjà dans le tampon.
- **Commandes pendant la coupure.** Lecture, pause et déplacement sont refusés avec le
  message « Hors ligne, la séance continue ». Une pause locale laisserait un lecteur que
  rien ne sait relancer. Le volume et les pistes restent libres.
- **Rattraper seul.** Un lecteur en pause pendant `playing` doit savoir se déplacer puis
  repartir. Aujourd'hui `decide()` renvoie `{}` pour toujours. Au-delà de 2,5 s de retard,
  si la cible est dans le tampon, se déplacer localement au lieu de geler la salle.
- **Changement de langue** : envoyer `switching: true` jusqu'au retour de l'avance, 5 s au
  plus.

**Côté serveur** (`src/sync/room.js`)

- Pendant la lecture, un membre v2 silencieux ou absent reste sain si son dernier rapport
  était `ready`, s'il date de moins de `OUTAGE_MAX`, et si `coverUntil` atteint
  `required(position, 1)`. Au-delà, la salle gèle et l'attend.
- Un membre `switching` n'est pas gelé pour `low-buffer`.
- **Un absent ne bloque jamais un départ demandé par quelqu'un.** Lecture ou déplacement :
  la salle repart avec les présents, et l'absent rattrape à son retour. Après un gel dû à
  son manque de film, en revanche, la salle l'attend (D1).
- **« Continuer sans X »** (D1), affiché à tous après 10 s d'attente. Commande `skip` avec
  l'identifiant du membre. Il ne compte plus jusqu'à 2 s d'alignement avec `minBuffer`
  devant lui. Refusé si aucun autre membre n'est prêt.
- Si plus aucun membre connecté ne compte, ne pas jouer dans le vide : au retour du
  premier, reprendre à sa dernière position rapportée.
- Le gel `no-ack` disparaît pour les membres v2. Un départ en retard est rattrapé
  localement, et ce gel se répète en boucle sur un lien lent (mesuré).
- Toute commande porte son heure serveur `at`. Ignorer celles de plus de 5 s.

Changer un seul côté ne sert à rien. Serveur seul, le client gèle la salle en annonçant
`silent` à son retour. Client seul, la salle gèle au bout de `reportTimeout`.

Si un autre met en pause pendant la coupure, le spectateur coupé dépasse puis revient.
C'est accepté. Deux absents en même temps : la plus courte couverture décide du gel.

**Tests existants.** Ceux de `room.test.js` et de `hub.test.js` décrivent des clients sans
`v=2` : **les garder tels quels** et écrire leurs équivalents v2. À réécrire : la partie
`silent` de « readiness folds activation, decode, liveness and alignment into one bit » et
« keeps audio at normal speed and pauses the group for excessive drift » dans
`clock.test.js`.

**Terminé quand**, avec 50 s d'avance : toutes les coupures réseau de 2 à 30 s du tableau
donnent zéro gel, pour l'autre comme pour le spectateur coupé, sans clic. Une coupure de
60 s donne au plus un gel, quand le film manque vraiment, puis une reprise seule. Une
couverture de 8 s et une coupure de 20 s donnent un gel vers 7 s, puis une reprise seule.
Dix changements de langue à 260 ms ne gèlent pas l'autre. Ajouter les cas combinés : pause
par un autre pendant la coupure, deux absents, page rechargée en lecture, deux onglets,
spectateur seul, ancien client dans la même salle.

### Lot 5. Arrivées et membres bloquants

- **Arriver sans arrêter les autres.** Un membre v2 qui rejoint une salle en lecture ne
  compte pas encore : ni pour la santé, ni pour l'alignement. Il compte à partir de 2 s
  d'alignement avec `minBuffer` devant lui, comme après un `skip`. Les anciens clients
  gardent le gel, car ils ne savent pas rattraper. S'il ne reste aucun membre connecté qui
  compte, l'arrivant compte tout de suite.
- **Viser en avant**, comme `entryPoint()`, quand la position de la salle n'est pas dans le
  tampon. Chaque nouvelle visée jette un segment de 30 Mo. Après deux échecs, proposer à
  l'arrivant « Demander une pause ».
- **Une panne définitive ne bloque plus personne.** Un membre avec `failure` cesse tout de
  suite de compter, avec un message aux autres. Aujourd'hui la salle attend pour toujours
  (mesuré). De même, un son non autorisé ne retient jamais la salle.

**Test existant concerné** : `e2e/entry.spec.js`, là où il attend
`['buffering', 'playing']` à l'arrivée.

**Terminé quand** l'arrivée à 260 ms et 4 Mbit/s gèle les autres moins de 0,5 s, et qu'un
membre en échec ne retient plus la salle.

### Lot 6. Le serveur peut redémarrer

**6a. Petites protections, à tout moment**

- Prérequis : une route d'état réservée à la machine elle-même, qui dit si un film joue.
  `/healthz` ne le dit pas et `/api/rooms` demande un admin.
- `deploy.yml` et `preview.yml` : ne pas construire l'image ni basculer pendant un film.
  Une salle compte si elle joue, ou si elle est en pause depuis moins de 30 minutes.
  Reporter par une exécution planifiée, et garder un forçage manuel.
- Caddy : `stream_close_delay` dans `reverse_proxy`. Le proxy est partagé avec d'autres
  sites, et recharger sa configuration ferme les websockets du film.
- ffmpeg en priorité basse (`os.setPriority(child.pid, 15)`), et un seul fil quand une
  salle joue.
- Délai de la boucle d'événements (`monitorEventLoopDelay`) au journal chaque minute.
  Personne n'a encore mesuré si le serveur ralentit vraiment, donc ne rien construire de
  plus sans ce chiffre.

**6b. Salles et sessions conservées**, après le lot 4 qui apporte `bootId` et les places.

- `data/state.json`, écrit de façon atomique à chaque changement de salle ou de session, et
  toutes les 5 s pendant une lecture. À l'arrêt, dans cet ordre : dernier état, journal,
  plus aucune écriture, puis fermeture des websockets, dont les gestionnaires remettraient
  `wantsPlay` à zéro. Appeler ensuite `server.closeAllConnections()` après 1 à 2 s : sans
  cela, un segment de 35 Mo en cours retient l'arrêt jusqu'à sa fin.
- Salles : identifiant, code, film, position **et heure de sauvegarde**, `wantsPlay`,
  langues, voix, caméra, expiration. Membres : identifiant, `seat`, nom, session. Sans les
  identifiants, la télémétrie des clients reçoit un 404 et s'arrête pour toute la séance.
- Restaurer les membres comme absents, et la position extrapolée si l'arrêt a duré moins
  de 30 s, pour ne pas ramener en arrière ceux qui jouaient sur leur lancée. Repartir
  quand ils sont revenus ou après 15 s.
- Les séances instrumentées passent dans ce fichier. Migrer `rooms.json`, sinon elles
  seraient restaurées deux fois.
- Sessions : empreinte SHA-256 du jeton, jamais le jeton. Fichier en mode 0600. Lier les
  sessions admin au mot de passe, pour que le changer les révoque toujours. Le sel actuel
  est tiré à chaque démarrage : il en faut un conservé. Supprimer ce fichier dans les
  aperçus.

**Terminé quand** un redémarrage de 3 s laisse deux spectateurs reprendre sans code, sans
rechargement et sans clic, même avec un téléchargement lent en cours.

### Lot 7. La fenêtre glissante

Deux minutes derrière, huit devant. À 22 Mbit/s, environ 1,7 Go.

**7a. D'abord en mémoire.** `public/reserve.js` :

- horizon de 480 s, et 120 s conservées derrière **la tête de lecture**, pas derrière le
  dernier segment demandé. Quand le budget est plein, abandonner d'abord le passé, puis le
  futur le plus lointain,
- `take()` ne supprime plus l'entrée. hls.js vide le tampon qu'on lui donne, il faut donc
  lui remettre une copie,
- compter en segments entiers, y compris ceux en cours de téléchargement. Aujourd'hui la
  réserve dépasse son budget de deux segments. Sur une TV à 96 Mo, ce comptage juste
  réduit l'avance réelle : garder au moins deux segments,
- 1,8 Go quand `deviceMemory` répond 16 ou plus. Firefox ne répond rien et garde 384 Mo,
- un chargement urgent doit interrompre les téléchargements de réserve en cours, pas
  seulement empêcher les suivants,
- garder les pistes audio et de sous-titres non choisies, petites, pour qu'un changement
  de langue marche pendant une coupure.

**7b. Puis sur disque**, car 7a laisse Firefox et les PC de 8 Go loin des 8 minutes. PC et
Android seulement, après les lots 1 à 5.

- OPFS avec `createSyncAccessHandle` dans un worker. Mesuré sur ce poste avec une fenêtre
  de 1,5 Go : 132 Mo/s soutenus sous Chromium et 117 sous Firefox, place rendue après
  suppression. Secours : Cache Storage, puis la mémoire.
- Choisir par un essai d'écriture réel. `navigator.storage.estimate()` ment sur les Chrome
  récents.
- **Le disque n'est jamais sur le chemin urgent.** Des écritures isolées ont pris plus de
  2 s. Les deux prochains segments restent en mémoire.
- Un dossier par onglet, tenu par un Web Lock. Au démarrage, effacer les dossiers dont le
  verrou est libre. Effacer en quittant la salle et quand la génération change.
- Toute erreur de disque ramène à la mémoire sans toucher à la lecture.
- Jamais sur une TV, sauf si l'autotest prouve 1 Go utilisable et 10 Mo/s.

Écartés : IndexedDB (le double de place sous Chromium), `createWritable` (38 Mo/s),
les Blobs (restent en mémoire sous Chromium).

**Tests existants concernés** : dans `reserve.test.js`, « a ready fragment is handed over
once » et « a seek drops and aborts what the new window does not cover ».

**Terminé quand**, sur Chrome et Firefox PC avec un film à 22 Mbit/s et après 8 min de
remplissage, **les médias seuls** coupés 5 min passent sans un `waiting`, et un retour de
100 s ne fait aucune requête. Une coupure totale reste bornée par `OUTAGE_MAX`. Vérifier que
le nombre d'images perdues ne bouge pas pendant les écritures, ce que personne n'a mesuré.

### Lot 8. Savoir avant le film si ça tiendra

- Serveur : écrire `segments.json` à la préparation, avec la durée et le poids de chaque
  segment vidéo et audio. L'ajouter à la liste autorisée de `/media`, et compléter les
  anciens films au démarrage comme `measureDurations`.
- Client : mesurer le débit sur les vrais téléchargements, en retenant une valeur prudente
  (20e centile sur 3 min). Ne pas utiliser `hls.bandwidthEstimate`, faussé par la réserve.
- Simuler la lecture segment par segment et afficher l'un de ces trois états : « Prêt »,
  « Attendre N min », « Risque de coupure vers 1 h 12 ». Les bornes de taille de film et de
  débit que le propriétaire demandait se lisent alors directement.
- Pendant une attente due au manque de film, reprendre avec assez d'avance pour ne pas
  geler à nouveau aussitôt, 90 s au plus, avec un bouton « Lancer quand même ».

**Terminé quand**, sur un lien bridé à 0,9 fois le débit du film, le premier arrêt annoncé
tombe à 15 % près.

## 5. Lots conditionnels

À n'ouvrir que si la mesure le demande.

| Lot | Condition | Contenu |
| --- | --- | --- |
| 9. Petit tampon TV | L'autotest montre un quota sous deux segments, ou le propriétaire veut `minBuffer` au-dessus de 8 s | Objectif d'un segment d'avance calculé sur les prochains segments, capacité annoncée par membre, seuils de la salle abaissés pour lui |
| 10. Safari et iPhone | Des gels constatés sur un vrai appareil | Mesurer l'avance du lecteur d'Apple, puis essayer un service worker qui sert les segments depuis Cache Storage |
| 11. Images perdues | Plus de 2 % d'images perdues dans une vraie séance | Dégradation par paliers : contraste, taille du canvas, caméra |
| 12. Reprise partielle | Segments de 30 Mo sur des liens sous 15 Mbit/s | Requêtes `Range` avec `If-Range` pour ne pas recommencer un segment |
| 13. Saccade à 24 i/s | Demande du propriétaire | Conseil affiché : écran à 120 Hz, ou « Real Cinema » sur LG. Une page web ne peut pas changer la fréquence de l'écran |

Sur le lot 9 : avec un quota simulé de 70 et 80 Mo et des segments de 35 Mo, le réglage
actuel de 8 s se stabilise seul (13 requêtes pour 10 segments, aucun arrêt). Avec 20 s, la
même TV boucle sur des centaines de requêtes et la salle ne démarre jamais. **Ne pas monter
`minBuffer` au-dessus de 8 s tant que ce lot n'est pas fait.**

## 6. La version allégée, si le propriétaire l'accepte (D3)

C'est la seule réponse à une connexion plus lente que le film, et la seule façon de mettre
plusieurs minutes d'avance dans la TV. Elle s'ajoute à l'original sans le remplacer.

- Encodage sur le PC du propriétaire, avant l'envoi : HEVC 1080p à 6 Mbit/s par
  `hevc_amf`. Mesuré à 75 à 106 images par seconde, soit environ 27 à 38 min pour 2 h.
  Les métadonnées HDR10 sont conservées. Environ 5,4 Go de plus par film.
- Le serveur ne peut pas le faire : plusieurs heures par film sur ses deux cœurs.
- Même famille de codec et même plage dynamique que l'original, image clé toutes les 4 s.
- Choix manuel par spectateur avant la lecture. Pas de bascule automatique au début : un
  changement de niveau vide aujourd'hui toute la réserve, et la bascule n'est pas fiable
  sur TV.

## 7. Pistes écartées

| Piste | Raison |
| --- | --- |
| Précharger tout le film | Trop long, refusé par le propriétaire |
| Application LG | Même moteur, aucun gain de tampon documenté |
| Lecteur natif de la TV au lieu de hls.js | Plus de contrôle du tampon, son souvent réduit en stéréo. Un essai reste possible si le lot 9 échoue |
| Application PC (Electron, mpv) | Electron garde le même moteur. mpv demande de tout réécrire |
| HTTP/3, WebTransport, Media over QUIC | Plus lent ici que TCP avec BBR, ou pas prêt pour la vidéo à la demande |
| Pair à pair entre spectateurs | Tous veulent le même segment au même moment |
| Son seul pendant une coupure | MSE s'arrête dès qu'une des deux pistes manque |
| Découper les segments en petits morceaux | 3 s gagnées à 80 Mo, rien à 70 Mo (mesuré) |
| Servir les segments par Caddy | Aucun signe que Node soit le goulot |
| Exclure automatiquement un spectateur lent | Punit justement l'ami en Corée |
| `reportTimeout` plus long, sans le reste | Le client s'arrête toujours à la fermeture et à l'arrivée |
| Dolby Vision | N'améliore pas la fluidité et casse certaines TV. À traiter à part |

## 8. Ce qui reste inconnu

- Sur la TV LG : version réelle, quota MSE, effet de la vitesse, coût d'un déplacement,
  réponses HDR. L'autotest y répond.
- Le débit réel depuis la Corée en soirée. Sans lui, personne ne peut dire si une réserve
  suffit.
- Les essais ont utilisé un film de 3 Mbit/s en local pour les coupures, et un film de
  28 Mbit/s pour le moteur seul. Un vrai film 4K sur un vrai réseau reste à valider.

**Humain, après les lots 2, 4 et 5** : un film entier à deux avec la TV, en coupant son
Wi-Fi 20 s au milieu. Le rapport de télémétrie doit annoncer zéro gel involontaire.

## 9. Sources principales

- hls.js : [1.7.5](https://github.com/video-dev/hls.js/releases/tag/v1.7.5), code source
  livré dans `node_modules/hls.js/src`
- LG : [moteurs web](https://webostv.developer.lge.com/develop/specifications/web-api-and-web-engine),
  [vitesse de lecture](https://webostv.developer.lge.com/develop/specifications/streaming-protocol-drm),
  [Web Audio](https://webostv.developer.lge.com/develop/guides/multi-sound-playback),
  [une seule vidéo](https://webostv.developer.lge.com/faq/can-i-use-two-video-tags-at-the-same-time)
- HDR sur TV : [note du W3C](https://github.com/w3c/media-capabilities/blob/main/hdr_explainer.md)
- Stockage : [quotas](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria),
  [partition d'une LG C2](https://github.com/Razdva122/clean-your-tv-lg-webos/issues/95)
- Attente bornée ailleurs : [Jellyfin SyncPlay](https://github.com/jellyfin/jellyfin/blob/master/Emby.Server.Implementations/SyncPlay/Group.cs),
  [SharePlay](https://developer.apple.com/videos/play/wwdc2021/10225/)
- Minuteries cachées : [Chrome](https://developer.chrome.com/blog/timer-throttling-in-chrome-88)
- Proxy : [Caddy `stream_close_delay`](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)

## 10. Exécution autonome

Un seul thread fait tous les lots. Depuis le 2 janvier 2027, le propriétaire l'autorise à
pousser des branches, ouvrir des PR, les fusionner et donc déployer. Cela remplace la
consigne de départ, qui gardait tout en local.

- Une PR par lot, dans l'ordre, avec le découpage prévu (1a seule, 4a puis 4b, 6a puis 6b,
  7a puis 7b). Chaque PR laisse `main` utilisable seule.
- La PR reste en brouillon pendant le travail : une PR prête construit une preview sur la
  machine de production.
- Fusion seulement si la CI de ce commit est verte, si les critères du lot et des lots
  précédents passent, et si la relecture par un sous-agent neuf est traitée. Aucun contrôle
  contourné, aucun push forcé sur `main`.
- Une fusion déploie et coupe les séances (le garde du lot 6a la reporte pendant un film). Avant de sortir une PR du brouillon et avant
  chaque fusion, vérifier en lecture seule qu'aucun film n'est en cours. Après, vérifier le
  workflow Deploy et `/healthz`. En cas d'échec, revenir à un état sain avant toute autre
  fusion.
- Sur le serveur, lecture seule. La configuration Caddy est partagée avec d'autres sites et
  n'est pas déployée par le workflow : le changement est préparé dans le dépôt, le
  propriétaire l'applique.
- Le dépôt est public : aucun nom, journal de séance, adresse ou secret dans les commits et
  les PR.

### Le score

La première tâche est `npm run check:fluidity`. La commande lance les tests dont le nom
porte un identifiant `[F01]` à `[F41]`, puis affiche une ligne par critère et termine par
`FLUIDITE n/41`. Elle sort en erreur sous 41. Un test absent, ignoré ou instable compte
comme un échec. Une option limite l'exécution à un lot, une autre (`--full`) ajoute les
essais longs. Sans `--full`, un critère long s'affiche « non lancé » et ne compte pas.

| Critère | Lot | Ce qui doit être vrai |
| --- | --- | --- |
| F01 | 0 | Un journal avec deux gels et une pause donne deux gels et la bonne durée |
| F02 | 0 | Code de fermeture, `blockers`, `summary`, `stall` et `wsGapMax` sont au journal |
| F03 | 1 | Médias refusés 120 s : reprise en moins de 10 s, sans clic |
| F04 | 1 | Médias muets 60 s : reprise en moins de 15 s, sans clic |
| F05 | 1 | Sous-titres coupés : aucune requête `sub_` |
| F06 | 1 | Dix changements de sous-titres à 260 ms : aucun gel chez l'autre, Chromium et Firefox |
| F07 | 1 | Dix changements de langue : aucun `waiting` chez celui qui change |
| F08 | 1 | Un 404 affiche une erreur, sans boucle |
| F09 | 1 | À 8 Mbit/s, tous les segments de 35 Mo arrivent |
| F10 | 1 | Points internes de hls.js vérifiés, URL du fichier versionnée |
| F11 | 2 | `waiting` de moins d'une seconde avec 30 s d'avance : `epoch` inchangé |
| F12 | 2 | Un vrai manque de film arrête la salle sans délai |
| F13 | 2 | Un saut de trou par hls.js n'envoie aucune commande |
| F14 | 2 | Un onglet caché et ralenti n'empêche pas le départ |
| F15 | 3 | `Web0S` simulé, film HDR : pas de canvas, pas de graphe audio, une seule vidéo |
| F16 | 3 | La page d'autotest va au bout dans Chromium et Firefox |
| F17 | 3 | Vitesse ignorée par l'appareil : plus de correction par la vitesse, aucun gel de salle |
| F18 | 4 | Coupures de 2, 10 et 30 s, réseau muet, `offline` et websocket : zéro gel, zéro clic |
| F19 | 4 | Coupure de 60 s : un gel au plus, reprise seule |
| F20 | 4 | Couverture de 8 s, coupure de 20 s : un gel vers 7 s, reprise seule |
| F21 | 4 | Une websocket remplacée qui parle puis se ferme ne change rien |
| F22 | 4 | Dix changements de langue à 260 ms : aucun gel chez l'autre |
| F23 | 4 | Cas combinés du lot 4, un test chacun |
| F24 | 4 | « Continuer sans X » apparaît après 10 s et relance la salle |
| F25 | 4 | Place expirée : pause. Retour avant : la caméra revient |
| F26 | 5 | Arrivée à 260 ms et 4 Mbit/s : moins de 0,5 s de gel pour les autres |
| F27 | 5 | Un membre en échec définitif ne retient pas la salle |
| F28 | 5 | Un son non autorisé ne retient pas la salle |
| F29 | 6 | Redémarrage de 3 s, téléchargement lent en cours : reprise sans code, ni rechargement, ni clic |
| F30 | 6 | Aucun jeton en clair sur disque, changer le mot de passe révoque les admins |
| F31 | 6 | Le garde de déploiement bloque pendant un film et laisse passer sinon |
| F32 | 7 | Médias coupés 5 min après 8 min de réserve à 22 Mbit/s : aucun `waiting`, Chromium et Firefox (`--full`) |
| F33 | 7 | Retour de 100 s : aucune requête de segment |
| F34 | 7 | Disque plein ou en erreur : retour à la mémoire sans arrêt. Dossiers orphelins effacés |
| F35 | 7 | Images perdues avec écriture disque au plus à 0,5 point de la lecture sans disque |
| F36 | 8 | À 0,9 fois le débit du film, premier arrêt annoncé à 15 % près (`--full`) |
| F37 | 8 | Un ancien film reçoit son `segments.json` au démarrage |
| F38 | tous | `npm test` passe |
| F39 | tous | `npm run test:e2e` passe sous Chromium |
| F40 | tous | `npm run test:e2e` passe sous Firefox |
| F41 | tous | `npm run test:colors` passe |

Les gels se mesurent avec la sonde à 100 ms du lot 0. Un gel est un arrêt de plus de 0,3 s
qui n'a été demandé par personne.

**Interdit pour faire monter le score** : baisser un seuil, ignorer ou supprimer un test,
relancer jusqu'au succès, détecter l'environnement de test dans le code de l'application.
Si un critère est faux ou impossible, l'écrire avec la preuve dans le journal
d'avancement, sans le modifier en silence.

### L'ordre

| Vague | En même temps | Pourquoi |
| --- | --- | --- |
| 1 | Lot 0 et la commande de score | Tout le reste s'en sert |
| 2 | Lot 1, et 6a | Fichiers différents |
| 3 | Lot 2, puis lot 3 | Mêmes fichiers que le lot 1 |
| 4 | Lot 4, 4a puis 4b, seul | Le plus risqué, touche client et serveur |
| 5 | Lot 5, puis 6b | Mêmes fichiers que le lot 4 |
| 6 | Lot 7, et la partie serveur du lot 8 | Fichiers différents |
| 7 | Fin du lot 8, relecture finale | |

- Deux sous-agents d'écriture au plus, chacun dans son worktree, à partir du dernier commit
  de la branche du thread. Le vérifier avant de commencer. Le thread principal fusionne.
- Les lancer au premier plan et attendre leur retour. Un sous-agent en arrière-plan ferait
  boucler l'objectif à vide.
- **Les mesures de gel tournent seules**, jamais pendant un autre test ou un encodage.
- À la fin de chaque lot : une relecture par un sous-agent neuf, qui reçoit la fiche et le
  diff mais pas l'avis de l'auteur. Corriger ce qui est fondé, relancer les critères de ce
  lot et des précédents, committer sur la branche `fluidity/lot-N`, puis fusionner sa PR.
- Tenir `docs/fluidity-status.md` : score, lot en cours, décisions, écarts avec la fiche,
  points bloqués. C'est ce fichier qui permet de reprendre après une interruption.
- Garder 10 Go libres sur chaque disque. Supprimer les films de test et les worktrees que
  l'on a créés dès qu'ils ne servent plus.
- Navigateurs et tests toujours en caché ou sans fenêtre.
- Ce qui demande la vraie TV, un iPhone ou un ami en Corée n'est pas compté. Le lister pour
  le propriétaire, avec les gestes à faire.

Un critère n'est déclaré bloqué que pour une cause extérieure : matériel, accès, limite
prouvée d'un navigateur. La difficulté n'en est pas une. Passer alors au lot suivant qui
n'en dépend pas.
