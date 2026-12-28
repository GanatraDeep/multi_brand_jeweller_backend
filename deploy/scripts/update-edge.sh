#!/usr/bin/env bash
# Installs or reloads the shared Caddy edge proxy from the files shipped with a deploy.
#   update-edge.sh [production|staging]
set -euo pipefail
SRC=/opt/jeweller/${1:-production}/caddy
DEST=/opt/jeweller/caddy
mkdir -p "$DEST"
if [ ! -f "$DEST/.env" ]; then
  echo "WARNING: $DEST/.env is missing (MAIN_DOMAIN=..., ACME_EMAIL=...); edge proxy not updated. See docs/DEPLOYMENT.md" >&2
  exit 0
fi
cp "$SRC/Caddyfile" "$SRC/docker-compose.yml" "$DEST/"
cd "$DEST"
docker compose up -d
docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile
echo "Edge proxy up to date"
