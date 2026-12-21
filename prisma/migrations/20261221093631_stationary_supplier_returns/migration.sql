-- CreateTable
CREATE TABLE "stationary_return_reasons" (
    "id" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "stationary_return_reasons_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stationary_supplier_returns" (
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

    CONSTRAINT "stationary_supplier_returns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stationary_supplier_return_items" (
    "id" TEXT NOT NULL,
    "returnId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "returnedBundles" INTEGER NOT NULL,
    "returnedUnits" INTEGER NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitCost" DECIMAL(12,2) NOT NULL,
    "lineTotal" DECIMAL(12,2) NOT NULL,

    CONSTRAINT "stationary_supplier_return_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "stationary_return_reasons_branchId_isActive_idx" ON "stationary_return_reasons"("branchId", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "stationary_return_reasons_branchId_name_key" ON "stationary_return_reasons"("branchId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "stationary_return_reasons_id_branchId_key" ON "stationary_return_reasons"("id", "branchId");

-- CreateIndex
CREATE UNIQUE INDEX "stationary_supplier_returns_idempotencyKey_key" ON "stationary_supplier_returns"("idempotencyKey");

-- CreateIndex
CREATE INDEX "stationary_supplier_returns_branchId_returnDate_idx" ON "stationary_supplier_returns"("branchId", "returnDate");

-- CreateIndex
CREATE INDEX "stationary_supplier_returns_supplierId_idx" ON "stationary_supplier_returns"("supplierId");

-- CreateIndex
CREATE UNIQUE INDEX "stationary_supplier_returns_id_branchId_key" ON "stationary_supplier_returns"("id", "branchId");

-- CreateIndex
CREATE INDEX "stationary_supplier_return_items_returnId_idx" ON "stationary_supplier_return_items"("returnId");

-- CreateIndex
CREATE INDEX "stationary_supplier_return_items_productId_idx" ON "stationary_supplier_return_items"("productId");

-- AddForeignKey
ALTER TABLE "stationary_return_reasons" ADD CONSTRAINT "stationary_return_reasons_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stationary_return_reasons" ADD CONSTRAINT "stationary_return_reasons_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stationary_supplier_returns" ADD CONSTRAINT "stationary_supplier_returns_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stationary_supplier_returns" ADD CONSTRAINT "stationary_supplier_returns_supplierId_branchId_fkey" FOREIGN KEY ("supplierId", "branchId") REFERENCES "stationary_suppliers"("id", "branchId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stationary_supplier_returns" ADD CONSTRAINT "stationary_supplier_returns_reasonId_branchId_fkey" FOREIGN KEY ("reasonId", "branchId") REFERENCES "stationary_return_reasons"("id", "branchId") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stationary_supplier_returns" ADD CONSTRAINT "stationary_supplier_returns_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stationary_supplier_return_items" ADD CONSTRAINT "stationary_supplier_return_items_returnId_fkey" FOREIGN KEY ("returnId") REFERENCES "stationary_supplier_returns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stationary_supplier_return_items" ADD CONSTRAINT "stationary_supplier_return_items_productId_fkey" FOREIGN KEY ("productId") REFERENCES "stationary_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
