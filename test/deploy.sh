#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

# --- deploy/start.sh ---
mkdir -p "$work/deploy" "$work/bin"
cp "$root/deploy/start.sh" "$work/deploy/start.sh"
cat > "$work/bin/docker" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$CALLS"
EOF
chmod +x "$work/bin/docker"
export PATH="$work/bin:$PATH" CALLS="$work/calls"
if bash "$work/deploy/start.sh" 'https://bad.example' >/dev/null 2>&1; then exit 1; fi
test ! -e "$work/.env"
bash "$work/deploy/start.sh" films.example.com >/dev/null
grep -q '^DOMAIN=films.example.com$' "$work/.env"
grep -Eq '^ADMIN_PASSWORD=[a-f0-9]{48}$' "$work/.env"
before=$(sha256sum "$work/.env")
BBR=1 bash "$work/deploy/start.sh" >/dev/null
test "$before" = "$(sha256sum "$work/.env")"
grep -q 'compose -f compose.yaml up -d --build --wait' "$CALLS"

# --- deploy/deploy.sh secrets and PUSH_ENV hardening ---
proj="$work/proj"
local_tmp="$work/local-tmp"
remote_home="$work/remote-home"
remote_tmp="$work/remote-tmp"
remote_bin="$work/remote-bin"
ssh_log="$work/ssh.log"
mkdir -p "$proj/deploy" "$local_tmp" "$remote_home" "$remote_tmp" "$remote_bin"
cp "$root/deploy/deploy.sh" "$proj/deploy/deploy.sh"
cp "$root/compose.yaml" "$proj/compose.yaml"
touch "$work/fake-key"
cat > "$work/push.env" <<'EOF'
DOMAIN=prod.example.com
ADMIN_PASSWORD=existing-admin-pass-123456
ADMIN_PASSWORD_FR_KO=old-ko-pass
ADMIN_PASSWORD_FR_VI=keep-vi-pass
EOF

cat > "$remote_bin/docker" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
cat > "$remote_bin/sudo" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
chmod +x "$remote_bin/docker" "$remote_bin/sudo"

cat > "$work/bin/scp" <<'EOF'
#!/usr/bin/env bash
echo "scp must not be used for PUSH_ENV" >&2
exit 99
EOF
cat > "$work/bin/ssh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$SSH_LOG"
while (( $# > 0 )); do
  case $1 in
    -i|-o) shift 2 ;;
    *) shift; break ;;
  esac
done
cmd="$*"
HOME="$REMOTE_HOME" TMPDIR="$REMOTE_TMP" PATH="$REMOTE_BIN:$PATH" sh -c "$cmd"
EOF
chmod +x "$work/bin/scp" "$work/bin/ssh"

if ! out=$(SSH_HOST="ubuntu@fake-host" \
SSH_KEY="$work/fake-key" \
REMOTE_DIR="movie-together" \
PUSH_ENV="$work/push.env" \
GEMINI_API_KEY="gemini-secret-abc=123" \
GOOGLE_API_KEY="google-secret-xyz" \
ADMIN_PASSWORD_FR_KO="ko-secret-pass-123456" \
ADMIN_PASSWORD_FR_VI="" \
TMPDIR="$local_tmp" \
SSH_LOG="$ssh_log" \
REMOTE_HOME="$remote_home" \
REMOTE_TMP="$remote_tmp" \
REMOTE_BIN="$remote_bin" \
  bash "$proj/deploy/deploy.sh" 2>&1); then
  printf '%s\n' "$out" >&2
  exit 1
fi

for leak in "gemini-secret-abc=123" "google-secret-xyz" "ko-secret-pass-123456" "/tmp/movie-night.env"; do
  if grep -Fq "$leak" "$ssh_log"; then
    echo "secret or predictable tmp path leaked in ssh args: $leak" >&2
    exit 1
  fi
done
remote_env="$remote_home/movie-together/.env"
grep -qx 'DOMAIN=prod.example.com' "$remote_env"
grep -qx 'GEMINI_API_KEY=gemini-secret-abc=123' "$remote_env"
grep -qx 'GOOGLE_API_KEY=google-secret-xyz' "$remote_env"
grep -qx 'ADMIN_PASSWORD_FR_KO=ko-secret-pass-123456' "$remote_env"
grep -qx 'ADMIN_PASSWORD_FR_VI=keep-vi-pass' "$remote_env"
if [[ $(uname -s) == Linux ]]; then
  test "$(stat -c '%a' "$remote_env")" = "600"
