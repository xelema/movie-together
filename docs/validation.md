# Validation

Les tests automatisés utilisent deux contextes par moteur avec un film synthétique.
Les projets couvrent Chromium, Firefox et WebKit. Sous Windows, le WebKit fourni
par Playwright n'expose ici ni HLS natif ni MSE : ce scénario y est explicitement
ignoré et doit être exécuté sur macOS/Linux. Un succès Chromium ou Firefox ne
constitue pas une validation Safari/iOS.
Ils vérifient les invitations, les droits admin/invité, les sous-titres
externes, les pseudos, la langue persistante, le départ commun,
la pause, le déplacement, le plein écran, l'autorisation du son dans l'overlay
et la coupure réseau. Les tests FFmpeg comparent les empreintes des flux vidéo
et AAC avant/après préparation (hors métadonnées vidéo de transport), les caractéristiques HDR10/HLG, les niveaux SDR
pleine plage, le mixage des voix centrales et les silences. Les tests navigateur
vérifient l'absence de curseurs d'image et de filtres sur la vidéo ou ses ancêtres,
y compris lorsque le menu des pistes est ouvert.

Les tests de séance utilisent une source HDR et vérifient également le canvas,
les sous-titres visibles au-dessus de l'image et la pause sur perte du contexte GPU.
Une source SDR ne crée pas de canvas : elle passe par la vidéo native.
Sur un navigateur sans WebGL2 high-float (même sonde que `test:colors`), le test HDR vérifie que l'échec reste visible puis ignore les assertions du shader : un environnement incapable n'est jamais un succès déguisé.
Attention, Firefox Windows applique une courbe de contraste fixe à toute vidéo
native, absente de Chromium (voir [playback.md](playback.md)) : une comparaison
de pixels entre navigateurs sur le chemin natif n'y a pas de sens.
`npm run test:colors` compare séparément les pixels HDR10, HLG, SDR BT.709 et SDR
BT.601 dans Chrome et Firefox. Les captures et `report.json` se trouvent dans
`test-results/colors`. Les mires doivent produire une image non noire ; l'écart
à la vérité doit rester inférieur à 5 niveaux sur 255 en moyenne et 14 au
maximum, idem pour la comparaison entre navigateurs au percentile 99.
Avant chaque mire, une sonde vérifie que le navigateur décode le codec via MSE
et que WebGL2 offre la précision exigée par le shader. Sans ces capacités la
mire est explicitement ignorée et listée dans le résumé : un résultat partiel
ne fait jamais passer une couverture absente pour un succès, et une suite où
rien n'a tourné échoue. Le contrôle des métadonnées préparées (transfert,
primaires, matrice, codec du manifeste) tourne partout, sans navigateur.
`COLOR_TEST_STRICT=1 npm run test:colors` transforme toute couverture manquante
en échec, pour les machines qui doivent valider le HDR. Ce contrôle numérique
complète les empreintes des images source.

Les captures couvrent téléphone (390 px), tablette (820 px) et bureau (1440 px).
Ces dimensions ne remplacent pas les essais sur de vrais appareils.

## Le score de fluidité

`npm run check:fluidity` prouve les critères de [fluidity-roadmap.md](fluidity-roadmap.md) :
deux ou trois spectateurs dans de vrais navigateurs, chacun derrière un relais qui peut se
taire, refuser, couper ou ralentir son lien, et une sonde qui relit l'horloge de l'image dix
fois par seconde. La commande affiche une ligne par critère avec ses mesures, puis
`FLUIDITE n/41`, et sort en erreur sous 41. Un test absent, ignoré ou passé au deuxième essai
ne compte pas.

- `-- --full` ajoute les critères longs, `-- --lot 4` ou `-- --only F18` limite l'exécution.
- Rien d'autre ne doit tourner sur la machine pendant ce temps. Les films du banc sont
  préparés au premier lancement et gardés sous `data/fluidity`.

## À vérifier sur appareils physiques

- Windows : Chrome et Firefox.
- macOS : Safari, Chrome et Firefox, écrans SDR et HDR.
- iPad : Safari, autorisation du son, plein écran et sous-titres.
- Android : Chrome, commandes tactiles et reprise après verrouillage.

Avec une URL HTTPS commune et un film représentatif : lire dix minutes à deux,
changer de langue et de sous-titres, déplacer la position dans les deux sens,
couper puis rétablir une connexion. Comparer les images et les voix réellement
entendues. Vérifier que la personne en attente apparaît et que la séance
ne reprend que lorsque chacun est prêt.

Comparer également une scène sombre, un visage et des hautes lumières sur une
source SDR, au casque et sur les haut-parleurs d'un téléphone. Vérifier le
passage entre une voix calme et une scène forte, les sous-titres en plein écran,
la navigation au clavier et les zones tactiles.
Vérifier séparément les fichiers HDR10, HLG et Dolby Vision sur les appareils
qui les prennent en charge : aucune conversion SDR n'est effectuée par le serveur.
Un test de pixels synthétiques ne valide pas le rendu perceptuel d'un film entier.

Ne pas annoncer de validation matérielle avant ces essais. La mesure de position
du lecteur ne mesure pas le délai physique de l'écran ou des haut-parleurs.
