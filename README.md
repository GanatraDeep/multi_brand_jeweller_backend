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
| Catalogue settings | `/admin/catalogue-settings` | Price rules, pieces per label, purchase-only products. Super admin edits |
| Sales | `/admin/sales`, `POST /admin/sales/:id/cancel` | Stock out, refuses overselling. Needs `X-Company-Id` |
| Dues | `/admin/reports/dues/customers`, `/admin/reports/dues/suppliers` | Unpaid bills by party and age; `format=xlsx` downloads Excel |
| Backups | `/admin/backups`, `/admin/backups/:id/restore`, `/admin/backups/wipe` | Super admin. See [Backup, restore and wipeout](#backup-restore-and-wipeout) |
| Order pricing | `POST /admin/sales/quote` | Line, coupon and whole-order discounts without saving anything |
| Sales by source | `GET /admin/sales/summary` | Website, app, video call, phone, offline; per brand |
| Shipping stickers | `/admin/shipping/stickers`, `/admin/shipping/templates` | One per parcel of each delivery order; super admin edits designs |
| Storefront | `/store/config`, `/store/categories`, `/store/products`, `/store/products/:sku` | Public |
| Catalogues | `/admin/catalogues`, `/store/catalogues/:token` | Photo PDF and web page of an order or a draft, built in the background |
| Integrations | `/admin/integrations` | WhatsApp or any HTTP API per event, with a playground and a sent log. Super admin only |
| Affiliates | `/admin/storefronts/:id/affiliates`, `/store/affiliate/*` | One program per brand. See [Affiliate program](#affiliate-program) |
| Private stores | `/admin/storefronts/:id/access/*`, `/store/access/*`, `/store/order-requests` | Per brand. See [Private stores](#private-stores) |
| Accounting | `/admin/accounting/*` | Separate books per brand, one combined view. See [Accounting](#accounting) |
| Ops | `/health`, `/store/domain-check` | Health check, Caddy on-demand TLS |

## Affiliate program

Each brand can run its own program, switched on in Affiliates > Program settings. The owner decides whether people
can sign up on the website, whether they are approved by hand, the commission, the return window and the minimum
withdrawal. Staff need the `affiliates.manage` permission; only the owner changes the rules and brand-wide rates.

- **Tracking**: `?ref=CODE` on any page of the brand's website, remembered for the days the rules say. An order with
  the affiliate's own coupon counts as theirs even without a click.
- **Commission**: the first rate that exists wins: the affiliate's rate for the product, then the category, the
  brand's rate for the product, then the category, the affiliate's default, the program default.
- **Wallet**: commission is pending until the order is delivered, the return window is over and (by default) it is
  fully paid. A cancelled order takes it back.
- **Withdrawals**: the affiliate asks from their panel; the office pays outside the system and records the reference.

## Private stores

The owner can make any brand private (`Storefront.isPrivate`) under Private stores in the admin. Brands that are not
private work as before.

- **What is withheld**: `StoreAccessService.require` guards products, categories, offers and the cart, so the server
  refuses them, not just the page. The home page keeps only its words, other pages lose their product sections, and
  menus lose their shop links. A new public route that shows products must call it too.
- **Ways in**: a customer signs in with an email code and asks for access, which the brand approves for good or until a
  date; a link that ends at a set time (`/access/<token>`); or a temporary account with a login ID and password. Every
  request checks them again, so ending one works from the next click.
- **Orders**: checkout is closed. The bag is sent as an `OrderRequest`, which holds no stock and no money. Accepting it,
  with lower quantities if needed, makes a normal order at the prices the customer saw.
- **Who decides**: `access.manage` for customers, links and accounts; `sales.read` and `sales.write` for order requests.
- **Notices**: email to the addresses in the settings, or else the owner and the brand's admins; and the events
  `access.requested`, `access.approved` and `order_request.created` for WhatsApp.
- **Not covered**: catalogues staff send by link keep working until they expire, blog posts stay public, and a photo's own
  address keeps working for someone who already has it.

## Accounting

Every brand has its own books, and a central set holds the shared stock and central bills. Reports cover one set or all
of them together. Staff need `accounting.read` or `accounting.write`; only the owner locks periods and closes years.

- **Automatic entries**: orders, invoices, payments, purchases, stock, payroll and affiliate commission are posted by
  `BooksSync` (`src/accounting/sync.service.ts`) before each report and every 10 minutes. The first run brings in
  everything recorded so far. Entries are worked out from the records, so running it again changes nothing.
- **Between brands**: when one brand sells central stock or pays another's bill, both books get the amount under
  "Balance with other brands". It cancels out in the combined view.
- **Stock** is valued at its moving average cost. The inventory page uses each product's default cost instead, so the two
  can differ.
- **By hand**: expenses (paid or unpaid), other income, transfers, journal entries, opening balances, credit and debit
  notes, refunds.
- **Bank**: upload the statement as `.xlsx` or `.csv`. Certain matches are made at once; the rest are matched or entered by
  hand.
- **GST**: figures for GSTR-1 and GSTR-3B per brand. Filing stays on the GST portal.
- **Locks**: nothing changes on or before the lock date. If an old order or bill changes later, the difference is posted as
  a correction on the first open day. Closing a financial year (April to March) locks it.

## Run everything locally with Docker (Windows, macOS, Linux)

The quickest way to try the whole system before any server exists. Needs Docker Desktop and Git.

```powershell
mkdir jeweller; cd jeweller
git clone https://github.com/GanatraDeep/multi_brand_jeweller_backend.git
git clone https://github.com/GanatraDeep/multi_brand_jeweller_frontend.git
# While the first pull requests are open, test their branch in both repos:
git -C multi_brand_jeweller_backend checkout claude/project-thread-m5ql2w
git -C multi_brand_jeweller_frontend checkout claude/project-thread-m5ql2w

cd multi_brand_jeweller_backend
docker compose up --build
```

The first build takes a few minutes. When the logs settle:

| Open | What |
| --- | --- |
| http://localhost:5173 | Admin / ERP. Sign in as `admin@example.com` / `change-me` |
| http://fezy-fashion.localhost:3001 | Fezy Fashion storefront (B2B) |
| http://bhagvat-imitation.localhost:3001 | Bhagvat Imitation storefront (B2B) |
| http://yamiluxe.localhost:3001 | Yamiluxe storefront (D2C) |
| http://brand-4.localhost:3001 | Brand 4 storefront (D2C) |
| http://localhost:3000/health | API health |
| `localhost:5432`, user/password/db `jeweller` | PostgreSQL, for pgAdmin or DBeaver |

`*.localhost` addresses work in Chrome and Edge with no setup. Storefronts stay empty until you create products
in the admin and give them a price on that brand.

| Task | Command (in `multi_brand_jeweller_backend`) |
| --- | --- |
| Stop | `Ctrl+C`, or `docker compose down` |
| Start again (keeps data) | `docker compose up` |
| Rebuild after pulling new code | `docker compose up --build` |
| Wipe the local database and start fresh | `docker compose down -v` then `docker compose up --build` |
| See API logs | `docker compose logs -f api` |

Migrations run automatically on every start (the `migrate` service), the same way the server deploy does.

## Local development (hot reload, without Docker for the API)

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

## Backup, restore and wipeout

Super admins do this in the admin under Backup & restore. The code is in `src/backup`.

- **Tables are never listed by hand.** They are read from PostgreSQL, so a table added by a migration is backed up,
  restored and wiped without any change here. `_prisma_migrations` is the only one left out.
- A backup is one consistent snapshot of the data, with uploaded photos if chosen, and can be protected with a password
  (AES-256-GCM). Files are kept in `BACKUP_DIR` (default `./backups`, a private volume in Docker).
- A restore or wipeout first saves a safety backup, then replaces every row in one transaction: it either completes or
  changes nothing. Other requests get a 503 meanwhile.
- A wipeout needs the account password, the typed phrase and, when a mailbox is set up, an emailed code. It then waits
  30 seconds so it can be cancelled. It keeps the sign-in of whoever started it, and all stored backups.
- Backups from older versions can be restored: new tables end up empty and new columns get their default. So give new
  required columns a default, and create default rows from code when they are missing instead of in a migration.
- Mailbox passwords are encrypted with `MAIL_SECRET`. On a server with another secret, enter them again after a restore.

## Branches and deploys

| Branch | Deploys to | Gate |
| --- | --- | --- |
| feature branch → PR | nothing | CI must pass |
| `develop` | staging | automatic |
| `main` | production | a developer approves in GitHub Actions |

Each deploy backs up the database, runs `prisma migrate deploy`, restarts the API and checks `/health`.
A failed migration stops the deploy with the old version still running; a failed health check rolls back to
the previous image. Full server setup: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).
