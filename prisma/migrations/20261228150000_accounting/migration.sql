-- CreateEnum
CREATE TYPE "AccountType" AS ENUM ('ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE');

-- CreateEnum
CREATE TYPE "PartyType" AS ENUM ('CUSTOMER', 'SUPPLIER', 'EMPLOYEE', 'AFFILIATE');

-- CreateEnum
CREATE TYPE "VoucherType" AS ENUM ('MONEY_OUT', 'MONEY_IN', 'TRANSFER', 'JOURNAL', 'OPENING');

-- CreateEnum
CREATE TYPE "NoteKind" AS ENUM ('CREDIT', 'DEBIT');

-- AlterEnum
ALTER TYPE "PaymentMethod" ADD VALUE 'NOTE';

-- AlterTable
ALTER TABLE "Purchase" ADD COLUMN     "billNumber" TEXT,
ADD COLUMN     "gstAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "gstCompanyId" UUID,
ADD COLUMN     "gstInterState" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "gstMode" TEXT NOT NULL DEFAULT 'NONE',
ADD COLUMN     "gstRate" DECIMAL(5,2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "StockMovement" ADD COLUMN     "noteId" UUID;

-- CreateTable
CREATE TABLE "Book" (
    "id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "companyId" UUID,
    "methods" JSONB NOT NULL DEFAULT '{}',
    "lockedThrough" DATE,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Book_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Account" (
    "id" UUID NOT NULL,
    "key" TEXT,
    "name" TEXT NOT NULL,
    "type" "AccountType" NOT NULL,
    "group" TEXT NOT NULL,
    "bookId" UUID,
    "details" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Account_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "JournalEntry" (
    "id" UUID NOT NULL,
    "bookId" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "part" INTEGER NOT NULL DEFAULT 0,
    "source" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "narration" TEXT NOT NULL,
    "reference" TEXT,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "JournalEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "JournalLine" (
    "id" UUID NOT NULL,
    "entryId" UUID NOT NULL,
    "accountId" UUID NOT NULL,
    "debit" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "credit" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "partyType" "PartyType",
    "partyId" UUID,
    "memo" TEXT,
    "bankLineId" UUID,

    CONSTRAINT "JournalLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Voucher" (
    "id" UUID NOT NULL,
    "bookId" UUID NOT NULL,
    "type" "VoucherType" NOT NULL,
    "number" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "accountId" UUID,
    "partyType" "PartyType",
    "partyId" UUID,
    "reference" TEXT,
    "notes" TEXT,
    "data" JSONB NOT NULL,
    "settlesId" UUID,
    "saleId" UUID,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "voidedAt" TIMESTAMP(3),
    "voidedBy" TEXT,

    CONSTRAINT "Voucher_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AccountingNote" (
    "id" UUID NOT NULL,
    "bookId" UUID NOT NULL,
    "kind" "NoteKind" NOT NULL,
    "number" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "saleId" UUID,
    "purchaseId" UUID,
    "reason" TEXT NOT NULL,
    "isCancellation" BOOLEAN NOT NULL DEFAULT false,
    "items" JSONB NOT NULL DEFAULT '[]',
    "otherAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "taxRate" DECIMAL(5,2) NOT NULL DEFAULT 0,
    "interState" BOOLEAN NOT NULL DEFAULT false,
    "taxableValue" DECIMAL(12,2) NOT NULL,
    "cgst" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "sgst" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "igst" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "otherTax" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "total" DECIMAL(12,2) NOT NULL,
    "applied" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AccountingNote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BankLine" (
    "id" UUID NOT NULL,
    "accountId" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "date" DATE NOT NULL,
    "description" TEXT NOT NULL,
    "reference" TEXT,
    "amount" DECIMAL(14,2) NOT NULL,
    "balance" DECIMAL(14,2),
    "fingerprint" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BankLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "YearClose" (
    "id" UUID NOT NULL,
    "bookId" UUID NOT NULL,
    "year" INTEGER NOT NULL,
    "figures" JSONB NOT NULL,
    "closedBy" TEXT NOT NULL,
    "closedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "YearClose_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StockCost" (
    "variantId" UUID NOT NULL,
    "quantity" INTEGER NOT NULL DEFAULT 0,
    "value" DECIMAL(14,2) NOT NULL DEFAULT 0,

    CONSTRAINT "StockCost_pkey" PRIMARY KEY ("variantId")
);

-- CreateTable
CREATE TABLE "StockValuation" (
    "movementId" UUID NOT NULL,
    "value" DECIMAL(14,2) NOT NULL,

    CONSTRAINT "StockValuation_pkey" PRIMARY KEY ("movementId")
);

-- CreateIndex
CREATE UNIQUE INDEX "Book_key_key" ON "Book"("key");

-- CreateIndex
CREATE UNIQUE INDEX "Book_companyId_key" ON "Book"("companyId");

-- CreateIndex
CREATE UNIQUE INDEX "Account_key_key" ON "Account"("key");

-- CreateIndex
CREATE INDEX "Account_bookId_idx" ON "Account"("bookId");

-- CreateIndex
CREATE INDEX "JournalEntry_bookId_date_idx" ON "JournalEntry"("bookId", "date");

-- CreateIndex
CREATE INDEX "JournalEntry_source_idx" ON "JournalEntry"("source");

-- CreateIndex
CREATE UNIQUE INDEX "JournalEntry_key_bookId_part_key" ON "JournalEntry"("key", "bookId", "part");

-- CreateIndex
CREATE INDEX "JournalLine_entryId_idx" ON "JournalLine"("entryId");

-- CreateIndex
CREATE INDEX "JournalLine_accountId_idx" ON "JournalLine"("accountId");

-- CreateIndex
CREATE INDEX "JournalLine_partyId_idx" ON "JournalLine"("partyId");

-- CreateIndex
CREATE INDEX "JournalLine_bankLineId_idx" ON "JournalLine"("bankLineId");

-- CreateIndex
CREATE INDEX "Voucher_bookId_date_idx" ON "Voucher"("bookId", "date");

-- CreateIndex
CREATE INDEX "Voucher_settlesId_idx" ON "Voucher"("settlesId");

-- CreateIndex
CREATE INDEX "Voucher_saleId_idx" ON "Voucher"("saleId");

-- CreateIndex
CREATE UNIQUE INDEX "Voucher_bookId_number_key" ON "Voucher"("bookId", "number");

-- CreateIndex
CREATE INDEX "AccountingNote_saleId_idx" ON "AccountingNote"("saleId");

-- CreateIndex
CREATE INDEX "AccountingNote_purchaseId_idx" ON "AccountingNote"("purchaseId");

-- CreateIndex
CREATE INDEX "AccountingNote_date_idx" ON "AccountingNote"("date");

-- CreateIndex
CREATE UNIQUE INDEX "AccountingNote_bookId_number_key" ON "AccountingNote"("bookId", "number");

-- CreateIndex
CREATE INDEX "BankLine_accountId_date_idx" ON "BankLine"("accountId", "date");

-- CreateIndex
CREATE INDEX "BankLine_batchId_idx" ON "BankLine"("batchId");

-- CreateIndex
CREATE UNIQUE INDEX "BankLine_accountId_fingerprint_key" ON "BankLine"("accountId", "fingerprint");

-- CreateIndex
CREATE UNIQUE INDEX "YearClose_bookId_year_key" ON "YearClose"("bookId", "year");

-- CreateIndex
CREATE INDEX "StockMovement_saleId_idx" ON "StockMovement"("saleId");

-- CreateIndex
CREATE INDEX "StockMovement_purchaseId_idx" ON "StockMovement"("purchaseId");

-- CreateIndex
CREATE INDEX "StockMovement_noteId_idx" ON "StockMovement"("noteId");

-- AddForeignKey
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_gstCompanyId_fkey" FOREIGN KEY ("gstCompanyId") REFERENCES "Company"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Book" ADD CONSTRAINT "Book_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Account" ADD CONSTRAINT "Account_bookId_fkey" FOREIGN KEY ("bookId") REFERENCES "Book"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JournalEntry" ADD CONSTRAINT "JournalEntry_bookId_fkey" FOREIGN KEY ("bookId") REFERENCES "Book"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JournalLine" ADD CONSTRAINT "JournalLine_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "JournalEntry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JournalLine" ADD CONSTRAINT "JournalLine_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JournalLine" ADD CONSTRAINT "JournalLine_bankLineId_fkey" FOREIGN KEY ("bankLineId") REFERENCES "BankLine"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Voucher" ADD CONSTRAINT "Voucher_bookId_fkey" FOREIGN KEY ("bookId") REFERENCES "Book"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Voucher" ADD CONSTRAINT "Voucher_settlesId_fkey" FOREIGN KEY ("settlesId") REFERENCES "Voucher"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Voucher" ADD CONSTRAINT "Voucher_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "Sale"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccountingNote" ADD CONSTRAINT "AccountingNote_bookId_fkey" FOREIGN KEY ("bookId") REFERENCES "Book"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccountingNote" ADD CONSTRAINT "AccountingNote_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "Sale"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccountingNote" ADD CONSTRAINT "AccountingNote_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BankLine" ADD CONSTRAINT "BankLine_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "YearClose" ADD CONSTRAINT "YearClose_bookId_fkey" FOREIGN KEY ("bookId") REFERENCES "Book"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockCost" ADD CONSTRAINT "StockCost_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "ProductVariant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockValuation" ADD CONSTRAINT "StockValuation_movementId_fkey" FOREIGN KEY ("movementId") REFERENCES "StockMovement"("id") ON DELETE CASCADE ON UPDATE CASCADE;