fi
test -z "$(ls -A "$local_tmp")"
test -z "$(ls -A "$remote_tmp")"

# Failure during PUSH_ENV must still clean up every temp file.
cat > "$remote_bin/install" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
chmod +x "$remote_bin/install"
if SSH_HOST="ubuntu@fake-host" \
   SSH_KEY="$work/fake-key" \
   REMOTE_DIR="movie-together" \
   PUSH_ENV="$work/push.env" \
   GEMINI_API_KEY="gemini-secret-abc=123" \
   TMPDIR="$local_tmp" \
   SSH_LOG="$ssh_log" \
   REMOTE_HOME="$remote_home" \
   REMOTE_TMP="$remote_tmp" \
   REMOTE_BIN="$remote_bin" \
     bash "$proj/deploy/deploy.sh" >/dev/null 2>&1; then
  exit 1
fi
test -z "$(ls -A "$local_tmp")"
test -z "$(ls -A "$remote_tmp")"

# --- preview, compose, and Caddyfile static checks ---
if grep -q 'adminPassword' "$root/.github/workflows/preview.yml"; then exit 1; fi
grep -q 'PREVIEW_DIR/pr-\$PR_NUMBER/metadata.json' "$root/.github/workflows/preview.yml"
grep -q 'chmod 600 "\$STATE/metadata.json"' "$root/deploy/preview/up.sh"
grep -q 'chmod 600 "\$STATE/preview.env"' "$root/deploy/preview/up.sh"
grep -q 'mem_limit: 2g' "$root/compose.yaml"
grep -q "cpus: '1.5'" "$root/compose.yaml"
grep -q 'mem_limit: 512m' "$root/compose.yaml"
grep -Eq '^[[:space:]]*protocols h1 h2$' "$root/deploy/Caddyfile"
grep -q 'unfilled-demo.duckdns.org' "$root/deploy/Caddyfile"
grep -q 'header X-Robots-Tag "noindex, nofollow"' "$root/deploy/Caddyfile"
grep -Eq '^[[:space:]]*stream_close_delay 5h$' "$root/deploy/Caddyfile"
grep -q 'reverse_proxy unfilled-demo:80' "$root/deploy/Caddyfile"

# --- deploy/guard.sh : un film en production reporte le travail et le note ---
guard="$work/guard"
mkdir -p "$guard"
run_guard() {
  : > "$guard/output"
  PENDING_DIR="$guard/deferred" GITHUB_OUTPUT="$guard/output" STATE="$1" bash "$root/deploy/guard.sh" "$2" deploy "$3" >/dev/null
}
cat > "$work/bin/docker" <<'EOF'
#!/usr/bin/env bash
cat >/dev/null
[ -n "$STATE" ] || exit 1
printf '%s\n' "$STATE"
EOF
stops() { grep -qx 'busy=true' "$guard/output"; }
goes_on() { test ! -s "$guard/output"; }
run_guard busy ask 0123abc; stops
grep -qx '0123abc' "$guard/deferred/deploy"
# Le film n'est pas fini : la relance attend encore. Il l'est : elle part.
run_guard busy resume 0123abc; stops
run_guard free resume 0123abc; goes_on
# Remplace par un commit plus recent, ou annule par un retour en arriere : elle ne part plus.
run_guard busy ask 4567def; run_guard free resume 0123abc; stops
run_guard free drop ''; test ! -e "$guard/deferred/deploy"
run_guard free resume 4567def; stops
# Rien en cours, ou un conteneur arrete, qui n'a aucune seance a proteger.
run_guard free ask 0123abc; goes_on
run_guard '' ask 0123abc; goes_on
# Un travail plus recent est passe entre-temps : celui qui attendait ne repart pas.
run_guard busy ask 0123abc; run_guard free ask 4567def; goes_on
test ! -e "$guard/deferred/deploy"

echo 'Deployment configuration and preservation checks passed.'
