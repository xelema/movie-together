# Fluidité : journal d'avancement

Suivi de `docs/fluidity-roadmap.md`. Ce fichier permet de reprendre après une interruption.

## État

| Lot | État | Critères |
| --- | --- | --- |
| 0 | PR en préparation | F01, F02 |
| 1 à 8 | à faire | |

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

## Points bloqués

Aucun.

## À faire par le propriétaire

Rien pour l'instant.
