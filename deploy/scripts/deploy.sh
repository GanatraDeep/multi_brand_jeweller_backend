#!/usr/bin/env bash
# Deploys one component to one environment on the VPS. Called over SSH by GitHub Actions.
#
#   deploy.sh <production|staging> <api|storefront|admin> <image-tag>
#
# api: backs up the database, runs migrations (stops here on failure, old version keeps running),
#      restarts the API, health-checks it and rolls back to the previous image if unhealthy.
set -euo pipefail

ENV_NAME=${1:?environment}
COMPONENT=${2:?component}
TAG=${3:?image tag}
DIR=/opt/jeweller/${ENV_NAME}
cd "$DIR"

compose() { docker compose --env-file .env --env-file versions.env -f docker-compose.yml "$@"; }
env_value() { grep -E "^$1=" .env | tail -1 | cut -d= -f2- | sed 's/[[:space:]]*#.*$//'; }
log() { echo "[deploy ${ENV_NAME}/${COMPONENT}] $*"; }

case "$COMPONENT" in
  api)        VAR=API_TAG;        SERVICES=(api);        PORT=$(env_value API_PORT);        HEALTH_PATH=/health ;;
  storefront) VAR=STOREFRONT_TAG; SERVICES=(storefront); PORT=$(env_value STOREFRONT_PORT); HEALTH_PATH=/api/health ;;
  admin)      VAR=ADMIN_TAG;      SERVICES=(admin);      PORT=$(env_value ADMIN_PORT);      HEALTH_PATH=/ ;;
  *) echo "Unknown component: $COMPONENT" >&2; exit 2 ;;
esac

touch versions.env
PREV=$(grep -E "^${VAR}=" versions.env | cut -d= -f2- || true)
set_tag() { sed -i "/^${VAR}=/d" versions.env; echo "${VAR}=$1" >> versions.env; }

log "deploying ${TAG} (previous: ${PREV:-none})"
set_tag "$TAG"
if [ "${SKIP_PULL:-0}" != 1 ] && ! compose pull "${SERVICES[@]}"; then
  log "image pull failed"; [ -n "$PREV" ] && set_tag "$PREV"; exit 1
fi

if [ "$COMPONENT" = api ]; then
  compose up -d --wait postgres
  log "backing up database before migrations"
  "$DIR/scripts/backup.sh" "$ENV_NAME" pre-deploy
  log "running migrations"
  if ! compose run --rm migrate; then
    log "MIGRATION FAILED - keeping the previous version running"
    [ -n "$PREV" ] && set_tag "$PREV"
    exit 1
  fi
fi

compose up -d "${SERVICES[@]}"

log "health check on 127.0.0.1:${PORT}${HEALTH_PATH}"
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${PORT}${HEALTH_PATH}" > /dev/null; then
    log "healthy"
    docker image prune -f > /dev/null || true
    exit 0
  fi
  sleep 2
done

log "UNHEALTHY - rolling back to ${PREV:-nothing}"
compose logs --tail 50 "${SERVICES[@]}" || true
if [ -n "$PREV" ]; then
  set_tag "$PREV"
  compose up -d "${SERVICES[@]}"
fi
exit 1
