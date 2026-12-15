#!/bin/bash
# fal Campaign Maker — one-command launcher.
#   ./run.sh           development app (workspace: ./projects in this clone)
#   ./run.sh package   open the packaged build (workspace: ~/Documents/fal Campaign Maker/projects)
# Never touches fal Movie Maker, its profile or its workspace.
set -euo pipefail
cd "$(dirname "$0")"

# Movie Maker's override must never leak into this app.
unset FALMM_WORKSPACE_ROOT

PACKAGED="release/mac-arm64/fal Campaign Maker.app"

# Load only FAL_KEY. The shared env file may hold free-text notes that are not
# valid shell, so it is parsed rather than sourced.
if [ -z "${FAL_KEY:-}" ] && [ -f "$HOME/.config/fal/env" ]; then
  FAL_KEY="$(sed -n 's/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}FAL_KEY=//p' "$HOME/.config/fal/env" | tail -n 1)"
  FAL_KEY="${FAL_KEY%\"}"; FAL_KEY="${FAL_KEY#\"}"
  FAL_KEY="${FAL_KEY%\'}"; FAL_KEY="${FAL_KEY#\'}"
  export FAL_KEY
fi

if [ "${1:-}" = "package" ]; then
  if [ ! -d "$PACKAGED" ]; then
    echo "Package missing — build it with: npm run package:mac"
    exit 1
  fi
  echo "Opening packaged fal Campaign Maker"
  exec "$PACKAGED/Contents/MacOS/fal Campaign Maker" "${@:2}"
fi

if [ ! -d node_modules ]; then
  echo "Installing dependencies..."
  npm install
fi

echo "Starting fal Campaign Maker (dev workspace: ./projects)"
npm run dev
