#!/usr/bin/env bash
# Deploie le projet sur les VM distantes : archive locale construite une fois,
# copie scp, build Docker et redemarrage des services, en parallele sur chaque
# hote. A lancer depuis Git Bash apres une modification :
#
#   bash deploy/deploy.sh
#
# Hotes : variable SSH_HOST (liste separee par des espaces), sinon lus dans
# .env via PROD_SSH_HOST.
#
# Options via variables d'environnement :
#   SSH_HOST    un ou plusieurs hotes (defaut : .env PROD_SSH_HOST)
#   SSH_KEY     cle privee            (defaut : .env PROD_SSH_KEY, sinon ~/.ssh/id_rsa)
#   REMOTE_DIR  dossier sur la VM     (defaut : movie-together, relatif au home)
#   PUSH_ENV    fichier local envoye comme .env distant (un seul hote a la fois)
#   DURING_FILM 1 pour deployer meme si un film est en cours
#
# Les cles GEMINI_API_KEY, GOOGLE_API_KEY, ADMIN_PASSWORD_FR_KO et
# ADMIN_PASSWORD_FR_VI du .env local sont propagees au .env distant de chaque
# hote a chaque deploiement, une valeur locale vide laisse la ligne distante
# inchangee. ADMIN_PASSWORD reste sur le serveur en repli du compte fr-ko.
#
# Exemples :
#   SSH_HOST=ubuntu@192.0.2.20 bash deploy/deploy.sh
#   PUSH_ENV=.env.production SSH_HOST=ubuntu@192.0.2.10 bash deploy/deploy.sh
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

env_var() { [[ -f $2 ]] || return 0; sed -n "s/^$1=//p" "$2" | head -1; }
sh_quote() {
  local sq="'" q="'\''"
  printf "'%s'" "${1//"$sq"/$q}"
}

# SSH_HOST explicite est pris tel quel, sinon l'hote par defaut vient de .env.
if [[ -z ${SSH_HOST:-} ]]; then
  SSH_HOST=$(env_var SSH_HOST .env.production)
  SSH_HOST=${SSH_HOST:-$(env_var PROD_SSH_HOST .env)}
