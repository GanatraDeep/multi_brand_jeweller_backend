-- DropForeignKey
ALTER TABLE "Sale" DROP CONSTRAINT "Sale_createdById_fkey";

-- DropForeignKey
ALTER TABLE "SaleEvent" DROP CONSTRAINT "SaleEvent_userId_fkey";

-- AlterTable
ALTER TABLE "Sale" ADD COLUMN     "accessToken" TEXT,
ADD COLUMN     "discountCodes" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "paymentProvider" TEXT,
ADD COLUMN     "paymentRef" TEXT,
ADD COLUMN     "shippingAddress" JSONB,
ADD COLUMN     "shippingTotal" DECIMAL(12,2) NOT NULL DEFAULT 0,
ALTER COLUMN "createdById" DROP NOT NULL;

-- AlterTable
ALTER TABLE "SaleEvent" ALTER COLUMN "userId" DROP NOT NULL;

-- CreateTable
CREATE TABLE "DiscountRedemption" (
    "id" UUID NOT NULL,
    "discountId" UUID NOT NULL,
    "saleId" UUID NOT NULL,
    "customerId" UUID,
    "amount" DECIMAL(12,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DiscountRedemption_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CustomerCode" (
    "id" UUID NOT NULL,
    "storefrontId" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CustomerCode_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DiscountRedemption_discountId_customerId_idx" ON "DiscountRedemption"("discountId", "customerId");

-- CreateIndex
CREATE INDEX "CustomerCode_storefrontId_email_createdAt_idx" ON "CustomerCode"("storefrontId", "email", "createdAt");

-- CreateIndex
CREATE INDEX "Customer_storefrontId_email_idx" ON "Customer"("storefrontId", "email");

-- CreateIndex
CREATE UNIQUE INDEX "Sale_accessToken_key" ON "Sale"("accessToken");

-- AddForeignKey
ALTER TABLE "Sale" ADD CONSTRAINT "Sale_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SaleEvent" ADD CONSTRAINT "SaleEvent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DiscountRedemption" ADD CONSTRAINT "DiscountRedemption_discountId_fkey" FOREIGN KEY ("discountId") REFERENCES "Discount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DiscountRedemption" ADD CONSTRAINT "DiscountRedemption_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "Sale"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DiscountRedemption" ADD CONSTRAINT "DiscountRedemption_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerCode" ADD CONSTRAINT "CustomerCode_storefrontId_fkey" FOREIGN KEY ("storefrontId") REFERENCES "Storefront"("id") ON DELETE CASCADE ON UPDATE CASCADE;

