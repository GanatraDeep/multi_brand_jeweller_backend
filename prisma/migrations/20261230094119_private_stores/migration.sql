-- CreateEnum
CREATE TYPE "StoreAccessStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'REVOKED');

-- CreateEnum
CREATE TYPE "OrderRequestStatus" AS ENUM ('PENDING', 'ACCEPTED', 'REJECTED');

-- AlterTable
ALTER TABLE "Storefront" ADD COLUMN     "isPrivate" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "StoreAccess" (
    "id" UUID NOT NULL,
    "storefrontId" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "status" "StoreAccessStatus" NOT NULL DEFAULT 'PENDING',
    "businessName" TEXT,
    "city" TEXT,
    "message" TEXT,
    "expiresAt" TIMESTAMP(3),
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),
    "decidedBy" TEXT,
    "note" TEXT,
    "loginId" TEXT,
    "passwordHash" TEXT,
    "tokenVersion" INTEGER NOT NULL DEFAULT 0,
    "failedLogins" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMP(3),
    "lastSeenAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StoreAccess_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StoreAccessLink" (
    "id" UUID NOT NULL,
    "storefrontId" UUID NOT NULL,
    "token" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdBy" TEXT NOT NULL,
    "lastUsedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StoreAccessLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderRequest" (
    "id" UUID NOT NULL,
    "storefrontId" UUID NOT NULL,
    "number" TEXT NOT NULL,
    "status" "OrderRequestStatus" NOT NULL DEFAULT 'PENDING',
    "token" TEXT NOT NULL,
    "customerId" UUID,
    "linkId" UUID,
    "contact" JSONB NOT NULL,
    "address" JSONB NOT NULL,
    "items" JSONB NOT NULL,
    "offers" JSONB NOT NULL DEFAULT '[]',
    "subtotal" DECIMAL(12,2) NOT NULL,
    "discountTotal" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "shippingTotal" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "total" DECIMAL(12,2) NOT NULL,
    "note" TEXT,
    "reply" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decidedBy" TEXT,
    "saleId" UUID,
    "cartId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrderRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "StoreAccess_customerId_key" ON "StoreAccess"("customerId");

-- CreateIndex
CREATE INDEX "StoreAccess_storefrontId_status_idx" ON "StoreAccess"("storefrontId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "StoreAccess_storefrontId_loginId_key" ON "StoreAccess"("storefrontId", "loginId");

-- CreateIndex
CREATE UNIQUE INDEX "StoreAccessLink_token_key" ON "StoreAccessLink"("token");

-- CreateIndex
CREATE INDEX "StoreAccessLink_storefrontId_createdAt_idx" ON "StoreAccessLink"("storefrontId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "OrderRequest_token_key" ON "OrderRequest"("token");

-- CreateIndex
CREATE UNIQUE INDEX "OrderRequest_saleId_key" ON "OrderRequest"("saleId");

-- CreateIndex
CREATE INDEX "OrderRequest_storefrontId_status_createdAt_idx" ON "OrderRequest"("storefrontId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "OrderRequest_customerId_idx" ON "OrderRequest"("customerId");

-- CreateIndex
CREATE UNIQUE INDEX "OrderRequest_storefrontId_number_key" ON "OrderRequest"("storefrontId", "number");

-- AddForeignKey
ALTER TABLE "StoreAccess" ADD CONSTRAINT "StoreAccess_storefrontId_fkey" FOREIGN KEY ("storefrontId") REFERENCES "Storefront"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StoreAccess" ADD CONSTRAINT "StoreAccess_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StoreAccessLink" ADD CONSTRAINT "StoreAccessLink_storefrontId_fkey" FOREIGN KEY ("storefrontId") REFERENCES "Storefront"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderRequest" ADD CONSTRAINT "OrderRequest_storefrontId_fkey" FOREIGN KEY ("storefrontId") REFERENCES "Storefront"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderRequest" ADD CONSTRAINT "OrderRequest_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderRequest" ADD CONSTRAINT "OrderRequest_linkId_fkey" FOREIGN KEY ("linkId") REFERENCES "StoreAccessLink"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderRequest" ADD CONSTRAINT "OrderRequest_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "Sale"("id") ON DELETE SET NULL ON UPDATE CASCADE;
