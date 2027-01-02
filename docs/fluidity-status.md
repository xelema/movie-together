# Fluidité : journal d'avancement

Suivi de `docs/fluidity-roadmap.md`. Ce fichier permet de reprendre après une interruption.

## État

| Lot | PR | État | Critères |
| --- | --- | --- | --- |
| 0. Outils de mesure | #155 | en production | F01, F02 |
| 1a. hls.js 1.7.5 | #156 | en production | |
| 1. Chargements | #157 | en production | F03 à F10 |
| 6a. Garde de déploiement | #158 | en production | F31 |
| 2. Fausses alertes | #159 | en production | F11 à F14 |
| 3. TV LG | #160 | en production | F15 à F17 |
| 4a. Places | #161 | en production | F21 |
| 4b. Coupures | #162 | en production | F18 à F20, F22 à F25 |
| 5. Arrivées | #163 | en production | F26 à F28 |
| 6b. Redémarrage | #164 | en production | F29, F30 |
| 7a. Fenêtre de la réserve | #165 | en production | F33 |
| 7b. Réserve sur disque | #166 | en production | F32, F34, F35 |
| 8. Prévision | #167 | en production | F36, F37 |

F38 à F41 (tests unitaires, navigateur, `npm audit`, couleurs) valent pour chaque lot.

## Décisions

- **`check:fluidity` et `test:e2e` sont deux suites séparées.** Le banc attend de vraies
  coupures de 30 à 120 s et doit avoir la machine pour lui seul. Il vit dans `e2e/fluidity/`
  avec `playwright.fluidity.config.js`, et `test:e2e` l'ignore. La CI garde les tests
  unitaires marqués `[Fxx]` et la suite navigateur habituelle.
- **Un critère tourne sous Chromium, et aussi sous Firefox quand la fiche le demande**
  (titre marqué `@both`). Aucune reprise : un test qui passe au deuxième essai est un échec.
- **Le banc utilise les seuils de production** : `minBuffer` 8 s et `lowBuffer` 5 s.
- **Les films du banc ont un débit constant rempli de données vides.** Leurs segments pèsent
  le poids exact d'un vrai film, et l'encodage prend quelques secondes.
- **Un gel se mesure sur l'horloge de l'image**, échantillonnée toutes les 100 ms : on
  additionne le temps que le film n'a pas parcouru. Une page trop occupée pour répondre ne
  compte pas comme un gel si son film a avancé.
- **4 s au plus entre deux essais** d'un chargement, au lieu de 8 : un réseau revenu sert aussitôt.
- **Les départs se comptent à part** dans le rapport de télémétrie (`departures`) : quelqu'un qui
  s'en va arrête la salle, et ce n'est pas un gel.
- **4a et 4b sont fusionnées l'une après l'autre.** Seule, 4a gardait la place d'un onglet fermé
  sans savoir encore la rendre, et la caméra n'était pas annoncée à nouveau.
- **Une place qui expire ne met pas toujours en pause.** Pas si la salle continuait déjà sans la
  personne, ni si elle regarde dans un autre onglet.
- **Après un redémarrage, la salle est restaurée en lecture** si elle jouait et si l'arrêt a duré
  moins de 30 s : les lecteurs ont continué sur ce qu'ils avaient.
- **Les autres langues sont gardées d'avance dès le lot 4b**, et non au lot 7 : F22 en dépend.
- **F15 compte les vidéos qui ont une source** : la page contient un lecteur d'aperçu vide.
- **`video-dynamic-range` compte aussi** pour décider du chemin des couleurs, en plus de la question
  posée au décodeur.
- **Le disque n'est pas utilisé sur une TV** tant que son autotest ne le justifie pas
  (`localStorage.movieDisk = 'on'`).
- **La prévision compte un silence de plus d'une seconde comme une coupure**, pas comme un débit :
  sinon une minute de Wi-Fi perdu annoncerait un film impossible.
- **Une page qui n'était pas en phase ne dit pas où en est le film.** La première revenue après un
  redémarrage pouvait ramener toute la salle à la position d'un lecteur en panne.
- **Un budget trop petit sacrifie d'abord ce que hls.js a déjà reçu**, et jamais les deux segments
  suivants. L'ordre inverse faisait retélécharger sans fin le même segment sur une TV.
- **Une salle que plus personne ne regarde revient où ses spectateurs étaient**, même une fois leurs
  places expirées. L'horloge, elle, avait continué pour personne.
- **Le son ne va pas sur le disque**, sauf s'il pèse lourd : il doit rester à portée pour un
  changement de langue.
- **`rooms.json` reste à jour à côté de `state.json`** : une version plus ancienne remise en service
  ne lit que lui.
