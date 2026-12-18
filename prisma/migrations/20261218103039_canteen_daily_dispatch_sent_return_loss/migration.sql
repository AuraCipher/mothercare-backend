-- CreateEnum
CREATE TYPE "CanteenDailyDispatchStatus" AS ENUM ('DRAFT', 'SETTLED');

-- AlterEnum
ALTER TYPE "CanteenSalePaymentType" ADD VALUE 'LOSS';

-- DropIndex
DROP INDEX "branch_outgoing_payments_idempotencyKey_key";

-- DropIndex
DROP INDEX "payroll_bulk_runs_idempotencyKey_key";

-- CreateTable
CREATE TABLE "canteen_daily_dispatches" (
    "id" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "businessDate" TEXT NOT NULL,
    "status" "CanteenDailyDispatchStatus" NOT NULL DEFAULT 'DRAFT',
    "cashAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "creditAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "lossAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "totalSalesAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "idempotencyKey" TEXT,
    "createdById" TEXT,
    "settledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "canteen_daily_dispatches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "canteen_daily_dispatch_items" (
    "id" TEXT NOT NULL,
    "dispatchId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "sentQty" INTEGER NOT NULL,
    "returnedQty" INTEGER NOT NULL,
    "soldQty" INTEGER NOT NULL,
    "unitPriceSnapshot" DECIMAL(12,2) NOT NULL,

    CONSTRAINT "canteen_daily_dispatch_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "canteen_daily_dispatches_idempotencyKey_key" ON "canteen_daily_dispatches"("idempotencyKey");

-- CreateIndex
CREATE INDEX "canteen_daily_dispatches_branchId_businessDate_idx" ON "canteen_daily_dispatches"("branchId", "businessDate");

-- CreateIndex
CREATE INDEX "canteen_daily_dispatches_branchId_status_idx" ON "canteen_daily_dispatches"("branchId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "canteen_daily_dispatches_branchId_businessDate_status_key" ON "canteen_daily_dispatches"("branchId", "businessDate", "status");

-- CreateIndex
CREATE INDEX "canteen_daily_dispatch_items_productId_idx" ON "canteen_daily_dispatch_items"("productId");

-- CreateIndex
CREATE UNIQUE INDEX "canteen_daily_dispatch_items_dispatchId_productId_key" ON "canteen_daily_dispatch_items"("dispatchId", "productId");

-- AddForeignKey
ALTER TABLE "canteen_daily_dispatches" ADD CONSTRAINT "canteen_daily_dispatches_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "canteen_daily_dispatches" ADD CONSTRAINT "canteen_daily_dispatches_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "canteen_daily_dispatch_items" ADD CONSTRAINT "canteen_daily_dispatch_items_dispatchId_fkey" FOREIGN KEY ("dispatchId") REFERENCES "canteen_daily_dispatches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "canteen_daily_dispatch_items" ADD CONSTRAINT "canteen_daily_dispatch_items_productId_fkey" FOREIGN KEY ("productId") REFERENCES "canteen_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
