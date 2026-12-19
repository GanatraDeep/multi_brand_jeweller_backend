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

find backups -name '*.sql.gz' -mtime +14 -delete

REMOTE=$(env_value RCLONE_REMOTE || true)
if [ -n "${REMOTE:-}" ] && command -v rclone > /dev/null; then
  rclone copy "$FILE" "$REMOTE/$ENV_NAME/"
  echo "Copied to $REMOTE/$ENV_NAME/"
fi