fi
[[ -n ${SSH_HOST// /} ]] || { echo "SSH_HOST requis : SSH_HOST=ubuntu@192.0.2.10 bash deploy/deploy.sh" >&2; exit 1; }
SSH_KEY=${SSH_KEY:-$(env_var PROD_SSH_KEY .env)}
SSH_KEY=${SSH_KEY:-$HOME/.ssh/id_rsa}
SSH_KEY=${SSH_KEY/#\~/$HOME}
REMOTE_DIR=${REMOTE_DIR:-movie-together}
PUSH_ENV=${PUSH_ENV:-}
GEMINI_API_KEY=${GEMINI_API_KEY:-$(env_var GEMINI_API_KEY .env)}
GOOGLE_API_KEY=${GOOGLE_API_KEY:-$(env_var GOOGLE_API_KEY .env)}
ADMIN_PASSWORD_FR_KO=${ADMIN_PASSWORD_FR_KO:-$(env_var ADMIN_PASSWORD_FR_KO .env)}
ADMIN_PASSWORD_FR_VI=${ADMIN_PASSWORD_FR_VI:-$(env_var ADMIN_PASSWORD_FR_VI .env)}

SSH_OPTS=(-i "$SSH_KEY" -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15)

[[ -f $SSH_KEY ]] || { echo "Cle SSH introuvable : $SSH_KEY" >&2; exit 1; }
if [[ -n $PUSH_ENV && ! -f $PUSH_ENV ]]; then
  echo "Fichier PUSH_ENV introuvable : $PUSH_ENV" >&2
  exit 1
fi

read -ra HOSTS <<< "$SSH_HOST"
if [[ -n $PUSH_ENV && ${#HOSTS[@]} -gt 1 ]]; then
  echo "PUSH_ENV ecrirait le meme .env partout (DOMAIN compris) : vise un seul hote via SSH_HOST." >&2
  exit 1
fi

echo ">> Construction de l'archive"
TARBALL=$(mktemp)
SECRETS_FILE=$(umask 077 && mktemp)
cleanup_local() {
  if [[ -n ${TARBALL:-} ]]; then rm -f -- "$TARBALL"; fi
  if [[ -n ${SECRETS_FILE:-} ]]; then rm -f -- "$SECRETS_FILE"; fi
}
trap cleanup_local EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
chmod 600 "$SECRETS_FILE"
{
  printf 'GEMINI_API_KEY=%s\n' "$GEMINI_API_KEY"
  printf 'GOOGLE_API_KEY=%s\n' "$GOOGLE_API_KEY"
  printf 'ADMIN_PASSWORD_FR_KO=%s\n' "$ADMIN_PASSWORD_FR_KO"
  printf 'ADMIN_PASSWORD_FR_VI=%s\n' "$ADMIN_PASSWORD_FR_VI"
} > "$SECRETS_FILE"
tar -czf "$TARBALL" \
  --exclude='./.git' \
  --exclude='./node_modules' \
  --exclude='./data' \
  --exclude='./dist' \
  --exclude='./e2e' \
  --exclude='./test' \
  --exclude='./test-results' \
  --exclude='./playwright-report' \
  --exclude='./.env' \
  --exclude='./.env.*' \
  --exclude='*.log' \
  .

deploy_one() {
  local host=$1 remote_dir_q push_cmd upload_cmd remote_tgz remote_tgz_q state
  remote_dir_q=$(sh_quote "$REMOTE_DIR")

  echo ">> Connexion a $host"
  ssh "${SSH_OPTS[@]}" "$host" 'echo connecte'
  # Sans reponse claire (premiere installation, serveur casse), rien n'est a proteger.
  state=$(ssh "${SSH_OPTS[@]}" "$host" 'd=docker; $d info >/dev/null 2>&1 || d="sudo docker"; $d exec -i movie-together-app-1 node --input-type=module -' < deploy/guard.mjs 2>/dev/null) || state=free
  if [[ $state == busy && ${DURING_FILM:-} != 1 ]]; then
    echo "Un film est en cours sur $host. Attends la fin, ou relance avec DURING_FILM=1." >&2
    exit 1
  fi

  if [[ -n $PUSH_ENV ]]; then
    echo ">> Envoi de $PUSH_ENV comme .env distant"
    push_cmd='case $1 in /*) d=$1 ;; *) d=$HOME/$1 ;; esac; case $d in "$HOME"|"/"|"") echo "REMOTE_DIR invalide : $d" >&2; exit 1 ;; esac; f=$(umask 077 && mktemp); cleanup() { if [[ -n ${f:-} ]]; then rm -f -- "$f"; fi; }; trap cleanup EXIT; trap "exit 129" HUP; trap "exit 130" INT; trap "exit 143" TERM; chmod 600 "$f"; cat > "$f"; mkdir -p "$d" 2>/dev/null || sudo mkdir -p "$d"; install -m 600 "$f" "$d/.env" 2>/dev/null || sudo install -m 600 "$f" "$d/.env"'
    ssh "${SSH_OPTS[@]}" "$host" "bash -euo pipefail -c $(sh_quote "$push_cmd") _ $remote_dir_q" < "$PUSH_ENV"
  fi

  echo ">> Envoi du projet vers $host"
  upload_cmd='case $1 in /*) d=$1 ;; *) d=$HOME/$1 ;; esac; case $d in "$HOME"|"/"|"") echo "REMOTE_DIR invalide : $d" >&2; exit 1 ;; esac; mkdir -p "$d" >/dev/null 2>&1 || sudo mkdir -p "$d" >/dev/null; f=$(umask 077 && mktemp); ok=0; cleanup() { if (( ! ok )) && [[ -n ${f:-} ]]; then rm -f -- "$f"; fi; }; trap cleanup EXIT; trap "exit 129" HUP; trap "exit 130" INT; trap "exit 143" TERM; cat > "$f"; ok=1; printf "%s\n" "$f"'
  remote_tgz=$(ssh "${SSH_OPTS[@]}" "$host" "bash -euo pipefail -c $(sh_quote "$upload_cmd") _ $remote_dir_q" < "$TARBALL")
  [[ -n $remote_tgz ]] || { echo "Echec d'envoi de l'archive vers $host" >&2; exit 1; }
  remote_tgz_q=$(sh_quote "$remote_tgz")

  echo ">> Extraction et reconstruction sur $host"
  {
    cat <<'REMOTE_HEAD'
set -euo pipefail
APP_DIR=
REMOTE_TGZ=$2
FSUDO=
TMP_DIR=
SECRETS_FILE=$(umask 077 && mktemp)
cleanup() {
  if [[ -n ${SECRETS_FILE:-} ]]; then rm -f -- "$SECRETS_FILE"; fi
  if [[ -n ${REMOTE_TGZ:-} ]]; then rm -f -- "$REMOTE_TGZ"; fi
  if [[ -n ${TMP_DIR:-} ]]; then ${FSUDO:-} rm -rf -- "$TMP_DIR"; fi
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
chmod 600 "$SECRETS_FILE"
base64 -d > "$SECRETS_FILE" <<'__SECRETS_B64__'
REMOTE_HEAD
    base64 < "$SECRETS_FILE"
    printf '__SECRETS_B64__\n'
    cat <<'REMOTE_BODY'
case $1 in /*) APP_DIR=$1 ;; *) APP_DIR=$HOME/$1 ;; esac

# Refuse de vider un dossier sensible si REMOTE_DIR est mal configure.
case $APP_DIR in "$HOME"|"/"|"") echo "REMOTE_DIR invalide : $APP_DIR" >&2; exit 1 ;; esac

# Certains fichiers distants peuvent appartenir a root (ex. .env cree via sudo).
if [[ -d $APP_DIR && ! -w $APP_DIR ]] || [[ -f $APP_DIR/.env && ! -r $APP_DIR/.env ]]; then
  FSUDO=sudo
fi

if ! $FSUDO test -f "$APP_DIR/.env"; then
  echo "ERREUR : $APP_DIR/.env absent sur le serveur." >&2
  echo "Cree-le avec DOMAIN, ADMIN_PASSWORD et MEDIA_DIR (modele : .env.example)," >&2
  echo "ou relance avec PUSH_ENV=fichier bash deploy/deploy.sh pour l'envoyer." >&2
  exit 1
fi

TMP_DIR=$($FSUDO mktemp -d)
$FSUDO tar -xzf "$REMOTE_TGZ" -C "$TMP_DIR"
rm -f -- "$REMOTE_TGZ"
REMOTE_TGZ=
$FSUDO cp -a "$APP_DIR/.env" "$TMP_DIR/.env"
# Les secrets vivent dans le .env local : les valeurs recues sur stdin
# remplacent les lignes distantes, une valeur vide conserve la ligne.
while IFS= read -r kv || [[ -n $kv ]]; do
  [[ $kv == *=* ]] || continue
  key=${kv%%=*}
  val=${kv#*=}
  case $key in
    GEMINI_API_KEY|GOOGLE_API_KEY|ADMIN_PASSWORD_FR_KO|ADMIN_PASSWORD_FR_VI) ;;
    *) continue ;;
  esac
  [[ -n $val ]] || continue
  $FSUDO sed -i "/^${key}=/d" "$TMP_DIR/.env"
  printf '%s=%s\n' "$key" "$val" | $FSUDO tee -a "$TMP_DIR/.env" >/dev/null
done < "$SECRETS_FILE"
rm -f -- "$SECRETS_FILE"
SECRETS_FILE=
$FSUDO chmod 600 "$TMP_DIR/.env"

$FSUDO find "$APP_DIR" -mindepth 1 -maxdepth 1 ! -name '.env' -exec rm -rf {} +
$FSUDO cp -a "$TMP_DIR"/. "$APP_DIR"/
$FSUDO rm -rf "$TMP_DIR"
TMP_DIR=

cd "$APP_DIR"
# Reglages reseau hote : BBR tient mieux les liens transcontinentaux et
# ip_forward protege le NAT Docker d'un sysctl --system qui le remettrait a 0.
# Best-effort, le conteneur proxy a deja BBR via compose.yaml.
if sudo -n true 2>/dev/null; then
  sudo install -m644 deploy/99-movie-together-network.conf /etc/sysctl.d/ &&
    sudo sysctl -p /etc/sysctl.d/99-movie-together-network.conf ||
    echo "Attention : sysctl hote non applique." >&2
else
  echo "Attention : pas de sudo, sysctl hote (BBR, ip_forward) non applique." >&2
fi
if docker info >/dev/null 2>&1; then DSUDO=; else DSUDO=sudo; fi
$DSUDO docker compose config --quiet
$DSUDO docker compose up -d --build --wait --wait-timeout 300
$DSUDO docker compose ps
REMOTE_BODY
  } | ssh "${SSH_OPTS[@]}" "$host" "bash -s -- $remote_dir_q $remote_tgz_q"
}

if ((${#HOSTS[@]} == 1)); then
  deploy_one "${HOSTS[0]}"
else
  pids=()
  for host in "${HOSTS[@]}"; do
    (set -o pipefail; deploy_one "$host" 2>&1 | sed -u "s/^/[${host##*@}] /") &
    pids+=($!)
  done
  fail=0
  for pid in "${pids[@]}"; do wait "$pid" || fail=1; done
  ((fail == 0)) || { echo ">> Au moins un deploiement a echoue." >&2; exit 1; }
fi

echo ">> Deploiement termine. Les seances en cours reprennent seules."