- **Un critère prouvé par plusieurs tests les exige tous** (`PROOFS`, `scripts/check-fluidity.js`).
- **La simulation partage le lien entre deux téléchargements.** Un par un, elle annonçait l'arrêt
  trop tard (15,5 % d'écart sur F36, 3 % ensuite).
- **F36 part avec 25 s d'avance.** Un segment de 4 s pesait sinon 8 % du résultat à lui seul.
- **La prévision de chacun est montrée aux autres** : celui qui lance est rarement celui dont la
  connexion est lente.

## Écarts avec la fiche

- `AGENTS.md` n'est pas dans le dépôt : il est exclu par `.git/info/exclude` et n'existe que
  dans le dossier principal. Lu là-bas.
- La fiche demande `blockers` et `failure` dans les événements `phase`. Le code avait un
  défaut de plus : le gel efface les rapports avant l'écriture du journal, donc tous les
  membres y apparaissaient en `no-report`. Le coupable est maintenant retenu avant.
- Défaut trouvé en CI, absent de la fiche : WebKit peut perdre un déplacement fait vers les
  dernières images reçues, et toute la salle attend alors ce membre. Il est relancé après 3 s si le
  film est là. C'était la cause d'échecs au hasard de `entry.spec.js`.
- Dans ce worktree, `/vendor/hls.js` et `/admin` répondaient 404, car `sendFile` refuse un
  chemin absolu qui contient un dossier commençant par un point. Corrigé.

## Mesures

Base : commit `d01256f`, film de 3 Mbit/s, deux spectateurs, banc de cette branche.

Avant, puis après. « Sans réserve » et « avec » parlent du film chargé d'avance.

| Situation | Avant | Après |
| --- | --- | --- |
| Film refusé 120 s | lecteur mort, page à recharger | aucun gel avec réserve, reprise en 4,5 s sans |
| Film muet 60 s, sans réserve | gel de 14,7 s, reprise 0,7 s après | reprise 0,7 s après |
| Réseau muet 2 s | gels de 0,9 et 0,5 s | aucun gel |
| Réseau muet 10 s | gels de 9,8 et 8,3 s | aucun gel |
| Réseau muet 30 s, hors ligne ou websocket coupée (2, 10, 30 s) | arrêt jusqu'à un clic | aucun gel |
| Réseau muet 60 s | arrêt jusqu'à un clic | aucun gel |
| 8 s d'avance, coupure de 20 s | arrêt jusqu'à un clic | un gel à 7,1 s, reprise seule 2,8 s après le retour |
| Dix changements de langue à 260 ms | 10 gels de 0,7 à 1,4 s | aucun |
| Arrivée à 260 ms, 10 et 4 Mbit/s | 10 et 24 s d'attente pour tous | aucun gel, l'arrivant est en phase après 9 et 15 s |
| Film cassé, ou son jamais autorisé, chez un seul | la salle attend sans fin | aucun gel |
| Serveur redémarré en 3 s, déploiement ou plantage | séance perdue, tout à refaire | aucun gel, tout le monde relié en 3,9 s |
| Premiers sous-titres, Firefox | gel de 0,7 s chez l'autre | aucun |

## Ce qui n'est pas prouvé

- Rien n'a été mesuré sur une vraie TV LG ni sur un iPhone. La TV du banc est un Chromium qui se
  présente comme elle.
- Le débit réel depuis la Corée en soirée reste inconnu. Les liens du banc ont un débit constant.
- La caméra est vérifiée après une websocket coupée, pas après la perte du lien vidéo lui-même : il
  ne passe pas par le relais du banc.
- F31 ne couvre pas `deploy/guard.sh`, que seule la CI exécute (`test/deploy.sh`, sous Linux).

## Points bloqués

Aucun.

## À faire par le propriétaire

- **Caddy.** Ajouter `stream_close_delay 5h` dans le bloc `reverse_proxy` de Movie Together
  (`deploy/Caddyfile`), puis recharger Caddy. Sans cela, chaque rechargement du proxy pour un autre
  site coupe les websockets des séances. Le proxy est partagé, rien n'y a été changé.
- **Autotest sur la TV.** Ouvrir une séance sur la TV, puis « Tester cet appareil » dans les
  réglages du lecteur. Trois minutes, les résultats rejoignent le journal de la séance.
- **Un film entier à deux avec la TV**, en coupant son Wi-Fi 20 s au milieu.

## Repéré, non corrigé

- Un trou de 4,5 s ouvert au milieu du tampon par le navigateur n'est jamais rempli par hls.js, et la
  salle attend. Vu une fois, hors de tout critère.
- Deux caméras allumées au même instant peuvent demander plusieurs négociations.
