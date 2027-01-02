# Context

Glossaire du domaine. Pas de details d'implementation ici, seulement le
vocabulaire partage.

## Visionnage synchronise

- **Seance** (room) : un groupe de participants qui regardent le meme film avec
  une position de lecture partagee. Identifiee par un code d'invitation.
- **Participant** (member) : un viewer connecte a la seance. Chacun choisit ses
  pistes independamment des autres.
- **Phase** : etat de la seance, partage par tous.
  - `paused` : arret explicite, la reprise demande une action d'un participant.
  - `buffering` : la seance veut jouer (`wantsPlay`) mais attend que tous les
    participants soient prets. Reprend automatiquement, sans action.
  - `playing` : lecture en cours, demarree a `startsAt`.
- **Depart commun** (`startsAt`) : heure serveur a laquelle tous les lecteurs
  demarrent. Elle est annoncee avec une avance qui suit l'aller-retour reseau le
  plus lent de la seance. Le reglage `startDelay` en est le plafond, applique
  tel quel tant qu'un participant ne donne pas sa mesure.
- **Epoch** : numero incremente a chaque lecture, pause ou seek. Invalide les
  rapports et commandes emis sur un etat obsolete, sauf `pause` qui reste
  toujours efficace.
- **Rapport** (report) : message periodique d'un participant donnant sa
  position, sa position bufferisee (`bufferedUntil`), son aller-retour reseau
  (`rtt`) et s'il est **pret** (ready : lecteur charge, horloge calibree, pas en
  seek, pas en erreur).
- **Attente** (waiting) : statut expose par participant. `reason` nomme la
  premiere condition qui bloque (`no-report`, `stale-report`, `not-ready`,
  `low-buffer`, `misaligned`) et `blockers` liste les verrous de disponibilite
  que le participant declare lui-meme (`activation`, `clock`, `data`, `drift`…).
  Ces diagnostics ne sont diffuses qu'aux clients administrateurs ; les invites
  ne recoivent que le booleen `waiting`.
- **Seuils de buffer** : `minBuffer` exige de chacun pour demarrer ou
  reprendre, `lowBuffer` en dessous duquel un participant fait repasser
  la seance en `buffering`. Ce sont les seuls reglages dynamiques : un
  changement admin est repris par les seances ouvertes et publie aux
  clients connectes dans `welcome` et chaque `state`.
- **Reserve** : fenetre du film gardee par le navigateur autour de l'image, deux
  minutes derriere et huit devant, en memoire ou sur son disque, remise au lecteur sans reseau
  quand il la demande. Elle ne compte pas dans `minBuffer`, qui mesure le tampon
  reellement decodable.
- **Prevision** : ce qu'un lecteur attend de sa connexion jusqu'a la fin du film : pret, une
  attente conseillee, ou l'endroit ou le film manquerait.
- **Freeze** : la seance fige sa position et repasse en `paused` ou `buffering`.
  Tout rapport anterieur est invalide : la preparation recommence a zero.
  Demander la lecture d'une seance en pause n'est pas un freeze : rien n'a bouge
  depuis, les rapports recus pendant cette pause restent valables.
- **Gel** : arret de l'image que personne n'a demande, de `playing` jusqu'a l'image
  suivante. Un deplacement, une pause voulue ou un changement de film n'en est pas un. A
  distinguer du freeze, qui est l'operation interne et couvre aussi les pauses. Le bilan
  des gels d'une seance est ecrit dans son journal (`summary`).
- **Arrivee** : un participant charge le film avant de rejoindre la seance, parce que
  la rejoindre la fige. Pendant que le pseudo se saisit, il est **retenu** (held) : la
  seance ne le connait pas encore. Si elle joue, il ne la rejoint qu'une fois son
  tampon pret, ou au bout de quelques secondes.
- **Place** (seat) : ce qu'un participant garde quand sa connexion se coupe. La page tire un
  identifiant a son chargement et le presente a chaque connexion : la meme place rend le meme
  participant, sans figer la seance. Une place que personne ne reprend expire apres
  `outageMax` (120 s par defaut), et la seance se met alors en pause comme a tout depart. Dire
  au revoir (bouton Quitter) la rend tout de suite. Une page rechargee reprend celle que sa
  session avait laissee. Deux onglets ouverts ont chacun la leur.
- **Absent** : un participant dont la place est gardee mais qui n'a plus de connexion.
- **Couverture** : jusqu'ou un participant peut jouer sans reseau, tampon et reserve compris.
  Chacun l'annonce dans ses rapports. Pendant un silence, la seance continue tant que la
  couverture tient, pour lui comme pour les autres.
- **Sur sa lancee** : un lecteur coupe de la seance qui continue le film sur sa derniere horloge.
- **En rattrapage** (catching) : un participant que la seance n'attend pas et qui la rejoint par
  ses propres moyens. Il compte a nouveau apres deux secondes en phase.
- **Seance instrumentee** (probe) : une seance creee avec le drapeau `probe`.
  Elle n'expire pas. Comme toute seance, elle survit aux redemarrages du serveur tant que
  son film reste pret. Elle sert a verifier le fonctionnement sur un appareil reel. Le
  drapeau ne conditionne plus la telemetrie : toutes les seances sont
  journalisees.
- **Telemetrie** : flux d'evenements de diagnostic envoye par le client vers le
  serveur (capacites de l'appareil, tampon, images presentees, horloge, renderer
  couleur, segments telecharges, traduction vocale, camera). A la difference du
  rapport, qui alimente la machine a etats, la telemetrie est ecrite dans un
  journal et ne change rien a la seance. La parole n'y laisse jamais de texte :
  seulement des longueurs et des compteurs. Elle se desactive pour un navigateur
  par `#telemetry=off` ou `localStorage.movieTelemetry = 'off'`.
