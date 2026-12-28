#!/usr/bin/env bash
# Puts the whole system live on a VPS with one command. Run as root on Ubuntu:
#
#   bash setup-vps.sh --check                       # only looks, changes nothing
#   bash setup-vps.sh <main-domain> <owner-email>   # e.g. bash setup-vps.sh example.com owner@example.com
#   bash setup-vps.sh --github <server-ip>          # prints the four secrets GitHub needs to deploy here
#
# Prepares the server (bootstrap-vps.sh), generates the secrets, builds the images from the public
# repositories, starts database + API + website + admin, seeds the first login and brands, and starts HTTPS.
# Safe to run again: existing secrets and data are kept, and the newest code is deployed.
#
# Optional environment variables:
#   REF            branch to deploy from both repositories (default: main)
#   BACKEND_REF / FRONTEND_REF   the same, one repository at a time
#   SKIP_SYSTEM=1  skip packages, firewall and users (rehearsals only)
set -euo pipefail

BACKEND_REPO=https://github.com/GanatraDeep/multi_brand_jeweller_backend.git
FRONTEND_REPO=https://github.com/GanatraDeep/multi_brand_jeweller_frontend.git
BACKEND_REF=${BACKEND_REF:-${REF:-main}}
FRONTEND_REF=${FRONTEND_REF:-${REF:-main}}
BASE=/opt/jeweller
DIR=$BASE/production
SRC=$BASE/src

step() { printf '\n== %s\n' "$*"; }
fail() { echo "STOPPED: $*" >&2; exit 1; }
as_deploy() { runuser -u deploy -- "$@"; }

[ "$(id -u)" = 0 ] || fail "run this as root"

if [ "${1:-}" = --github ]; then
  IP=${2:?server IP address}
  [ -f /root/jeweller-deploy ] || fail "/root/jeweller-deploy is missing; run the setup first"
  printf '\nVPS_HOST\n%s\n\nVPS_USER\ndeploy\n\nVPS_KNOWN_HOSTS\n%s %s\n\nVPS_SSH_KEY (private: paste it only into GitHub, including the BEGIN and END lines)\n' \
    "$IP" "$IP" "$(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)"
  cat /root/jeweller-deploy
  exit 0
fi

# ── Look before touching anything ──
step "What is on this server"
. /etc/os-release
MEM_MB=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
DISK_GB=$(df -BG --output=avail / | tail -1 | tr -dc 0-9)
echo "System:  $PRETTY_NAME, $(nproc) CPU, ${MEM_MB} MB memory, ${DISK_GB} GB free"
echo "Docker:  $(docker --version 2>/dev/null || echo 'not installed')"
if command -v docker > /dev/null; then docker ps -a --format 'Container: {{.Names}} ({{.Image}}, {{.Status}})' || true; fi
echo "Ours:    $([ -f "$DIR/.env" ] && echo 'already set up' || echo 'not set up yet')"
echo "Listening:"
ss -H -tlnp 2>/dev/null | awk '{print "  " $4 "  " $6}' | sort -u
FOREIGN=$(ss -H -tlnp '( sport = :80 or sport = :443 )' 2>/dev/null | grep -v '"caddy"' || true)
[ -z "$FOREIGN" ] || echo "NOTE: another program already uses port 80 or 443"
[ "${1:-}" != --check ] || exit 0

DOMAIN=${1:?main domain, e.g. example.com}
OWNER_EMAIL=${2:?email address for the first admin login}
[[ "$DOMAIN" =~ ^[a-z0-9.-]+\.[a-z]+$ ]] || fail "'$DOMAIN' is not a domain"
[[ "$OWNER_EMAIL" =~ ^[^[:space:]@]+@[^[:space:]@]+$ ]] || fail "'$OWNER_EMAIL' is not an email address"
[ -z "$FOREIGN" ] || fail "ports 80 and 443 must be free. In use by: $FOREIGN"
[ "$DISK_GB" -ge 10 ] || fail "less than 10 GB of disk is free"

step "Downloading the code (backend: $BACKEND_REF, frontend: $FRONTEND_REF)"
command -v git > /dev/null || { apt-get update -q; DEBIAN_FRONTEND=noninteractive apt-get install -yq git; }
mkdir -p "$SRC"
fetch() { # <folder> <repository> <branch>
  [ -d "$SRC/$1/.git" ] || git init -q "$SRC/$1"
  git -C "$SRC/$1" fetch -q --depth 1 "$2" "$3"
  git -C "$SRC/$1" checkout -qf --detach FETCH_HEAD
}
fetch backend "$BACKEND_REPO" "$BACKEND_REF"
fetch frontend "$FRONTEND_REPO" "$FRONTEND_REF"

