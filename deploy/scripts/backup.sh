#!/usr/bin/env bash
# Dumps one environment's database to /opt/jeweller/<env>/backups, keeps 14 days,
# and copies it off-server when RCLONE_REMOTE is set in .env.
#
#   backup.sh <production|staging> [label]
set -euo pipefail

ENV_NAME=${1:?environment}
LABEL=${2:-nightly}
DIR=/opt/jeweller/${ENV_NAME}
cd "$DIR"
mkdir -p backups

env_value() { grep -E "^$1=" .env | tail -1 | cut -d= -f2- | sed 's/[[:space:]]*#.*$//'; }
DB=$(env_value POSTGRES_DB)
USER=$(env_value POSTGRES_USER)
FILE="backups/${ENV_NAME}-$(date -u +%Y%m%dT%H%M%SZ)-${LABEL}.sql.gz"

docker compose --env-file .env --env-file versions.env -f docker-compose.yml \
  exec -T postgres pg_dump -U "$USER" -d "$DB" --no-owner --format=plain | gzip > "$FILE"
echo "Backup written: $DIR/$FILE ($(du -h "$FILE" | cut -f1))"

# Uploaded images live in the compose project's "uploads" volume.
UPLOADS_FILE="backups/${ENV_NAME}-$(date -u +%Y%m%dT%H%M%SZ)-${LABEL}-uploads.tar.gz"
docker compose --env-file .env --env-file versions.env -f docker-compose.yml run --rm --no-deps -T --entrypoint tar api -czf - -C /app uploads > "$UPLOADS_FILE" 2>/dev/null \
  || { rm -f "$UPLOADS_FILE"; echo "No uploads to back up yet"; }
find backups -name '*.tar.gz' -mtime +14 -delete
find backups -name '*.sql.gz' -mtime +14 -delete

REMOTE=$(env_value RCLONE_REMOTE || true)
if [ -n "${REMOTE:-}" ] && command -v rclone > /dev/null; then
  rclone copy "$FILE" "$REMOTE/$ENV_NAME/"
  if [ -f "$UPLOADS_FILE" ]; then rclone copy "$UPLOADS_FILE" "$REMOTE/$ENV_NAME/"; fi
  echo "Copied to $REMOTE/$ENV_NAME/"
fi
