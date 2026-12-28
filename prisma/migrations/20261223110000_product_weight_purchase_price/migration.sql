-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "weightGrams" DECIMAL(10,3);

-- AlterTable
ALTER TABLE "PurchaseItem" ADD COLUMN     "salePrice" DECIMAL(12,2),
ADD COLUMN     "weightGrams" DECIMAL(10,3);
