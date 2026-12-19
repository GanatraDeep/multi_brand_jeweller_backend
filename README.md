# multi_brand_jeweller_backend

Central API, database and deploy pipeline for the multi-brand jewellery ERP and its storefronts.
One API and one PostgreSQL database serve the admin/ERP, every brand storefront and the desktop apps.

## Stack

| Part | Choice |
| --- | --- |
| Runtime | Node.js 22, TypeScript |
| API | NestJS 12 |
| Database | PostgreSQL 17 via Prisma 7 (versioned SQL migrations in `prisma/migrations`) |
| Validation | zod |
| Tests | Vitest (unit + end-to-end against a real database) |
| Lint/format | Biome |
| Deploy | Docker image on GHCR → Hostinger VPS with Docker Compose + Caddy, via GitHub Actions |

## How brands work

A brand is a **storefront** row (`Storefront` + `StorefrontDomain`), created from the admin. Each has its own
business model (B2B wholesale, B2B semi-wholesale, D2C), price display mode, default MOQ, theme and settings.
Products, variants and stock are global; `StorefrontProduct` holds each brand's price, discount, MOQ and image
selection for a product. Adding a fifth brand needs no code change: create it, list products on it, point its
domain at the server.

The public storefront API (`/store/*`) picks the brand from the `X-Storefront` (slug) or `X-Storefront-Host`
header, or the request host.

## API overview

| Area | Routes | Notes |
| --- | --- | --- |
| Auth | `POST /auth/login`, `GET /auth/me` | JWT bearer tokens |
| Companies | `/admin/companies` | Super admin creates/edits |
| Storefronts (brands) | `/admin/storefronts` | Super admin creates/edits, with domains |
| Staff | `/admin/users`, `PUT /admin/users/:id/memberships` | Per-company permissions |
| Categories | `/admin/categories` | SKU prefix + auto counter, variation attributes |
| Products | `/admin/products`, `PUT /admin/products/:id/listings` | Auto SKU (RG001…), variants, images, per-brand listing |
| Inventory | `/admin/inventory/stock`, `/admin/inventory/movements` | Quantity, value, full movement ledger |
| Purchases | `/admin/purchases` | Stock in. Needs `X-Company-Id` |
| Sales | `/admin/sales`, `POST /admin/sales/:id/cancel` | Stock out, refuses overselling. Needs `X-Company-Id` |
| Storefront | `/store/config`, `/store/categories`, `/store/products`, `/store/products/:sku` | Public |
| Ops | `/health`, `/store/domain-check` | Health check, Caddy on-demand TLS |

## Local development

Prerequisites: Node 22, pnpm 10, PostgreSQL 16+ running locally.

```bash
cp .env.example .env            # then edit DATABASE_URL / JWT_SECRET
pnpm install
pnpm db:migrate                 # applies migrations (and creates new ones when you change schema.prisma)
pnpm build && pnpm db:seed      # super admin from SEED_ADMIN_*, the 4 brands, starter categories
pnpm dev                        # http://localhost:3000
```

Tests (`TEST_DATABASE_URL` points at a separate, migrated database; the e2e suite truncates it):

```bash
createdb jeweller_test
DATABASE_URL=postgresql://jeweller:jeweller@localhost:5432/jeweller_test pnpm db:deploy
TEST_DATABASE_URL=postgresql://jeweller:jeweller@localhost:5432/jeweller_test pnpm test
```

### Changing the database

1. Edit `prisma/schema.prisma`.
2. `pnpm db:migrate --name short_description` creates `prisma/migrations/<timestamp>_short_description/migration.sql`.
3. Commit the schema and the migration together. CI fails if they disagree.
4. Keep migrations additive (add, backfill, remove later) so an app rollback never needs a database rollback.

## Branches and deploys

| Branch | Deploys to | Gate |
| --- | --- | --- |
| feature branch → PR | nothing | CI must pass |
| `develop` | staging | automatic |
| `main` | production | a developer approves in GitHub Actions |

Each deploy backs up the database, runs `prisma migrate deploy`, restarts the API and checks `/health`.
A failed migration stops the deploy with the old version still running; a failed health check rolls back to
the previous image. Full server setup: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).
