-- CreateEnum
CREATE TYPE "AffiliateStatus" AS ENUM ('PENDING', 'ACTIVE', 'SUSPENDED', 'REJECTED');

-- CreateEnum
CREATE TYPE "CommissionType" AS ENUM ('PERCENT', 'FIXED');

-- CreateEnum
CREATE TYPE "ReferralVia" AS ENUM ('LINK', 'COUPON');

-- CreateEnum
CREATE TYPE "ReferralStatus" AS ENUM ('PENDING', 'APPROVED', 'REVERSED');

-- CreateEnum
CREATE TYPE "AffiliateEntryKind" AS ENUM ('COMMISSION', 'REVERSAL', 'ADJUSTMENT', 'WITHDRAWAL', 'WITHDRAWAL_RETURNED');

-- CreateEnum
CREATE TYPE "PayoutMethod" AS ENUM ('UPI', 'BANK');

-- CreateEnum
CREATE TYPE "WithdrawalStatus" AS ENUM ('REQUESTED', 'PAID', 'REJECTED');

-- AlterTable
ALTER TABLE "Discount" ADD COLUMN     "affiliateId" UUID;

-- CreateTable
CREATE TABLE "AffiliateProgram" (
    "storefrontId" UUID NOT NULL,
    "isEnabled" BOOLEAN NOT NULL DEFAULT false,
    "settings" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AffiliateProgram_pkey" PRIMARY KEY ("storefrontId")
);

