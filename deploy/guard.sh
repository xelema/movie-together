#!/usr/bin/env bash
# Holds a deployment or a preview back while a film plays in production, and remembers it:
# .github/workflows/deferred.yml starts it again once the evening is over.
#
#   bash deploy/guard.sh ask <name> <value>    waits if a film is on, and notes the work
#   bash deploy/guard.sh drop <name>           this work is done, or no longer wanted
#   bash deploy/guard.sh resume <name> <value> like ask, for work started again: also stops
#                                              when the note is gone or names something newer
#
# <name> is `deploy` or `preview-<PR number>`, <value> the commit or the PR number. The note is
# what is still wanted, so only the work it names can come back. Writes `busy=true` to
# $GITHUB_OUTPUT when the work must stop here. Everything that is not a clear "busy" lets it go
# on: a broken production must stay deployable.
set -uo pipefail
action=$1 name=${2:?} value=${3:-}
pending=${PENDING_DIR:-${HOME:?}/.cache/movie-together/deferred}
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
mkdir -p "$pending"

if [ "$action" = drop ]; then rm -f -- "${pending:?}/${name:?}"; exit 0; fi
if [ "$action" = resume ] && [ "$(cat "$pending/$name" 2>/dev/null)" != "$value" ]; then
  echo "::notice::ce travail reporte n'est plus demande : il a ete remplace ou annule"
  echo "busy=true" >> "$GITHUB_OUTPUT"
  exit 0
fi
state=$(docker exec -i "${APP_CONTAINER:-movie-together-app-1}" node --input-type=module - < "$here/guard.mjs" 2>/dev/null) || state=free
if [ "$state" = busy ]; then
  printf '%s\n' "$value" > "$pending/$name"
  echo "::warning::production occupee : travail reporte, il repartira seul plus tard"
  echo "busy=true" >> "$GITHUB_OUTPUT"
elif [ "$action" = ask ]; then
  # This work goes on now: whatever waited under its name is out of date.
  rm -f -- "${pending:?}/${name:?}"
fi
