# Lecture et couleur

La préparation copie les images compressées avec `-c copy`. Aucun encodeur vidéo,
filtre de pixels, redimensionnement ou calcul de tone mapping ne tourne sur le
serveur. L'original envoyé reste intact.

## Origine des écarts

Un lecteur HTML natif laisse le navigateur, son décodeur et le système convertir
HDR vers l'écran. Leurs courbes diffèrent. Modifier MaxCLL ou la luminance de
mastering à 203 cd/m² rapproche certaines images, mais ne définit pas une
conversion commune et fausse les caractéristiques de la source.

L'import vidéo WebGL présente aussi des différences. La matrice utilisée par le
décodeur vient de la VUI du flux quand elle est renseignée, la boîte `colr` du
conteneur ne servant que de repli. Le drapeau
`UNPACK_COLORSPACE_CONVERSION_WEBGL=NONE` garde les valeurs décodées sans
conversion supplémentaire vers l'espace de travail.

## Rendu commun

1. FFmpeg copie les paquets sans les modifier et écrit la couleur de la source
   dans la boîte `colr` de la piste. Le flux codé n'est pas touché : sa VUI
   décrit déjà la même chose. Les mesures de la sonde couleur montrent que la
   VUI prime sur le conteneur quand elle est renseignée ; recopier la même
   matrice dans la boîte garantit que le décodeur l'utilise dans les deux cas.
2. `rendition.color` conserve les caractéristiques couleur originales. Le fichier
   reste lisible nativement, mais le rendu de référence reste celui du lecteur
   de l'application.
3. Pour une source HDR, l'élément vidéo décode et synchronise normalement, avec
   la matrice de la source. Sur un écran HDR (`dynamic-range: high`, confirmé
   par les champs HDR de MediaCapabilities), la lecture native présente déjà le
   PQ/HLG : l'équivalent du passthrough de mpv, sans coût GPU, et le shader ne
   se crée pas. Ailleurs, WebGL importe les images avec la conversion
   automatique désactivée, applique PQ ou HLG et transforme les primaires en
   Rec.709. Une source SDR garde la lecture native : tous les navigateurs y
   appliquent déjà la même conversion, le shader ne ferait que coûter du GPU.
4. Le shader HDR reproduit le pipeline de mpv `vo=gpu-next` : linéarisation,
   spline de tone mapping, mappage perceptuel du gamut, sortie gamma 2,2 vers
   la cible calibrée sur l'écran de référence (75 nits) avec dither. Le pic
   d'entrée est statique, pris sur la source comme mpv `--hdr-compute-peak=no` :
   luminance de mastering, MaxCLL à défaut, sinon le maximum du transfert
   (10 000 nits en PQ, 1 000 en HLG). La table de gamut et le bruit du dither
   sont calculés dans un worker (`color-lut-worker.js`) pendant que le film
   commence à se charger, et rien n'est dessiné avant leur arrivée. Le fil
   principal les calcule lui-même si le navigateur refuse le worker, s'il échoue
   ou s'il se tait 10 s. C'est aussi le cas quand la fenêtre passe d'un écran HDR
   à un écran SDR en plein film, car un lecteur pas prêt arrêterait la séance.
5. Le résultat sRGB est affiché dans un canvas. Les commandes Plyr, l'audio et
   l'horloge utilisent toujours la vidéo. Les sous-titres textuels sont placés
   au-dessus du canvas à partir des cues du lecteur.

Il n'y a aucun réglage par nom de navigateur, filtre CSS de luminosité, encodeur
WebCodecs ni nouvelle dépendance. Le rendu suit le rafraîchissement de l'écran, voir
« Cadence du rendu HDR » plus bas.
Le choix natif/shader se rejoue quand la fenêtre change d'écran, et le paramètre
d'URL `#hdr=shader` force le shader si une présentation HDR native décevait.
Une défaillance WebGL interrompt la lecture et affiche une erreur au lieu de
montrer silencieusement le transport avec de mauvaises couleurs.

Aucun filtre de bitstream n'est utilisé. Sur un fichier HEVC Main 10 Dolby Vision
profil 8 réel, tout filtre modifiant les paquets casse le décodage : `hevc_metadata`,
mais aussi `filter_units` qui ne fait que retirer des unités NAL sans importance pour
le décodeur. Le flux sort alors avec `alignment_bit_equal_to_one=0` puis
`Error constructing the frame RPS`, ce qui donne une image verte ou pas d'image du
tout. Une passe CBS sans modification est propre, l'écriture ne l'est pas. La
préparation décode donc les premières secondes de chaque version avant de la servir
et refuse une version illisible.

Comme le bitstream n'est plus touché, les messages SEI de mastering HDR et le RPU
Dolby Vision restent présents. Les mesures montrent qu'ils ne changent pas le rendu :
le chemin WebGL n'utilise pas ces métadonnées.

