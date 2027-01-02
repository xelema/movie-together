#!/usr/bin/env bash
# Holds a deployment or a preview back while a film plays in production, and remembers it:
# .github/workflows/deferred.yml starts it again once the evening is over.
#
#   bash deploy/guard.sh deploy <sha>
#   bash deploy/guard.sh preview-<PR number> <PR number>
#
# Writes `busy=true` to $GITHUB_OUTPUT when it must wait. Everything that is not a clear
# "busy" lets the work go on: a broken production must stay deployable.
set -uo pipefail
name=$1 value=$2
pending=${PENDING_DIR:-$HOME/.cache/movie-together/deferred}
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

state=$(docker exec -i "${APP_CONTAINER:-movie-together-app-1}" node --input-type=module - < "$here/guard.mjs" 2>/dev/null) || state='free (container unreachable)'
echo "production : ${state:-free (no answer)}"
mkdir -p "$pending"
case "$state" in
  busy*)
    printf '%s\n' "$value" > "$pending/$name"
    echo "::warning::un film est en cours : travail reporte, il repartira seul apres la seance"
    echo "busy=true" >> "$GITHUB_OUTPUT"
    ;;
  *) rm -f -- "$pending/$name" ;;
esac