-- CreateTable
CREATE TABLE "Affiliate" (
    "id" UUID NOT NULL,
    "storefrontId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "phone" TEXT,
    "channel" TEXT,
    "code" TEXT NOT NULL,
    "status" "AffiliateStatus" NOT NULL DEFAULT 'PENDING',
    "selfRegistered" BOOLEAN NOT NULL DEFAULT false,
    "commissionType" "CommissionType",
    "commissionValue" DECIMAL(12,2),
    "minWithdrawal" DECIMAL(12,2),
    "payout" JSONB NOT NULL DEFAULT '{}',
    "internalNote" TEXT,
    "passwordHash" TEXT NOT NULL,
    "tokenVersion" INTEGER NOT NULL DEFAULT 0,
    "failedLogins" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMP(3),
    "resetCodeHash" TEXT,
    "resetExpiresAt" TIMESTAMP(3),
    "resetAttempts" INTEGER NOT NULL DEFAULT 0,
    "lastLoginAt" TIMESTAMP(3),
    "approvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Affiliate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AffiliateRate" (
    "id" UUID NOT NULL,
    "storefrontId" UUID NOT NULL,
    "affiliateId" UUID,
    "productId" UUID,
    "categoryId" UUID,
    "type" "CommissionType" NOT NULL,
    "value" DECIMAL(12,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AffiliateRate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AffiliateAssignment" (
    "id" UUID NOT NULL,
    "affiliateId" UUID NOT NULL,
    "productId" UUID,
    "categoryId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AffiliateAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AffiliateClickDay" (
    "affiliateId" UUID NOT NULL,
    "date" DATE NOT NULL,
    "clicks" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "AffiliateClickDay_pkey" PRIMARY KEY ("affiliateId","date")
);

-- CreateTable
CREATE TABLE "AffiliateReferral" (
    "id" UUID NOT NULL,
    "affiliateId" UUID NOT NULL,
    "saleId" UUID NOT NULL,
    "via" "ReferralVia" NOT NULL,
    "eligibleValue" DECIMAL(12,2) NOT NULL,
    "commission" DECIMAL(12,2) NOT NULL,
    "couponDiscount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "net" DECIMAL(12,2) NOT NULL,
    "lines" JSONB NOT NULL DEFAULT '[]',
    "status" "ReferralStatus" NOT NULL DEFAULT 'PENDING',
    "returnDays" INTEGER NOT NULL DEFAULT 0,
    "requirePaid" BOOLEAN NOT NULL DEFAULT true,
    "availableAt" TIMESTAMP(3),
    "approvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AffiliateReferral_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AffiliateEntry" (
    "id" UUID NOT NULL,
    "affiliateId" UUID NOT NULL,
    "kind" "AffiliateEntryKind" NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "note" TEXT NOT NULL DEFAULT '',
    "referralId" UUID,
    "withdrawalId" UUID,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AffiliateEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AffiliateWithdrawal" (
    "id" UUID NOT NULL,
    "affiliateId" UUID NOT NULL,
    "number" INTEGER NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "method" "PayoutMethod" NOT NULL,
    "payout" JSONB NOT NULL,
    "status" "WithdrawalStatus" NOT NULL DEFAULT 'REQUESTED',
    "reference" TEXT,
    "proofUrl" TEXT,
    "note" TEXT,
    "processedBy" TEXT,
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AffiliateWithdrawal_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Affiliate_storefrontId_status_idx" ON "Affiliate"("storefrontId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "Affiliate_storefrontId_email_key" ON "Affiliate"("storefrontId", "email");

-- CreateIndex
CREATE UNIQUE INDEX "Affiliate_storefrontId_code_key" ON "Affiliate"("storefrontId", "code");

-- CreateIndex
CREATE INDEX "AffiliateRate_storefrontId_affiliateId_idx" ON "AffiliateRate"("storefrontId", "affiliateId");

-- CreateIndex
CREATE INDEX "AffiliateRate_affiliateId_idx" ON "AffiliateRate"("affiliateId");

-- CreateIndex
CREATE UNIQUE INDEX "AffiliateAssignment_affiliateId_productId_key" ON "AffiliateAssignment"("affiliateId", "productId");

-- CreateIndex
CREATE UNIQUE INDEX "AffiliateAssignment_affiliateId_categoryId_key" ON "AffiliateAssignment"("affiliateId", "categoryId");

-- CreateIndex
CREATE UNIQUE INDEX "AffiliateReferral_saleId_key" ON "AffiliateReferral"("saleId");

-- CreateIndex
CREATE INDEX "AffiliateReferral_affiliateId_createdAt_idx" ON "AffiliateReferral"("affiliateId", "createdAt");

-- CreateIndex
CREATE INDEX "AffiliateReferral_status_availableAt_idx" ON "AffiliateReferral"("status", "availableAt");

-- CreateIndex
CREATE INDEX "AffiliateEntry_affiliateId_createdAt_idx" ON "AffiliateEntry"("affiliateId", "createdAt");

-- CreateIndex
CREATE INDEX "AffiliateWithdrawal_affiliateId_createdAt_idx" ON "AffiliateWithdrawal"("affiliateId", "createdAt");

-- CreateIndex
CREATE INDEX "AffiliateWithdrawal_status_createdAt_idx" ON "AffiliateWithdrawal"("status", "createdAt");

-- CreateIndex
CREATE INDEX "Discount_affiliateId_idx" ON "Discount"("affiliateId");

-- AddForeignKey
ALTER TABLE "Discount" ADD CONSTRAINT "Discount_affiliateId_fkey" FOREIGN KEY ("affiliateId") REFERENCES "Affiliate"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AffiliateProgram" ADD CONSTRAINT "AffiliateProgram_storefrontId_fkey" FOREIGN KEY ("storefrontId") REFERENCES "Storefront"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Affiliate" ADD CONSTRAINT "Affiliate_storefrontId_fkey" FOREIGN KEY ("storefrontId") REFERENCES "Storefront"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AffiliateRate" ADD CONSTRAINT "AffiliateRate_storefrontId_fkey" FOREIGN KEY ("storefrontId") REFERENCES "Storefront"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AffiliateRate" ADD CONSTRAINT "AffiliateRate_affiliateId_fkey" FOREIGN KEY ("affiliateId") REFERENCES "Affiliate"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AffiliateRate" ADD CONSTRAINT "AffiliateRate_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AffiliateRate" ADD CONSTRAINT "AffiliateRate_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AffiliateAssignment" ADD CONSTRAINT "AffiliateAssignment_affiliateId_fkey" FOREIGN KEY ("affiliateId") REFERENCES "Affiliate"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AffiliateAssignment" ADD CONSTRAINT "AffiliateAssignment_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AffiliateAssignment" ADD CONSTRAINT "AffiliateAssignment_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AffiliateClickDay" ADD CONSTRAINT "AffiliateClickDay_affiliateId_fkey" FOREIGN KEY ("affiliateId") REFERENCES "Affiliate"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AffiliateReferral" ADD CONSTRAINT "AffiliateReferral_affiliateId_fkey" FOREIGN KEY ("affiliateId") REFERENCES "Affiliate"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AffiliateReferral" ADD CONSTRAINT "AffiliateReferral_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "Sale"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AffiliateEntry" ADD CONSTRAINT "AffiliateEntry_affiliateId_fkey" FOREIGN KEY ("affiliateId") REFERENCES "Affiliate"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AffiliateEntry" ADD CONSTRAINT "AffiliateEntry_referralId_fkey" FOREIGN KEY ("referralId") REFERENCES "AffiliateReferral"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AffiliateEntry" ADD CONSTRAINT "AffiliateEntry_withdrawalId_fkey" FOREIGN KEY ("withdrawalId") REFERENCES "AffiliateWithdrawal"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AffiliateWithdrawal" ADD CONSTRAINT "AffiliateWithdrawal_affiliateId_fkey" FOREIGN KEY ("affiliateId") REFERENCES "Affiliate"("id") ON DELETE CASCADE ON UPDATE CASCADE;