Référence : [paramètres d'import WebGL](https://registry.khronos.org/webgl/specs/latest/1.0/#PIXEL_STORAGE_PARAMETERS).
WebGL utilise ici le décodeur de l'élément vidéo sans dépendre de la disponibilité
de `VideoDecoder` pour HEVC.

## Géométrie des sous-titres natifs

WebVTT place une réplique sur la dernière ligne de l'image — sous la barre de
contrôle, rognée par le bas du cadre — tant que rien ne la déplace :
`positionSubtitles` la remonte à 84 % de la hauteur peinte avec
`snapToLines = false`, `line` et `lineAlign = 'end'`. Cette écriture n'était
faite que pour les cues **actives**, sur `cuechange`, et Firefox peint une
réplique qui vient d'être activée avant que le gestionnaire d'événement ne pose
la géométrie : le sous-titre apparaissait donc une ou deux images plus bas (et
d'autant plus visible qu'il passe derrière la barre de contrôle). Chrome peint
dans l'autre ordre, le défaut n'y est pas visible.

Mesure dans une salle réelle sur cette machine (film de test de 60 s, 28
répliques, sous-titres français) : avant correctif, les 28 répliques recevaient
leur géométrie **après** leur propre début (avance mesurée −0,02 s) et 5 images
échantillonnées montraient une réplique affichée à la position par défaut ;
après correctif, 0 dans les deux cas, chaque cue portant la géométrie dès son
entrée dans la piste (2 à 8 s d'avance sur son début sur ce film).

La géométrie voyage donc avec la cue : `adoptSubtitleTrack` enveloppe `addCue`
de chaque piste de texte (hls.js ajoute les cues par fragment, bien avant leur
activation) et la passe complète de `positionSubtitles` réaligne toute la liste
quand `line` bouge (barre de contrôle, redimensionnement, plein écran, rotation).

## Vérification et portée

`npm run test:colors` fabrique uniquement des mires de test courtes, les prépare
en HLS, puis mesure les pixels dans Chrome et Firefox. Chaque mire est aussi
comparée au rendu attendu, calculé depuis ses codes connus par un modèle
indépendant, pas seulement d'un navigateur à l'autre. Les captures et mesures
sont écrites dans `test-results/colors`. Sous Windows, les navigateurs sont ouverts
avec fenêtre : le Firefox sans fenêtre ne décode pas le HEVC testé.

Mesures obtenues sur la machine Windows de développement (Chrome 152, Firefox 155) :

| Mire | Écart moyen | p99 | Maximum |
| --- | --- | --- | --- |
| HDR10 (PQ, BT.2020) | 0,683 | 2 | 3 |
| HLG (BT.2020) | 0,683 | 2 | 3 |
| SDR BT.709 | 0,461 | 6 | 50 |
| SDR BT.601 | 0,180 | 3 | 53 |

Les valeurs sont en niveaux sur 255 par canal. L'écart résiduel vient de l'arrondi
YUV vers RGB des décodeurs, avant le shader. Le maximum se concentre sur les
patchs saturés à la limite de saturation de la texture 8 bits. Sur un extrait réel du film en HEVC
4K HDR10 Dolby Vision profil 8, l'écart moyen mesuré au même horodatage est de
0,428 sur 255 pour un maximum de 3. Ces mesures concernent cette machine et ce
chemin de décodage.

Les images compressées conservent leur profondeur. L'import de texture utilisé
ici passe toutefois par RGBA 8 bits : il ne garantit pas un intermédiaire 10 bits
ni l'absence de banding sur tous les dégradés. Des couleurs très saturées peuvent
subir un écrêtage dans la conversion YUV/RGB du décodeur avant le shader.
Les différences physiques entre écrans ne sont pas mesurées par un test de pixels.

Le HEVC en plage complète demande une vérification particulière : Firefox Windows
peut ignorer cette plage lors de l'import WebGL. Safari/iOS, Android et les écrans
HDR physiques doivent encore être vérifiés ; les dimensions mobiles émulées et
Playwright WebKit sous Windows ne constituent pas ces essais. Dolby Vision sans
base HDR10/HLG/SDR compatible n'est pas interprété comme du HDR10.

Sur certains appareils Android, `texImage2D` ne reçoit jamais les pixels de la
vidéo et la texture garde une couleur sentinelle uniforme (violet sous Firefox,
bug Mozilla 1884282) alors que l'élément vidéo affiche l'image correctement.
Le rendu sonde quelques pixels de la frame dessinée : si elle est parfaitement
uniforme, le canvas est masqué et l'élément vidéo natif reprend le relais jusqu'à
ce que l'import redevienne valide. Pour un film HDR ce repli affiche la vidéo en
SDR tel quel plutôt qu'en violet.

Une ancienne préparation doit être actualisée pour utiliser ce rendu.
`HDR_PEAK_NITS` n'est plus utilisé. Les versions sans `rendition.color` conservent
leur ancien chemin de lecture pendant la migration.

## Lecture native : la courbe vidéo de Firefox sous Windows

Firefox Windows applique à la vidéo une courbe de contraste fixe, absente de
Chromium. Mesurée sur un dégradé de gris de 256 niveaux encodé en H.264 BT.709
et lu par un élément vidéo nu, sans code de l'application :

| Niveau d'entrée | 16 | 32 | 64 | 96 | 128 | 160 | 176 | 208 | 240 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Chromium | 16 | 31 | 64 | 95 | 128 | 159 | 176 | 208 | 223 |
| Firefox | 5 | 21 | 56 | 90 | 125 | 158 | 176 | 211 | 244 |

Les ombres perdent jusqu'à onze niveaux, le point de pivot se situe vers 176 et
les hautes lumières remontent légèrement : l'image paraît plus sombre et plus
contrastée. La courbe ressort à l'identique d'une capture de l'élément vidéo
composé à l'écran, pas seulement d'une extraction `drawImage` vers un canvas 2D.
C'est bien ce que voit le spectateur, pas un artefact de mesure.

La courbe reste identique, au niveau près, dans toutes les variations testées :

- flux tagué BT.709, VUI `unspecified` ou sans aucune indication couleur ;
- boîte `colr` présente ou absente, VUI forcée dans l'extradata par
  `h264_metadata`, SPS en bande retirés du flux ;
- H.264 ou VP9, profil Baseline, Main ou High ;
- décodage matériel désactivé ;
- `gfx.color_management.mode` à 0 ou 1, `gfx.color_management.native_srgb`
  vrai ou faux.

Le même dégradé affiché en `<img>` sort identique dans les deux navigateurs :
seule la présentation vidéo est concernée, pas la gestion de couleur globale de
la page. Sur un extrait réel, Chromium colle à la référence FFmpeg à environ un
niveau près alors que Firefox rend la même frame environ huit niveaux plus
sombre en moyenne. C'est un comportement connu de Firefox sous Windows
([bug Mozilla 1834680](https://bugzilla.mozilla.org/show_bug.cgi?id=1834680) et
rapports apparentés), situé dans la conversion des images décodées vers
l'espace d'affichage.

Conséquence : la lecture native d'un film SDR ne rend pas la même image sous
Firefox et sous Chromium, quelles que soient les métadonnées du fichier. Cette
déformation est causée par la promotion du plan vidéo en superposition matérielle
DirectComposition (D3D11 VideoProcessorBlt). Lorsqu'un élément avec composition
complexe (tel que l'overlay webcam avec `backdrop-filter`) est affiché par-dessus,
Firefox rétrograde la vidéo vers WebRender, rétablissant ainsi les couleurs neutres.
Côté application, forcer un filtre d'identité (`filter: contrast(100%)`) sur Gecko
cible WebRender et neutralise cette dérive de contraste en permanence, assurant
une parité colorimétrique constante que la webcam soit active ou non.
La courbe exacte peut dépendre de la machine, pilote GPU et profil d'écran ; elle
reste à vérifier sur un autre poste.

## Plein écran : la transition de luminosité de Chromium

À l'entrée du plein écran, Chromium présente la vidéo plus claire pendant
environ une seconde avant de retrouver le rendu normal. Sur la machine de
référence, une capture directe de l'écran montre la luminance moyenne doubler à
la transition puis décroître sur ~1,3 s. Le défaut se reproduit sur un élément
`<video>` nu servi par hls.js, sans aucun code de l'application, avec la même
signature. La vidéo bascule alors entre chemins de présentation (plan composité
et overlay) dont les conversions couleur diffèrent, une transition connue côté
Chromium. mpv ne la montre pas, sa surface de rendu ne change pas de chemin.
Aucun levier n'existe côté application : la page ne contrôle pas la
présentation plein écran du navigateur. La mesure venant de l'écran virtuel de
la session distante, elle reste à confirmer sur un écran physique.

Sur Android, une invite de permission (caméra, micro) s'ouvre en plein écran au
prix du plein écran lui-même : Chrome en sort de lui-même, sans passer par
l'API de la page, et le document continue de nommer `#screen` comme élément
plein écran alors que le navigateur l'a lâché. Pire, toute demande d'entrée qui
suit reste sans réponse — la promesse ne se résout jamais, sans erreur
(régression Chromium 496907116, Android). Le lecteur décide donc depuis une
transition observée — un viewport qui rétrécit sans `fullscreenchange` vaut
sortie —, ne retient jamais le bouton derrière une promesse qui ne se résout
pas (`enter-pending` au journal, l'appui suivant retente) et ne rentre jamais
sans geste : c'est l'appui qui suit l'invite qui ramène le plein écran. La
source du mal est traitée en amont, dans `public/media-permission.js` : une
invite ne s'ouvre jamais pendant que la page est en plein écran (voir
`docs/webcam.md`).

## Son et préparation

AAC-LC intégré mono/stéréo 44,1/48 kHz est copié. Le reste de l'audio est converti
en une seule passe AAC-LC stéréo 48 kHz à 256 kbit/s.
Aucune analyse sonore intégrale ni seconde passe.

Le coût vidéo reste celui d'une lecture et d'une écriture du fichier avec analyse
des en-têtes. Le temps dépend du débit disque et de la taille ; aucun décodage
vidéo intégral n'est ajouté. Une conversion audio peut encore prendre du temps.
Les pistes de sous-titres intégrées sortent de cette même lecture, texte et image,
donc en garder dix ne relit pas le film dix fois. Elles partagent son origine de
temps, y compris quand le fichier ne commence pas à zéro.
Voir [les tests sur appareils](validation.md).

## Gain de lecture

Le volume d'un `<video>` plafonne à 100 % : passé la pleine échelle, un film déjà
normalisé n'a plus de marge, et c'est le plafond du lecteur qui limite l'écoute.
`public/audio-boost.js` intercale donc un gain Web Audio sur l'élément, monté au
premier geste (un `AudioContext` né hors appui démarre suspendu, et iOS ne le
relance jamais seul). Le curseur du lecteur garde son échelle 0..1 et son maximum
vaut 1,5× la bande son d'origine — mesuré 1,5× en régime ordinaire, soit +3,5 dB.
Un limiteur 1 dB sous la saturation retient ce qui dépasse : la crête qui entre à
1,4 sort sous 1. Le limiteur du Web Audio n'est pas transparent sous son seuil —
sa courbe normalisée ajoute 1,067×, mesuré sur les trois moteurs — donc l'étage de
gain porte 1,5×/1,067, et c'est le rapport net que mesure l'e2e.

Le gain est refusé là où le moteur confisque le volume de l'élément. Une fois le
film routé, WebKit n'applique plus `volume` ni `muted` dans le graphe : sur macOS
et iOS, curseur et bouton muet n'auraient plus d'effet, et son lecteur HLS natif ne
se route déjà pas de façon fiable. Safari et iOS gardent donc le son de l'élément,
à son plafond. `e2e/audio-boost.spec.js` tient la mesure des deux côtés : le
rapport de gain sur une crête pleine échelle et sur le régime ordinaire, la sonde
de volume par moteur, et le refus du gain sur WebKit.

## Fluidité et budget mobile

Optimisations du 12 septembre 2026, applicables aussi aux ordinateurs :

| Chemin | Modification | Effet attendu |
| --- | --- | --- |
| Rendu couleur | Canvas limité aux pixels physiques affichés, ratio du film conservé, recalcul au redimensionnement et en plein écran | Moins de fragments à traiter lorsque la source dépasse l'écran |
| GPU | Vérification synchrone des erreurs au démarrage, au redimensionnement, après erreur et toutes les deux secondes | Évite un aller-retour bloquant à chaque image, conserve la détection des erreurs |
| Shader HDR | Constantes PQ de la source et de l'écran calculées une fois au chargement | Retire quatre puissances du calcul par pixel, sous réserve des optimisations propres au pilote |
| Présentation | Soumission GPU explicite avec `flush()` | Envoie le travail sans attendre son achèvement |
| Images inutiles | Pas de dessin dans un onglet masqué ni de nouvelle copie d'une image déjà dessinée | Moins de travail et de consommation au repos |
| Interface | Les textes, attributs et participants sont reconstruits seulement quand les valeurs affichées changent | Moins de mutations DOM pendant le film |
| WebSocket | Les rapports ordinaires utilisent la diffusion de 200 ms déjà existante | En régime stable, environ 5 états par seconde reçus au lieu de 15 à deux participants ou 45 à huit |
| HLS | Cible minimale de 30 s, plafond cible de 60 s, budget de 60 Mio, historique de 10 s | Réduit la pression mémoire par rapport aux anciennes cibles 120 à 180 s et 120 Mio |

Le budget HLS en octets n'est pas une limite mémoire stricte. Hls.js le combine
avec la durée et le débit, et un segment entier peut dépasser la cible.
La réserve plus courte tolère moins longtemps une interruption réseau prolongée.
Les seuils de synchronisation restent ceux du moteur : 8 s au départ et 3 s
pendant la lecture par défaut, 8 s et 5 s en production (réglés dans l'admin).
Les transitions de lecture et les pauses sont toujours transmises immédiatement.

Exemple de coût graphique, sans prétendre mesurer les FPS : un film 3840 × 2160
affiché sur 400 pixels CSS de large avec un ratio de pixels de 2 utilise un
canvas 800 × 450. Cela représente environ 96 % de fragments en moins. Le
décodage et l'import de texture restent à la résolution source. Le filtrage
linéaire intervient désormais avant le traitement couleur lorsque le canvas est
réduit. Les formules de conversion restent les mêmes, mais les pixels aux
contours ne sont donc pas nécessairement identiques à une réduction après rendu.

Ces choix suivent les [recommandations WebGL de MDN](https://developer.mozilla.org/en-US/docs/Web/API/WebGL_API/WebGL_best_practices).

### Cadence du rendu HDR

Le shader dessine au plus une fois par rafraîchissement d'écran, et seulement quand
la vidéo montre une nouvelle image. Il ne se cale plus sur
`requestVideoFrameCallback`, qui
[ne garantit pas un rappel par image](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback) :
une image sans rappel n'était jamais dessinée. Mesures de décembre 2026 sur un film
3840 × 1608 dont chaque image porte son numéro, relu dans le canvas, en régime
établi sur un Radeon 860M :

| Navigateur | Film et écran | Images sautées avant | Après |
| --- | --- | --- | --- |
| Firefox 162 | 24p, 60 Hz | 22 % | 0 |
| Firefox 162 | 24p, 180 Hz | 5 % | 0 |
| Firefox 162 | 60p | 59 % | 0 |
| Chrome 159 | passage en plein écran | gel de 2 s | 0 à 2 images |

Pour reconnaître une nouvelle image, `VideoFrame.timestamp` donne son instant exact
sous Chromium et WebKit. Firefox 162 le rend en secondes entières, inutilisables :
trois signaux imparfaits y sont réunis, le compteur `totalVideoFrames`, les rappels
vidéo, et la cadence mesurée, qui dit quand l'image suivante est due. Un dessin en
trop est invisible, une image manquée se voit.

Sous Chromium, la vidéo native passe à une opacité nulle tant que le canvas la
couvre. Sans cela, le navigateur la recomposait à l'entrée du plein écran et figeait
l'image le temps de compiler sa propre conversion HDR.

Limites connues :

- Un processeur saturé ne fait rien perdre. Une carte graphique saturée par un autre
  programme fait encore sauter des images à un film HDR 60p sous Firefox. Le 24p et
  Chrome tiennent.
- Sur un écran HDR, Chrome affiche la vidéo lui-même, sans le canvas. Avec un écran
  HDR simulé, le passage en plein écran l'a figé une à trois secondes aux deux
  premières lectures, puis plus du tout une fois ses programmes en cache. Une page nue
  avec une seule balise vidéo HDR gèle aussi : le défaut est dans Chrome, et aucune
  parade essayée côté page ne l'a évité.
- WebKit a été mesuré sous Linux, sans accélération graphique : aucune image perdue
  en 24p. Un vrai Safari, un téléphone et une TV restent à vérifier.

### Autres leviers examinés

| Piste | Décision et limite |
| --- | --- |
| Worker Hls.js | Déjà activé, avec les permissions CSP nécessaires et la bibliothèque servie localement |
| Adaptation automatique du débit ou de la résolution | Hls.js la propose déjà, mais il faut plusieurs versions vidéo. Le flux unique actuel ne peut pas devenir un 1080p moins lourd avec un réglage du lecteur |
| Versions mobiles 1080p ou 720p | Réduiraient aussi le décodage, l'import GPU et le débit. Demandent une source alternative ou un réencodage, exclu par la règle actuelle de copie vidéo exacte |
| Lecture native sans canvas | Évite l'import GPU et le shader. Le fichier porte les vraies métadonnées couleur, donc la lecture native affiche des couleurs correctes, mais sans le tone mapping de référence ni le rendu commun entre navigateurs (voir la courbe vidéo de Firefox plus haut) |
| Shaka Player | Prend en charge HLS et DASH, mais utilise aussi le lecteur du navigateur. Son remplacement ne supprime pas notre shader ni le coût du décodage du même fichier |
| Media Capabilities | Peut indiquer `supported`, `smooth` et `powerEfficient` pour une configuration. Utile pour choisir entre plusieurs sources, sans garantir la fluidité du canvas ajouté après décodage |
| OffscreenCanvas, WebCodecs, WebGPU | Déplacement ou remplacement du rendu à envisager si les optimisations simples ne suffisent pas. La gestion des images, leur transfert et la disponibilité du décodeur HEVC demanderaient un autre pipeline |
| Table de conversion couleur pré calculée | Pourrait réduire les calculs du shader, au prix d'interpolation, de mémoire et de nouveaux tests HDR. Aucun gain garanti face au coût de l'import vidéo |
| Cache et serveur | Les segments privés sont déjà réutilisables après contrôle d'accès et validation ETag. Aucun changement de confidentialité pour gagner une requête |
| Préchargement massif | Adopté en novembre 2026 sous forme de réserve hors MSE (`public/reserve.js`), voir `docs/global-delivery.md`. Les reprises suivent la section « Chargement : ne jamais abandonner » |
| Téléchargement parallèle d'un même segment | Rien à gagner avec BBR sur le banc longue distance, sauf sur un lien saturé (+20 %). Non retenu |
| Variation de vitesse ou interpolation d'images | Non ajoutées : l'audio doit rester à vitesse normale et les images d'origine doivent être conservées |

Références : [configuration Hls.js](https://github.com/video-dev/hls.js/blob/master/docs/API.md),
[Shaka Player](https://shaka-project.github.io/shaka-player/docs/api/tutorial-welcome.html),
[Media Capabilities](https://developer.mozilla.org/en-US/docs/Web/API/Media_Capabilities_API).

Les tests automatiques couvrent la taille du canvas, les vérifications GPU,
la stabilité du DOM, la diffusion des états, les pauses communes, les pistes,
le plein écran et les mires couleur. Les 29 tests unitaires et d'intégration,
les scénarios Chromium et Firefox sous Windows, WebKit sous Ubuntu 24.04 via
WSL, et les quatre mires Chrome/Firefox ont réussi. Le scénario Linux a utilisé
Node 22, FFmpeg système et la commande Playwright `test --project=webkit`.
Ils ne mesurent pas le gain de FPS sur le Xiaomi 15T Pro. Android réel et Safari
sur appareils Apple restent à valider.

Le plein écran natif iOS n'est couvert que par les tests unitaires : ils rejouent
sa séquence d'événements (`webkitbeginfullscreen`, `webkitpresentationmodechanged`,
`resize` de la fenêtre pour la rotation) et vérifient que la taille des
sous-titres se recalcule depuis `screen`. Aucun iPhone ni iPad réel n'a confirmé
ce comportement.

## Timestamps des segments

À la segmentation HLS (`-hls_segment_type fmp4`), ffmpeg ramène le `cto` du
premier échantillon d'un fragment sur la plus petite PTS du fragment. Quand le
fragment démarre sur une keyframe suivie d'images leading (open GOP : la
keyframe est présentée après elles), deux échantillons du fragment portent
alors exactement la même PTS. Chrome/MSE rejette l'`appendBuffer` entier en
silence — aucune erreur, aucun quota — et la lecture gèle définitivement à cet
endroit. Aucune option de muxing testée n'évite ce clamp.

Après le packaging, `prepareMovie` scanne donc les tables `trun` de chaque
segment (`src/hls-pts.js`, en-têtes seulement). La keyframe ramenée laisse un
trou de deux images à sa vraie place, et Chrome sautait une image à chaque
jointure (une saccade toutes les 4 s sur un HEVC open GOP). Son `cto` est donc
réécrit pour qu'elle retrouve ce trou, le pas étant la durée médiane des
échantillons. Sans trou net (VFR, plusieurs images manquantes), le repli décale
le `cto` de l'échantillon en collision d'une milliseconde, soit
`round(timescale/1000)` ticks, le timescale étant lu dans le `mdhd` de l'init.
Seuls des champs de 4 octets sont réécrits, en place et atomiquement. Un second
passage ne change rien. Un segment réparé par l'ancien décalage d'1 ms est
reconnu (deux PTS à moins d'un quart d'image et un trou de deux images) et
remis sur sa grille par `--fix`.

Pour vérifier ou réparer une bibliothèque déjà préparée :

    node scripts/repair-hls-pts.mjs --check data/movies   # lecture seule, exit 1 si quelque chose à réparer
    node scripts/repair-hls-pts.mjs --fix --journal rep.jsonl data/movies

### Jointures entre fragments

ffmpeg écrit la durée d'un échantillon comme l'écart de DTS avec le suivant.
Sur une source horodatée à la milliseconde (MKV), l'écart de PTS diffère d'un
tick de source : à 16 kHz, des images de 656, 672 et 688 ticks. La dernière
image présentée d'un fragment finit alors 1 ms (16 ticks) **après** la
keyframe du fragment suivant. Joués dans l'ordre, rien ne se voit. Mais quand
hls.js ajoute un fragment devant un voisin déjà tamponné (seek en arrière,
fragment rechargé), MSE retire les images que le nouvel append recouvre
(« coded frame removal ») : la keyframe du voisin disparaît, et avec elle
toutes les images qui en dépendent.

Mesuré sur les segments de La La Land (H264, prod), en ajoutant N puis N+1,
puis N-1, puis à nouveau N :

- Firefox efface le fragment N entier à l'ajout de N-1, puis N+1 au
  rechargement de N ;
- Chrome garde N, mais efface N+1 au rechargement de N ;
- WebKit ne perd rien.

La lecture bute ensuite sur le trou. Le 29 octobre, sur Sinister (H264),
un seek en arrière sous Firefox a laissé un trou de 0,166 s sous la tête de
lecture et la séance est restée bloquée jusqu'au rechargement.

Après la réparation des doublons, `prepareMovie` recadre donc chaque jointure
(`repairSeams`, `src/hls-pts.js`) : la durée de l'échantillon qui déborde est
ramenée sur le début du fragment suivant, et le `cto` des échantillons décodés
après lui grandit d'autant. Leur DTS recule de quelques ticks, aucune PTS ne
bouge. Seuls des champs de 4 octets du `trun` sont réécrits, en place.
Les mêmes segments réparés ne perdent plus rien dans les trois moteurs.

Le script `repair-hls-pts.mjs` traite les jointures avec les doublons (`--check` les
compte, `--fix` les recadre et les journalise pour le retour arrière).

Une réparation réécrit les octets en place : la génération ne change pas.
L'ETag servi par `/media` porte taille et mtime du fichier (`no-cache` +
revalidation à chaque requête), donc toute réparation rétroactive invalide
automatiquement les clients — à la prochaine revalidation ils reçoivent un
200 et le segment corrigé. Republier avec une nouvelle génération
(re-préparation) reste le moyen de forcer un re-téléchargement complet.

## Tampon et réserve de la salle

La salle ne démarre que si chaque membre a `minBuffer` secondes (8 par défaut)
tamponnées devant la position commune. Trois situations peuvent rendre cette
réserve impossible à atteindre, alors que le lecteur, lui, s'estime servi.
Membre et salle s'attendent alors jusqu'au rechargement de la page.

**Plafond de hls.js sous la réserve.** À chaque `QuotaExceededError`, hls.js
réduit `maxMaxBufferLength` pour le reste de la session (`reduceMaxBufferLength`).
Le 29 octobre, sur une TV LG de 2 Go dont le budget MSE tient deux fragments
AV1 de 35 Mo, trois refus l'ont fait passer de 25 à 12,6 puis 6,3 s : hls.js
cessait de charger à 7,8 s quand la salle en attendait 8. `HlsJsBackend` pose un
plancher à `minBuffer + 1` s (`floorForwardBuffer`, `public/backends.js`).
Au-dessus, la réduction s'applique toujours. Le plancher ne réclame que le
fragment en cours et le suivant, ce qui tient dans un tel budget.

**Tête de lecture dans un trou de quelques images.** Si des images manquent
à une jointure, un élément en lecture s'arrête à l'intérieur du trou. En pause, ni
le navigateur ni hls.js ne le franchissent. `playableSpan` (`public/sync-core.js`)
considère qu'une plage commençant moins de `HEAD_GAP` (0,25 s) après la tête de
lecture se joue d'un seul tenant. `bufferEnd` y mesure la réserve. Le membre en
pause se cale au début de cette plage, et il rapporte ce début comme
`bufferedStart`, que la salle accepte déjà comme position alignée (même
tolérance qu'en tête de film).

**Fin du film hors d'atteinte.** Près de la fin, la réserve demandée s'arrête à la
durée du film. La durée du conteneur compte aussi les sous-titres et les pistes
écartées, donc elle peut dépasser ce que les spectateurs chargent. La salle
s'arrêtait alors pour de bon quelques secondes avant la fin. `preparedDuration`
(`src/media.js`) mesure la fin dans les derniers segments : celle de la vidéo, ou
de la piste audio la plus courte si elle va plus loin. Les films préparés avant
cette mesure sont corrigés au démarrage du serveur. Les navigateurs arrondissent
à la microseconde la fin de ce qu'ils tiennent, la salle accepte donc 50 ms de
moins (`END_SLACK`, `src/sync/room.js`).

## Chargement : ne jamais abandonner

Une panne réseau ne doit ni arrêter ni finir un film que le tampon couvre encore.

- **Le chargeur réessaie lui-même** (`patientLoader`, `public/backends.js`), pour tout ce que
  hls.js charge : manifeste, listes, segments, sous-titres. hls.js ne voit jamais la panne, donc
  n'arrête aucun chargement et ne vide pas son compteur d'erreurs. Serveur injoignable ou réponse
  5xx : nouvel essai après 1, 2 puis 4 s, sans fin. Requête muette : nouvel essai aussitôt.
- **Seul le silence compte, pas la durée.** Un segment de 35 Mo à 8 Mbit/s met 35 s à arriver. Une
  limite sur la durée totale le coupait et le recommençait sans fin. La limite porte donc sur
  15 s sans recevoir un octet (`INACTIVITY_MS`), dans ce chargeur comme dans la réserve.
- **Une réponse 4xx reste une erreur.** hls.js l'essaie un nombre fini de fois, puis le lecteur
  s'arrête et demande à la salle pourquoi : session expirée, ou fichier absent du serveur.
- **Une erreur de sous-titres n'arrête plus le film.** Une piste retirée du serveur est
  désélectionnée, et le chargement du film repart.
- Une erreur de décodage garde sa reprise unique, rendue après une minute saine.
- Le message « Reconnexion au film » n'apparaît que si l'avance passe sous `minBuffer`, au bord
  de l'image tant qu'elle avance. Dix échecs sur un même fichier pendant que les autres
  arrivent, ou que le serveur répond par une erreur, donnent un message plus précis.

**Pistes.** L'application est seule à choisir les sous-titres. hls.js relit le mode des pistes et
prenait la première piste `hidden` pour un choix du spectateur : il la téléchargeait pour rien.
`onTextTracksChanged` est neutralisé, et chaque piste passe en `hidden` avant la lecture. Firefox
arrête l'image un instant quand une piste quitte `disabled` pendant le film, ce qui gelait la salle
au premier choix. Un changement de langue passe par `nextAudioTrack` : le segment en cours reste
audible et seule la suite est vidée, ce qui laisse à la nouvelle langue le temps d'arriver.
L'avance sonore retombe donc à quelques secondes, et un changement pendant une coupure peut
manquer de son.

Ces points s'appuient sur des parties privées de hls.js. `test/hls-internals.test.js` les vérifie
sur le fichier livré, et la version est dans l'URL de la page.

## Ce qui arrête la salle, et ce qui ne l'arrête pas

Un membre qui n'est plus prêt pendant la lecture fige la séance pour tous. Le signal doit donc
être vrai.

- **Un hoquet de moins d'une seconde reste local** (`STALL_GRACE_MS`, `public/sync-core.js`). Il
  couvre `waiting`, un déplacement du moteur et un élément sans image (`stalled`, `seeking`,
  `data`), à trois conditions : la salle joue, le départ est passé, et il reste plus de
  `lowBuffer` d'avance. Un vrai manque de film est donc signalé sans délai. Une seconde reste sous
  la dérive que le lecteur corrige, le hoquet ne laisse pas de trace.
- **Un saut de hls.js n'est pas un déplacement.** hls.js avance l'élément pour passer un trou, et
  ce `seeking` partait comme une commande à toute la salle. La barre et les touches passent
  par `player.seek()`. Seul le lecteur natif, qui a ses propres boutons en plein écran sur iOS,
  relaie encore les siens.
- **Perdre le réseau n'est pas demander une pause.** L'événement `offline` le signale, la séance
  garde son envie de jouer.
- **Un onglet caché n'a plus de minuteries fiables** (une par minute sous Chrome). Les messages de la
  salle, eux, arrivent toujours : ils déclenchent le rapport, la mesure d'horloge et le départ
  que les minuteries auraient dû lancer.

## Pendant une coupure, le film continue

Une coupure arrêtait toute la salle, et rien ne repartait sans un clic. La règle est maintenant
la même des deux côtés : tant que le film déjà chargé couvre le silence, personne ne s'arrête.

**Chez le spectateur coupé.** La page garde le dernier état de la salle et sa dernière horloge, et
continue à jouer, `outageMax` au plus (120 s par défaut). Un bandeau le dit au bord de l'image.
Lecture, pause et déplacement sont refusés : un film mis en pause ici seul, personne ne saurait
le relancer. Le son et les pistes restent libres. En pause ou en attente, rien ne change.

- Une websocket muette depuis 4 s est remplacée, sans attendre une fermeture qui peut ne jamais
  venir. Une seule ouverture à la fois, abandonnée après 5 s.
- L'horloge de la nouvelle connexion se remplit à part, et remplace l'ancienne après trois mesures.
  Si le serveur a redémarré (`bootId`), ce que dit la salle attend cette horloge.
- **Rattraper seul.** Un lecteur en retard, ou resté en pause pendant que la salle joue, se
  déplace dans ce qu'il a chargé. Si la salle est ailleurs, il vise devant elle et l'attend, et
  chaque nouvelle visée va deux fois plus loin que la précédente.

**Chez les autres.** Chaque rapport dit jusqu'où la page peut jouer sans réseau (`coverUntil` : fin du
tampon, prolongée par la réserve, pour la piste qui manque la première). La salle s'y fie
pendant le silence. Une seconde avant la fin de cette couverture, elle s'arrête et attend (D1).

- Un absent ne retient jamais un départ demandé par quelqu'un d'autre, ni un gel dû à un autre.
  Il est alors **en rattrapage** : il ne compte plus, jusqu'à 2 s passées en phase avec `minBuffer`
  devant lui.
- Après 10 s d'attente, tout le monde peut choisir « Continuer sans X » (`skip`), qui met X en
  rattrapage. Refusé si personne d'autre n'est prêt.
- Si plus personne de connecté ne regarde, la salle s'arrête, et repart là où le premier revenu
  s'était arrêté.
- Plus personne, et les places expirent : la salle revient où le plus avancé de ses spectateurs
  était quand on l'a entendu pour la dernière fois. Une page qui a continué seule dit où elle en est.
- Une commande porte son heure et n'est plus appliquée 5 s après.
- Un départ reçu en retard ne fige plus la salle (`no-ack`) : il se rattrape.

**Changer de langue.** La page garde d'avance les prochaines minutes des autres pistes audio, et des
sous-titres dès qu'on en lit (`public/side-tracks.js`), environ un pour cent du poids de l'image. Le rapport le signale
(`switching`), et la salle n'y voit pas un manque de film pendant 5 s.

Une page chargée avant ce changement garde les anciennes règles, dans la même salle.

## Savoir avant le film si ça tiendra

Quand la connexion est plus lente que le film, aucune réserve ne suffit : il faut attendre avant de
lancer, et savoir combien. Le lecteur joue donc la suite du film à l'avance, toutes les deux secondes
(`public/forecast.js`), et affiche sous le titre « Prêt pour tout le film », « Attendre N min avant
de lancer » ou « Risque de coupure vers 1 h 12 ». Chacun voit aussi la prévision des autres.

- **Le poids du film** vient de `segments.json`, écrit à la préparation à côté des playlists : durée
  et poids de chaque segment vidéo et audio. Les anciens films le reçoivent au démarrage du serveur
  (`completeSegmentMaps`). Un passage lourd est donc vu d'avance, pas lissé dans une moyenne.
- **Le débit** est celui des octets qui arrivent vraiment, tous téléchargements confondus
  (`LinkMeter`), par tranches de 5 s sur 3 min. La valeur retenue est tenue pendant quatre
  cinquièmes du temps. Un silence de plus d'une seconde est une coupure, pas une lenteur : il ne
  compte pas. L'estimation de hls.js ne sert pas, la réserve lui fait croire à un réseau très rapide.
- **La simulation** charge les segments comme la réserve, deux à la fois qui se partagent le lien
  (celui dont l'image a besoin arrive donc plus tard que seul), dans la limite de ce que l'appareil peut garder,
  et cherche le premier qui arriverait trop tard pour laisser `lowBuffer` secondes d'avance. « Attendre »
  n'est proposé que si une attente suffit. Sinon le film s'arrêtera, et l'heure annoncée est celle
  d'un départ immédiat.

**Après un manque de film**, repartir avec `minBuffer` secondes arrêterait la salle à nouveau
aussitôt. Si la prévision annonce un autre arrêt dans les cinq minutes, le lecteur à court demande un
peu d'avance (bloqueur `ahead`, 90 s au plus) tant que des segments arrivent. Ce bloqueur est le seul
que la salle accepte d'ignorer : « Lancer quand même » (commande `go`) fait repartir tout le monde,
jusqu'au prochain arrêt.

Sur Safari en HLS natif, le lecteur ne voit pas les téléchargements et n'annonce rien.

## Un redémarrage du serveur ne se voit pas

Le serveur écrit dans `data/state.json` les séances ouvertes, leurs participants, la position du
film et les sessions (`src/state.js`) : à chaque changement, toutes les 5 s pendant une lecture,
et une dernière fois avant de fermer les connexions.

Au démarrage suivant, une salle qui jouait il y a moins de 30 s est restaurée **en lecture**, là où
le film en serait. Ses participants sont absents pour l'instant, mais couverts par ce qu'ils
avaient annoncé : ils jouent sur leur lancée, reviennent à leur place avec la même époque, et rien
ne s'arrête. La page garde son ancienne horloge et son ancien état jusqu'à trois mesures de la
nouvelle, puis passe de l'une à l'autre d'un coup.

Après un arrêt plus long, ou si la salle attendait, elle attend ses participants à la position
sauvegardée, 15 s au plus, puis repart avec ceux qui sont là.

- Le fichier ne contient jamais un jeton, seulement son empreinte SHA-256, et n'est lisible que par
  le serveur (0600). Une session d'administration y est liée au mot de passe qui l'a ouverte : en
  changer les révoque toutes, comme avant.
- À l'arrêt, les téléchargements en cours ont 1,5 s. Un segment de 35 Mo sur un lien lent
  retenait sinon l'arrêt jusqu'à sa fin.
- `rooms.json`, l'ancien fichier des séances instrumentées, reste à jour : une version plus ancienne
  remise en service ne lit que lui. Il n'est lu ici que si `state.json` manque.

## Sur une TV

`isTv()` (`public/device.js`) lit l'agent utilisateur réel : `Web0S`, `Tizen`, `SmartTV`. Jamais
l'année du modèle, LG met à jour ses TV depuis 2022. `localStorage.movieTv` vaut `on` ou `off`
pour corriger une erreur.

- **Aucun rendu WebGL**, quoi que la TV dise de son écran ou de son décodeur. Un film 4K HDR dans
  le shader ralentirait toute la séance. Sa propre chaîne vidéo présente le HDR ou le convertit.
  `hdr=shader` reste une échappatoire volontaire.
- **Pas d'amplificateur de volume** : LG indique que `createMediaElementSource()` n'est pas pris
  en charge, et le branchement ne se défait pas.
- **Une seule vidéo** : la caméra de l'autre n'est pas affichée, son nom l'est.
- **Une petite réserve, un téléchargement à la fois** : 96 Mio, 32 Mio sous 2 Go. Aucun appareil
  n'en est privé, c'est elle qui remplit à temps un tampon de deux segments.

**La vitesse se vérifie au lieu de se supposer.** La dérive se corrige en jouant à 0,96 ou 1,04, et
LG écrit que seule la vitesse 1,0 existe. Après 5 s de correction, le lecteur compare la
progression réelle à celle demandée. Sans effet deux fois de suite, il n'utilise plus la vitesse
de la séance : en avance, il attend sur place. En retard, il se déplace dans ce qu'il a déjà
chargé. La salle n'en sait rien, sauf si ce déplacement prend plus d'une seconde, ce que
l'autotest mesure.

**Autotest.** `/device-test.html`, ouvert depuis les réglages du lecteur sur une TV ou par un
administrateur, mesure en trois minutes ce que l'appareil sait faire : réponses HDR, film tenu
en mémoire, vitesse, déplacements, débit. Un second bouton, facultatif, essaie le stockage et la
mémoire : la page peut en mourir, et le dit à sa visite suivante. Les résultats s'affichent et
rejoignent le journal de la séance (`device-test`).

**HDR sur un écran HDR.** `decodingInfo` n'accepte qu'un codec. La question contenait aussi le codec
audio, donc la réponse était toujours non et tout film HDR avec du son passait par le shader,
même sur un écran HDR.

## Départ commun

Quand tous les membres sont prêts, la salle annonce une heure de départ
(`startsAt`) et chaque lecteur arme son minuteur. L'avance laissée à cette annonce
suit la connexion la plus lente. Chaque rapport porte la pire des trois dernières
mesures d'aller-retour du membre (`rtt`), la salle prend la plus grande, ajoute
120 ms et ne descend pas sous 250 ms. `startDelay` (1 s par défaut) n'est plus une
attente fixe mais le plafond de cette avance. Il s'applique en entier dès qu'un
membre n'envoie pas de mesure, comme une page restée ouverte pendant une mise à
jour du serveur.

Une lecture demandée depuis une pause part sur les rapports de cette pause, sans
en attendre de nouveaux. La salle les juge comme les autres : récents, tampon
suffisant, position alignée. Tant qu'elle attend un membre, le seek qui aboutit
ou le segment qui complète sa réserve provoque un rapport immédiat, sans attendre
le suivant. Les segments d'après n'en provoquent pas : le serveur ignore ce qui
dépasse 40 messages par seconde.

Si le réseau d'un membre ralentit juste au moment de l'annonce, celle-ci peut lui
parvenir après l'heure de départ. Il démarre alors aussitôt, avec ce retard sur
les autres, au lieu de rester en pause jusqu'à ce que la salle s'arrête pour lui.
Le temps accordé pour acquitter le départ se compte depuis l'annonce
(`startDelay` + 500 ms), il ne raccourcit donc pas avec l'avance.

## Arrivée dans une séance en cours

Rejoindre une séance qui joue n'arrête personne. L'arrivant rattrape le film par ses propres
moyens (`catching`) et la salle ne l'attend qu'une fois en phase depuis deux secondes, avec
`minBuffer` secondes de film. Une séance en pause, ou une page d'avant ce changement, l'attend
comme les autres. Pour que l'arrivée soit courte, le lecteur charge le film avant d'ouvrir le
WebSocket, pendant que le spectateur tape son pseudo. Il est alors « retenu »
(`held`, `public/sync-player.js`) : la salle ne le connaît pas, il ne joue rien et ne
demande pas le son. Annuler la boîte du pseudo le démonte.

`GET /api/rooms/:id` donne l'état de la salle et `serverNow`, l'heure sur l'horloge de
`startsAt`. Le lecteur en déduit où en est un film en cours et le charge un peu plus
loin, d'un vingtième de seconde par milliseconde d'aller-retour, 5 s au plus : ce que la
salle joue pendant que les premiers segments voyagent serait téléchargé pour rien. Tant
que la boîte reste ouverte, la tête de lecture suit la salle à l'intérieur du tampon. Un
seek hors du tampon annulerait les segments en route, il n'a lieu que si la salle est
hors de portée du segment attendu. Au bout de deux minutes le film cesse de suivre.

Avant l'inscription, le lecteur ne vise que `minBuffer` + 12 s et la réserve n'ajoute que
5 s, un segment à la fois. Les segments suivants partageraient le lien avec ceux que la
salle va attendre, et le spectateur peut encore renoncer. Les objectifs habituels
reviennent dès que la salle peut partir avec lui.

Une fois le pseudo validé, la salle est relue, car le film ou la position ont pu changer.

- La salle ne joue pas : le spectateur la rejoint aussitôt, il n'arrête personne.
- La salle joue : il attend d'avoir `minBuffer` + 1 s devant elle, le son débloqué et une
  image prête, et entre donc presque en phase.

Cette attente est bornée à 5 s après la validation. Sur un lien trop lent pour finir à
temps, l'arrivant entre quand même, et rattrape. Au bout d'un moment il peut demander une pause. L'attente dépasse cette borne dans un seul
cas : la salle n'a pas encore atteint le début de ce qui est chargé, et la rejoindre plus
tôt ferait tout jeter. La borne vient d'une mesure à 280 ms d'aller-retour et 40 Mbit/s :
jusqu'à 5 s, l'arrivant voit le film bouger au plus tard au même moment qu'en rejoignant
tout de suite. À 6 s il attend plus d'une seconde de plus. L'événement `entry` du journal (`docs/telemetry.md`) donne l'attente
et l'avance de chaque arrivée.

## Gestes sur la barre de progression

Un glissé sur la barre Plyr émet un `input` par mouvement de pointeur (environ
60 par seconde). Le lecteur n'envoie qu'un `seek` par geste : la commande part
150 ms après le dernier `input` (`SEEK_SETTLE_MS`, `public/sync-core.js`), et un
seul seek reste en vol par epoch ; la position où le geste s'est posé suit
l'état qui répond au premier. Le lecteur n'envoie aucun rapport pendant ces
150 ms : l'élément est déjà en pause, la salle y lirait un décrochage, se
figerait et refuserait le seek qui arrive juste après.

Plyr met aussi l'élément en pause tant que la barre est tenue et le relance au
relâchement (« pause while seeking »). Cette bascule appartient au geste, pas à
la salle : `app.js` encadre les gestionnaires de Plyr (`beginLocalToggle` /
`endLocalToggle`) et l'événement `pause` ou `play` qui en résulte est compté pour
rester local, comme les pauses du lecteur lui-même (`pendingPauses`). La salle
ne reçoit que le seek et garde `wantsPlay` : elle reprend d'elle-même à la
nouvelle position.
