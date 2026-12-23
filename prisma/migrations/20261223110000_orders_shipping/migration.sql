-- Order sources and the delivered stage
ALTER TYPE "SaleSource" ADD VALUE 'VIDEO_CALL';
ALTER TYPE "SaleSource" ADD VALUE 'OFFLINE';
ALTER TYPE "SaleStatus" ADD VALUE 'DELIVERED' BEFORE 'COMPLETED';

-- Order discount, partial COD and shipment details
ALTER TABLE "Sale"
  ADD COLUMN "orderDiscountType" "DiscountType",
  ADD COLUMN "orderDiscountValue" DECIMAL(12,2),
  ADD COLUMN "orderDiscountAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN "orderDiscountReason" TEXT,
  ADD COLUMN "isCod" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "advanceAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN "advanceMethod" TEXT,
  ADD COLUMN "courier" TEXT,
  ADD COLUMN "trackingNumber" TEXT,
  ADD COLUMN "packageCount" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "packageWeight" DECIMAL(8,3),
  ADD COLUMN "stickerPrintedAt" TIMESTAMP(3);

-- Website orders placed with cash on delivery so far
UPDATE "Sale" SET "isCod" = true WHERE "source" = 'WEBSITE' AND "paymentMethod" = 'CASH' AND "accessToken" IS NOT NULL;

-- CreateTable
CREATE TABLE "ShippingTemplate" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "config" JSONB NOT NULL,
    "storefrontIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShippingTemplate_pkey" PRIMARY KEY ("id")
);