KEY=/root/jeweller-deploy
if [ "${SKIP_SYSTEM:-0}" != 1 ]; then
  step "Preparing the server"
  # Building the websites needs about 4 GB; small servers get swap for it.
  if [ "$MEM_MB" -lt 6000 ] && [ -z "$(swapon --noheadings --show)" ]; then
    fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile > /dev/null && swapon /swapfile
    echo '/swapfile none swap sw 0 0' >> /etc/fstab
  fi
  if [ ! -f "$KEY.pub" ]; then ssh-keygen -q -t ed25519 -f "$KEY" -N "" -C github-actions-deploy; fi
  bash "$SRC/backend/deploy/scripts/bootstrap-vps.sh" "$(cat "$KEY.pub")"
fi

step "Settings"
install -d -o deploy -g deploy "$BASE" "$DIR" "$BASE/caddy"
cp -r "$SRC/backend/deploy/." "$DIR/"
if [ ! -f "$DIR/.env" ]; then
  secret() { openssl rand -hex "$1"; }
  (umask 077; cat > "$DIR/.env" <<ENV
APP_ENV=production
API_PORT=3000
STOREFRONT_PORT=3001
ADMIN_PORT=3002
PUBLIC_API_URL=https://api.$DOMAIN
ALLOW_BRAND_OVERRIDE=false

POSTGRES_DB=jeweller
POSTGRES_USER=jeweller
POSTGRES_PASSWORD=$(secret 24)

JWT_SECRET=$(secret 48)
JWT_EXPIRES_IN=12h
MAIL_SECRET=$(secret 48)
CORS_ORIGINS=https://admin.$DOMAIN

SEED_ADMIN_EMAIL=$OWNER_EMAIL
SEED_ADMIN_PASSWORD=$(secret 8)
ENV
  )
  echo "Created $DIR/.env with new secrets"
else
  echo "Kept the existing $DIR/.env"
fi
[ -f "$BASE/caddy/.env" ] || (umask 077; printf 'MAIN_DOMAIN=%s\nACME_EMAIL=%s\n' "$DOMAIN" "$OWNER_EMAIL" > "$BASE/caddy/.env")
touch "$DIR/versions.env"
chown -R deploy:deploy "$DIR" "$BASE/caddy"

API_TAG=sha-$(git -C "$SRC/backend" rev-parse HEAD | cut -c1-12)
WEB_TAG=sha-$(git -C "$SRC/frontend" rev-parse HEAD)
step "Building (about 5 to 15 minutes the first time)"
IMAGES=ghcr.io/ganatradeep
docker build -q -t "$IMAGES/multi_brand_jeweller_backend:$API_TAG" --build-arg "APP_VERSION=$API_TAG" "$SRC/backend"
for app in admin storefront; do
  docker build -q -t "$IMAGES/multi_brand_jeweller_frontend/$app:$WEB_TAG" -f "$SRC/frontend/apps/$app/Dockerfile" "$SRC/frontend"
done

step "Starting"
export SKIP_PULL=1 # the images were just built here
as_deploy "$DIR/scripts/deploy.sh" production api "$API_TAG"
as_deploy "$DIR/scripts/deploy.sh" production storefront "$WEB_TAG"
as_deploy "$DIR/scripts/deploy.sh" production admin "$WEB_TAG"
cd "$DIR"
as_deploy docker compose --env-file .env --env-file versions.env run --rm seed
as_deploy "$DIR/scripts/update-edge.sh" production
docker builder prune -f > /dev/null || true

step "Done"
as_deploy docker compose --env-file .env --env-file versions.env ps --format 'table {{.Service}}\t{{.Status}}'
cat <<TXT

Admin:  https://admin.$DOMAIN   (opens once the domain's DNS points here)
Login:  $(grep ^SEED_ADMIN_EMAIL= .env | cut -d= -f2-)
First password, to change after logging in:  grep SEED_ADMIN_PASSWORD $DIR/.env
Values for automatic deploys from GitHub:   bash setup-vps.sh --github <server-ip>
TXT