- **Journal de seance** : deux fichiers NDJSON par seance sous `data/telemetry`,
  un par participant (vue client) et un pour le serveur (connexions et refus,
  phases avec leur cause, commandes, rapports rejetes, prise de parole, camera).
  Les deux se relisent ensemble par `scripts/telemetry-report.js`. Leur duree de
  conservation et leur volume sont des reglages d'administration
  (`telemetryDays`, `telemetryMb`, `telemetryFileMb`) ; le schema complet est
  dans `docs/telemetry.md`.

## Reglages

- **Reglage operationnel** : parametre de fonctionnement modifiable depuis
  la page admin (`GET`/`PATCH /api/settings`, `POST /api/settings/reset`),
  persiste dans `data/settings.json` et recharge au demarrage. Chaque
  reglage a une categorie, des bornes et un defaut integre ; une variable
  d'environnement (`MIN_BUFFER_SECONDS`, `LOW_BUFFER_SECONDS`,
  `ENCODE_THREADS`) peut remplacer le defaut sans redeployer. Une valeur
  ecrite par l'admin l'emporte sur l'env jusqu'au reset.
- **Application** : seuls `minBuffer`/`lowBuffer` sont dynamiques (seances
  ouvertes comprises). Tout autre reglage ne vaut que pour les nouvelles
  operations : une seance garde ses seuils de depart et de rapport, une
  session sa duree, un envoi ses parametres de creation (taille de bloc
  comprise). Les cadences globales `tickMs`/`sweepMs` ne sont relues qu'au
  redemarrage : les clients calent leur seuil de silence sur le `tickMs`
  du welcome, retimer une boucle en cours les desynchroniserait.
- **Hors perimetre** : les reglages secrets ou structurels (port, origine
  publique, mot de passe, dossier de donnees, proxy, chemins ffmpeg)
  restent des variables d'environnement, hors de la page admin. Restent
  aussi fixes en dur par choix, comme constantes de protocole ou de
  securite : la taille maximale d'un message websocket (8 Kio), les
  fenetres des limites de debit (15 min pour le login, 1 min pour les
  invitations), le budget de messages JSON par socket (40/s), le budget
  de trames PCM par socket (100/s, trois fois le rythme normal d'une
  prise a 30 ms par trame ; au-dela de ces deux budgets le surplus est
  ignore, le socket reste ouvert), le debit de telemetrie par session (60
  lots et 8 Mio par minute), le seuil de bufferedAmount (64 Kio) et la
  marge disque exigee a la creation d'un envoi (x2,2).

## Films

- **Film** : un fichier video de la bibliotheque, avec ses pistes.
- **Preparation** : la transformation d'un film en version servie aux seances.
  Etats :
  - `uploaded` : a preparer, les pistes n'ont pas encore ete choisies.
  - `probing`, `processing` : analyse ou preparation en cours.
  - `ready` : pret, la selection de pistes est figee dans la version servie.
    Re-preparer reconduit la meme selection.
  - `failed` : preparation echouee, a relancer.
  - `incompatible` : fichier illisible.
- **Piste integree** : piste audio ou de sous-titres presente dans le fichier
  source. Elle se choisit a la preparation et ne change plus ensuite.
- **Piste ajoutee** (external) : fichier de sous-titres fourni par
  l'administrateur. Peut s'ajouter ou se retirer meme sur un film pret.
- **Nom affiche** : nom de piste vu par les participants. Par defaut la langue,
  plus un qualifieur quand il faut distinguer deux pistes (forced, commentary,
  SDH, titre d'origine, layout audio, numero).

## Pistes

- **Piste audio** : langue du film, choisie par participant. Changer de piste
  audio vide le buffer de la nouvelle piste. Les autres langues sont gardees
  d'avance, et la seance n'attend pas un changement de langue.
- **Piste de sous-titres** : fichier texte, choisi par participant ou desactive.
  La bascule ne touche jamais le buffer media. Une seule piste de sous-titres
  est visible a la fois et la taille du texte suit la hauteur de l'image
  rendue, pas la fenetre.
- **Choix de piste** : reglage strictement local a un participant (« pour vous
  »). Il ne doit pas changer la position ni la phase de la seance.

## Traduction vocale

- **Prise de parole** (utterance) : une phrase courte prononcee par un
  participant, une seule active a la fois dans la seance. Le serveur lui
  attribue un identifiant, une sequence et des revisions. Son cycle passe
  par des etats prives puis un resultat final ou un echec, sans rien
  persister.
- **Surtitre traduit** : la traduction d'une prise, diffusee a tous les
  participants en surimpression coloree, sans nom ni plaque. Elle
  s'affiche au fil de l'eau (fragments revises), est figee par le resultat
  final ou retiree sur echec, puis effacee apres sa fenetre d'affichage.
  L'orateur recoit en plus son texte compris, visible de lui seul.
- **Sens de traduction** : la langue d'interface de l'orateur fixe la cible
  de la prise, coreen ou francais, sans modification en cours de parole.
  Le fournisseur Live detecte la langue parlee ; la langue d'interface
  indique celle attendue pour les controles de coherence.
- **Capacite de seance** : la traduction vocale se choisit a la creation de
  la seance, desactivee par defaut et figee ensuite. L'etat autoritaire
  annonce la paire de langues et la disponibilite du service.
