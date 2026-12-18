-- CreateTable
CREATE TABLE "canteen_return_reasons" (
    "id" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "canteen_return_reasons_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "canteen_supplier_returns" (
    "id" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "supplierId" TEXT NOT NULL,
    "reasonId" TEXT,
    "reasonSnapshot" TEXT NOT NULL,
    "returnDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "totalReturnAmount" DECIMAL(12,2) NOT NULL,
    "note" TEXT,
    "idempotencyKey" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "canteen_supplier_returns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "canteen_supplier_return_items" (
    "id" TEXT NOT NULL,
    "returnId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "returnedBoxes" INTEGER NOT NULL,
    "returnedUnits" INTEGER NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitCost" DECIMAL(12,2) NOT NULL,
    "lineTotal" DECIMAL(12,2) NOT NULL,

    CONSTRAINT "canteen_supplier_return_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "canteen_return_reasons_branchId_isActive_idx" ON "canteen_return_reasons"("branchId", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "canteen_return_reasons_branchId_name_key" ON "canteen_return_reasons"("branchId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "canteen_return_reasons_id_branchId_key" ON "canteen_return_reasons"("id", "branchId");

-- CreateIndex
CREATE UNIQUE INDEX "canteen_supplier_returns_idempotencyKey_key" ON "canteen_supplier_returns"("idempotencyKey");

-- CreateIndex
CREATE INDEX "canteen_supplier_returns_branchId_returnDate_idx" ON "canteen_supplier_returns"("branchId", "returnDate");

-- CreateIndex
CREATE INDEX "canteen_supplier_returns_supplierId_idx" ON "canteen_supplier_returns"("supplierId");

-- CreateIndex
CREATE UNIQUE INDEX "canteen_supplier_returns_id_branchId_key" ON "canteen_supplier_returns"("id", "branchId");

-- CreateIndex
CREATE INDEX "canteen_supplier_return_items_returnId_idx" ON "canteen_supplier_return_items"("returnId");

-- CreateIndex
CREATE INDEX "canteen_supplier_return_items_productId_idx" ON "canteen_supplier_return_items"("productId");

-- AddForeignKey
ALTER TABLE "canteen_return_reasons" ADD CONSTRAINT "canteen_return_reasons_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "canteen_return_reasons" ADD CONSTRAINT "canteen_return_reasons_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "canteen_supplier_returns" ADD CONSTRAINT "canteen_supplier_returns_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "canteen_supplier_returns" ADD CONSTRAINT "canteen_supplier_returns_supplierId_branchId_fkey" FOREIGN KEY ("supplierId", "branchId") REFERENCES "canteen_suppliers"("id", "branchId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "canteen_supplier_returns" ADD CONSTRAINT "canteen_supplier_returns_reasonId_branchId_fkey" FOREIGN KEY ("reasonId", "branchId") REFERENCES "canteen_return_reasons"("id", "branchId") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "canteen_supplier_returns" ADD CONSTRAINT "canteen_supplier_returns_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "canteen_supplier_return_items" ADD CONSTRAINT "canteen_supplier_return_items_returnId_fkey" FOREIGN KEY ("returnId") REFERENCES "canteen_supplier_returns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "canteen_supplier_return_items" ADD CONSTRAINT "canteen_supplier_return_items_productId_fkey" FOREIGN KEY ("productId") REFERENCES "canteen_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
