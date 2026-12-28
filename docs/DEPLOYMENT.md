# Deployment: Hostinger VPS + GitHub Actions

Every push to `main` builds and tests the code, then **waits for a developer to approve** before it touches
production. The approved deploy backs up the database, applies migrations, restarts the service and checks it
is healthy, rolling back automatically if not. Pushes to `develop` deploy to staging without approval.

The frontend repo deploys the storefront and admin to the same server the same way (see its README).

## What runs on the server

```
/opt/jeweller/
├── caddy/        Caddy edge proxy (ports 80/443, automatic HTTPS) — shared by both environments
├── production/   docker-compose.yml, scripts/, .env, versions.env, backups/
│                 postgres · api :3000 · storefront :3001 · admin :3002   (localhost only)
└── staging/      same stack on :3100 / :3101 / :3102 with its own database
```

| Hostname | Goes to |
| --- | --- |
| `api.<domain>` | production API |
| `admin.<domain>` | production admin/ERP |
| any brand domain (e.g. `fezyfashion.com`) | production storefront; certificate issued on first visit if the domain is registered on a storefront |
| `staging-api.<domain>`, `staging-admin.<domain>` | staging API and admin |
| `staging-shop.<domain>/?brand=<slug>` | staging storefront for any brand |

## Quick setup (one command)

1. At the domain's DNS, remove any parked `A`/`AAAA`/`CNAME` records for `@` and `www`, then add two `A` records
   pointing to the VPS IP: `@` and `*`.
2. On the VPS as root:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/GanatraDeep/multi_brand_jeweller_backend/main/deploy/scripts/setup-vps.sh -o setup-vps.sh
   bash setup-vps.sh --check                       # shows what is on the server, changes nothing
   bash setup-vps.sh example.com owner@example.com
   ```

This does steps 3, 4 and 6 below for production, building the images on the server. Run it again to deploy the newest
`main` by hand. For automatic deploys from GitHub, continue with
step 5; `bash setup-vps.sh --github <VPS_IP>` prints the four secrets it asks for.

## One-time setup, step by step

### 1. Buy and prepare the VPS

1. Buy a Hostinger **KVM 2** (or larger) with **Ubuntu 24.04**. Note its IP address.
2. Choose the main domain for the admin and API (e.g. `example.com`) and create DNS `A` records pointing to the
   VPS IP for: `api`, `admin`, `staging-api`, `staging-admin`, `staging-shop`.
3. Point each brand domain (`@` and `www`) to the VPS IP as well, whenever the brand is ready.

### 2. Create the deploy key (on your computer)

```bash
ssh-keygen -t ed25519 -f jeweller-deploy -N "" -C "github-actions-deploy"
```

`jeweller-deploy.pub` goes on the server; `jeweller-deploy` (private) goes into GitHub secrets.

### 3. Bootstrap the server (as root, once)

```bash
ssh root@<VPS_IP>
curl -fsSL https://raw.githubusercontent.com/GanatraDeep/multi_brand_jeweller_backend/main/deploy/scripts/bootstrap-vps.sh -o bootstrap.sh
bash bootstrap.sh "$(cat <<'KEY'
<paste the contents of jeweller-deploy.pub>
KEY
)"
```

This installs Docker, the firewall (only 22/80/443 open), fail2ban and automatic security updates, creates the
`deploy` user, the `/opt/jeweller` folders and a nightly backup job. SSH password login is turned off only once root has
an SSH key of its own: add yours with `ssh-copy-id root@<VPS_IP>` and run the script again.

### 4. Create the environment files (as `deploy`)

```bash
ssh deploy@<VPS_IP>
# Edge proxy
cat > /opt/jeweller/caddy/.env <<'EOF2'
MAIN_DOMAIN=example.com
ACME_EMAIL=you@example.com
EOF2
# Production and staging: copy deploy/env.example from this repo and fill it in
nano /opt/jeweller/production/.env
nano /opt/jeweller/staging/.env
chmod 600 /opt/jeweller/*/.env
```

Generate secrets with `openssl rand -base64 48`. Staging uses ports 3100/3101/3102, `APP_ENV=staging`,
`ALLOW_BRAND_OVERRIDE=true` and its own `PUBLIC_API_URL` / `CORS_ORIGINS`.

### 5. GitHub settings (both repos)

**Environments** (Settings → Environments):

| Environment | Protection | Deployment branches |
| --- | --- | --- |
| `production` | Required reviewers: the developers allowed to approve deploys | `main` only |
| `staging` | none | `develop` only |

**Environment secrets** (add to both environments):

| Secret | Value |
| --- | --- |
| `VPS_HOST` | the VPS IP |
| `VPS_USER` | `deploy` |
| `VPS_SSH_KEY` | contents of the private key `jeweller-deploy` |
| `VPS_KNOWN_HOSTS` | output of `ssh-keyscan -t ed25519 <VPS_IP>` |

Because the secrets live on the environment, the production SSH key is only released to a job after approval.
Required reviewers are free on public repositories; private repositories need GitHub Enterprise for this gate.

**Branch protection** for `main` (and `develop`): require a pull request and the `CI` check to pass.

### 6. First deploy

1. Create the `develop` branch from `main` and push; staging deploys automatically.
2. Merge `develop` into `main`; approve the run in the Actions tab; production deploys.
3. Create the first super admin and the four brands (safe to re-run):
   ```bash
   ssh deploy@<VPS_IP>
   cd /opt/jeweller/production
   docker compose --env-file .env --env-file versions.env run --rm seed
   ```
4. Log in to `https://admin.<domain>` and change the seeded password. Replace the `*.localhost` seed domains
   with the real brand domains in the admin.

## Day-to-day

**Approve a production deploy:** Actions → the running "Deploy API" workflow → Review deployments → Approve.

**Roll back by hand:** re-run an older successful "Deploy" workflow, or on the server:

```bash
cd /opt/jeweller/production
./scripts/deploy.sh production api sha-<older commit>
```

**Restore a backup** (stops the API first):

```bash
cd /opt/jeweller/production
docker compose --env-file .env --env-file versions.env stop api
gunzip -c backups/<file>.sql.gz | docker compose --env-file .env --env-file versions.env exec -T postgres \
  sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1' # into an emptied database
docker compose --env-file .env --env-file versions.env start api
```

**Backups made in the admin** (Backup & restore) live in the `backups` volume of the environment, apart from the nightly
dumps above. Download the important ones: a copy on the same server is lost with the server.

**Off-server backups:** install an rclone remote (e.g. Cloudflare R2) as the `deploy` user and set
`RCLONE_REMOTE=r2:jeweller-backups` in the environment's `.env`.

**Logs:** `docker compose --env-file .env --env-file versions.env logs -f api` in the environment folder.

## Adding a new brand

1. Admin → Storefronts → New: name, slug, business model, theme, domains.
2. List products on it with its own prices, discounts, MOQ and images.
3. Point the brand domain's DNS at the VPS. Caddy issues HTTPS on the first visit. No deploy needed.
