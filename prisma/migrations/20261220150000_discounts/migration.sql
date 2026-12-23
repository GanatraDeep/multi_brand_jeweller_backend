-- CreateEnum
CREATE TYPE "DiscountKind" AS ENUM ('COUPON', 'AUTOMATIC');

-- CreateEnum
CREATE TYPE "DiscountType" AS ENUM ('PERCENT', 'FIXED', 'FREE_SHIPPING');

-- CreateEnum
CREATE TYPE "DiscountScope" AS ENUM ('ALL', 'CATEGORIES', 'PRODUCTS');

-- CreateTable
CREATE TABLE "Discount" (
    "id" UUID NOT NULL,
    "storefrontId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "DiscountKind" NOT NULL,
    "code" TEXT,
    "type" "DiscountType" NOT NULL,
    "value" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "maxDiscount" DECIMAL(12,2),
    "minOrder" DECIMAL(12,2),
    "minQuantity" INTEGER,
    "scope" "DiscountScope" NOT NULL DEFAULT 'ALL',
    "categorySlugs" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "productSkus" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "startsAt" TIMESTAMP(3),
    "endsAt" TIMESTAMP(3),
    "usageLimit" INTEGER,
    "perCustomerLimit" INTEGER,
    "usedCount" INTEGER NOT NULL DEFAULT 0,
    "firstOrderOnly" BOOLEAN NOT NULL DEFAULT false,
    "combinesWithAutomatic" BOOLEAN NOT NULL DEFAULT false,
    "showOnSite" BOOLEAN NOT NULL DEFAULT true,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Discount_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Discount_storefrontId_kind_isActive_idx" ON "Discount"("storefrontId", "kind", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "Discount_storefrontId_code_key" ON "Discount"("storefrontId", "code");

-- AddForeignKey
ALTER TABLE "Discount" ADD CONSTRAINT "Discount_storefrontId_fkey" FOREIGN KEY ("storefrontId") REFERENCES "Storefront"("id") ON DELETE CASCADE ON UPDATE CASCADE;

