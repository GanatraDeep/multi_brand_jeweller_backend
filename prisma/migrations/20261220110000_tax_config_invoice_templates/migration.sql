-- AlterTable
ALTER TABLE "Company" ADD COLUMN     "taxConfig" JSONB NOT NULL DEFAULT '{}';

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN     "taxes" JSONB NOT NULL DEFAULT '[]',
ADD COLUMN     "title" TEXT NOT NULL DEFAULT 'Tax invoice';

-- AlterTable
ALTER TABLE "Storefront" ADD COLUMN     "invoiceTemplateId" UUID;

-- CreateTable
CREATE TABLE "InvoiceTemplate" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "layout" TEXT NOT NULL,
    "settings" JSONB NOT NULL DEFAULT '{}',
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InvoiceTemplate_pkey" PRIMARY KEY ("id")
);

-- AddForeignKey
ALTER TABLE "Storefront" ADD CONSTRAINT "Storefront_invoiceTemplateId_fkey" FOREIGN KEY ("invoiceTemplateId") REFERENCES "InvoiceTemplate"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Backfill tax lines on invoices raised before taxes were stored per line.
UPDATE "Invoice" SET
  "taxes" = CASE
    WHEN "igst" > 0 THEN jsonb_build_array(jsonb_build_object('name', 'IGST', 'rate', "taxRate", 'amount', "igst"))
    WHEN "cgst" > 0 OR "sgst" > 0 THEN jsonb_build_array(
      jsonb_build_object('name', 'CGST', 'rate', "taxRate" / 2, 'amount', "cgst"),
      jsonb_build_object('name', 'SGST', 'rate', "taxRate" / 2, 'amount', "sgst"))
    ELSE '[]'::jsonb
  END,
  "title" = CASE WHEN "taxRate" = 0 THEN 'Bill of supply' ELSE 'Tax invoice' END;
