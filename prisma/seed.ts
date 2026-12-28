/**
 * Idempotent seed: first super admin, the four agreed brands and starter categories.
 * Run after migrations: `pnpm build && pnpm db:seed` (or in the container: `node dist/prisma/seed.js`).
 */
import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import bcrypt from 'bcryptjs';
import { PrismaClient } from '../src/generated/prisma/client';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

const brands = [
  { slug: 'fezy-fashion', name: 'Fezy Fashion', businessModel: 'B2B_WHOLESALE', defaultMoq: 10, primary: '#7a1f3d' },
  { slug: 'bhagvat-imitation', name: 'Bhagvat Imitation', businessModel: 'B2B_SEMI_WHOLESALE', defaultMoq: 5, primary: '#8a5a00' },
  { slug: 'yamiluxe', name: 'Yamiluxe', businessModel: 'D2C', defaultMoq: 1, primary: '#1f3d7a' },
  { slug: 'brand-4', name: 'Brand 4', businessModel: 'D2C', defaultMoq: 1, primary: '#2f6b4f' },
] as const;

const categories = [
  { name: 'Rings', slug: 'rings', skuPrefix: 'RG', attributes: ['Size', 'Color', 'Finish'] },
  { name: 'Chains', slug: 'chains', skuPrefix: 'CH', attributes: ['Length', 'Color', 'Finish'] },
  { name: 'Bracelets', slug: 'bracelets', skuPrefix: 'BR', attributes: ['Size', 'Color'] },
  { name: 'Earrings', slug: 'earrings', skuPrefix: 'ER', attributes: ['Color', 'Finish'] },
];

async function main() {
  const email = (process.env.SEED_ADMIN_EMAIL ?? '').toLowerCase();
  const password = process.env.SEED_ADMIN_PASSWORD;
  if (email && password) {
    await prisma.user.upsert({
      where: { email },
      update: {},
      create: { email, name: 'Super Admin', isSuperAdmin: true, passwordHash: await bcrypt.hash(password, 10) },
    });
    console.log(`Super admin: ${email}`);
  } else {
    console.log('SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD not set; skipping super admin');
  }

  for (const b of brands) {
    const company = await prisma.company.upsert({
      where: { slug: b.slug },
      update: {},
      create: { slug: b.slug, name: b.name },
    });
    await prisma.storefront.upsert({
      where: { slug: b.slug },
      update: {},
      create: {
        slug: b.slug,
        name: b.name,
        companyId: company.id,
        businessModel: b.businessModel,
        defaultMoq: b.defaultMoq,
        theme: { colors: { primary: b.primary } },
        // Local development hostnames; real domains are added from the admin.
        domains: { create: [{ hostname: `${b.slug}.localhost`, isPrimary: true }] },
      },
    });
  }

  for (const c of categories) {
    // Someone may have replaced a starter category with their own that uses the same SKU prefix.
    if (await prisma.category.count({ where: { OR: [{ slug: c.slug }, { skuPrefix: c.skuPrefix }] } })) continue;
    await prisma.category.create({
      data: {
        name: c.name,
        slug: c.slug,
        skuPrefix: c.skuPrefix,
        attributes: { create: c.attributes.map((name, i) => ({ name, sortOrder: i })) },
      },
    });
  }
  console.log(`Brands and starter categories are in place`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
