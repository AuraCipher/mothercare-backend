import { Router, Request, Response, NextFunction } from 'express';
import { Prisma, StationaryStockMovementType, StationarySupplierPaymentDirection } from '@prisma/client';
import { prisma } from '../../../lib/prisma';

const router = Router();

const asyncHandler = (fn: (req: Request, res: Response, next: NextFunction) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) => {
    fn(req, res, next).catch(next);
  };

function resolveBranchId(req: Request): string {
  const branchId = (req.query.branchId as string | undefined)
    || (req.body?.branchId as string | undefined)
    || ((req as any).user?.branchIds?.length === 1 ? (req as any).user.branchIds[0] : undefined);
  if (!branchId) throw { status: 400, message: 'branchId is required' };
  return branchId;
}

// ─── Supplier returns ─────────────────────────────────────────────────────

const round2 = (n: number) => Math.round(n * 100) / 100;
const money = (n: number) => new Prisma.Decimal(n);
const unitsPerBundleOf = (value?: number | null) => (value != null && value > 0 ? value : 1);

function totalStockUnits(p: { stockBundles: number; stockUnits: number; unitsPerBundle?: number | null }) {
  return p.stockBundles * unitsPerBundleOf(p.unitsPerBundle) + p.stockUnits;
}

function computeSupplierBalancesFromLedger(
  totalPurchased: number,
  payments: Array<{ direction: StationarySupplierPaymentDirection; amount: Prisma.Decimal | number }>,
  totalReturns = 0,
) {
  const netPurchased = totalPurchased - totalReturns;
  const wePaid = payments
    .filter((p) => p.direction === StationarySupplierPaymentDirection.WE_PAID_SUPPLIER)
    .reduce((s, p) => s + Number(p.amount), 0);
  const theyPaid = payments
    .filter((p) => p.direction === StationarySupplierPaymentDirection.SUPPLIER_PAID_US)
    .reduce((s, p) => s + Number(p.amount), 0);
  const netWeOwe = netPurchased - wePaid + theyPaid;
  if (netWeOwe >= 0) return { balanceOwedToSupplier: netWeOwe, balanceSupplierOwesUs: 0 };
  return { balanceOwedToSupplier: 0, balanceSupplierOwesUs: -netWeOwe };
}

async function listReturnReasons(branchId: string) {
  return prisma.stationaryReturnReason.findMany({
    where: { branchId, isActive: true },
    orderBy: { name: 'asc' },
  });
}

async function createOrActivateReturnReason(branchId: string, name: string, createdById?: string) {
  const trimmed = String(name || '').trim();
  if (!trimmed) throw { status: 400, message: 'name is required' };
  const existing = await prisma.stationaryReturnReason.findFirst({ where: { branchId, name: trimmed } });
  if (existing) {
    if (!existing.isActive) {
      return prisma.stationaryReturnReason.update({ where: { id: existing.id }, data: { isActive: true } });
    }
    throw { status: 409, message: `Return reason "${trimmed}" already exists` };
  }
  try {
    return await prisma.stationaryReturnReason.create({
      data: { branchId, name: trimmed, createdById },
    });
  } catch (err: any) {
    if (err?.code === 'P2002') {
      const raced = await prisma.stationaryReturnReason.findFirst({ where: { branchId, name: trimmed } });
      if (raced) return raced;
    }
    throw err;
  }
}

async function resolveReturnReason(
  tx: any,
  branchId: string,
  data: { reasonId?: string; reasonName?: string },
  createdById?: string,
) {
  if (data.reasonId) {
    const reason = await tx.stationaryReturnReason.findFirst({
      where: { id: data.reasonId, branchId, isActive: true },
    });
    if (!reason) throw { status: 400, message: 'Return reason not found' };
    return reason;
  }
  const name = String(data.reasonName || '').trim();
  if (!name) throw { status: 400, message: 'A return reason is required' };
  const existing = await tx.stationaryReturnReason.findFirst({ where: { branchId, name } });
  if (existing) {
    if (!existing.isActive) {
      return tx.stationaryReturnReason.update({ where: { id: existing.id }, data: { isActive: true } });
    }
    return existing;
  }
  try {
    return await tx.stationaryReturnReason.create({ data: { branchId, name, createdById } });
  } catch (err: any) {
    if (err?.code === 'P2002') {
      const raced = await tx.stationaryReturnReason.findFirst({ where: { branchId, name } });
      if (raced) return raced;
    }
    throw err;
  }
}

async function listSupplierReturns(branchId: string, supplierId: string) {
  const supplier = await prisma.stationarySupplier.findFirst({ where: { id: supplierId, branchId } });
  if (!supplier) throw { status: 404, message: 'Supplier not found' };
  return prisma.stationarySupplierReturn.findMany({
    where: { branchId, supplierId },
    include: {
      items: { include: { product: true } },
      reason: true,
      createdBy: { select: { id: true, name: true } },
    },
    orderBy: { returnDate: 'desc' },
  });
}

async function findSettledReturnByIdempotencyKey(branchId: string, key: string) {
  const record = await prisma.stationarySupplierReturn.findUnique({
    where: { idempotencyKey: key },
    include: {
      items: { include: { product: true } },
      reason: true,
      createdBy: { select: { id: true, name: true } },
    },
  });
  return record && record.branchId === branchId ? record : null;
}

async function applyReturnStockDeltas(
  tx: any,
  branchId: string,
  items: Array<{ productId: string; quantity: number }>,
) {
  const aggregated = new Map<string, number>();
  for (const item of items) {
    aggregated.set(item.productId, (aggregated.get(item.productId) || 0) + item.quantity);
  }
  for (const [productId, qty] of aggregated) {
    const upbResult = await tx.$queryRaw<{ unitsPerBundle: number }[]>`
      SELECT "unitsPerBundle" FROM "stationary_products"
      WHERE "id" = ${productId} AND "branchId" = ${branchId} AND "isActive" = true
      FOR UPDATE`;
    if (!upbResult.length) throw { status: 400, message: 'Product not found in this branch' };
    const upb = Math.max(1, Number(upbResult[0].unitsPerBundle || 1));
    const dec = await tx.$queryRaw<{ id: string }[]>`
      UPDATE "stationary_products"
      SET "stockBundles" = (("stockBundles" * ${upb} + "stockUnits" - ${qty}) / ${upb}),
          "stockUnits" = (("stockBundles" * ${upb} + "stockUnits" - ${qty}) % ${upb})
      WHERE "id" = ${productId}
        AND ("stockBundles" * ${upb} + "stockUnits") >= ${qty}
      RETURNING "id"`;
    if (!dec.length) throw { status: 400, message: 'Insufficient stock' };
  }
}

type SupplierReturnItemInput = {
  productId: string;
  returnedBundles: number;
  returnedUnits: number;
  unitCost: number;
};

async function createSupplierReturn(
  branchId: string,
  data: {
    supplierId: string;
    items: SupplierReturnItemInput[];
    reasonId?: string;
    reasonName?: string;
    note?: string;
    idempotencyKey?: string;
  },
  createdById?: string,
) {
  const idempotencyKey = typeof data.idempotencyKey === 'string' ? data.idempotencyKey.trim() : undefined;
  if (idempotencyKey) {
    const existing = await findSettledReturnByIdempotencyKey(branchId, idempotencyKey);
    if (existing) return { replayed: true, returnRecord: existing };
  }

  if (!data.items?.length) throw { status: 400, message: 'At least one item is required' };
  const supplier = await prisma.stationarySupplier.findFirst({
    where: { id: data.supplierId, branchId, isActive: true },
  });
  if (!supplier) throw { status: 404, message: 'Supplier not found' };

  const seen = new Set<string>();
  for (const item of data.items) {
    if (seen.has(item.productId)) throw { status: 400, message: 'Same product cannot appear twice — combine quantities' };
    seen.add(item.productId);
    if (!Number.isInteger(item.returnedBundles) || item.returnedBundles < 0 ||
        !Number.isInteger(item.returnedUnits) || item.returnedUnits < 0) {
      throw { status: 400, message: 'Bundles and units must be whole numbers >= 0' };
    }
    if (!Number.isFinite(item.unitCost) || item.unitCost < 0) {
      throw { status: 400, message: 'Unit cost must be zero or positive' };
    }
  }

  const productIds = data.items.map((i) => i.productId);
  const products = await prisma.stationaryProduct.findMany({
    where: { id: { in: productIds }, branchId, isActive: true },
  });
  if (products.length !== productIds.length) {
    throw { status: 400, message: 'One or more products are invalid or inactive' };
  }
  const productMap = new Map(products.map((p) => [p.id, p]));
  const items = data.items.map((item) => {
    const product = productMap.get(item.productId)!;
    const upb = unitsPerBundleOf(product.unitsPerBundle);
    const quantity = item.returnedBundles * upb + item.returnedUnits;
    if (quantity <= 0) throw { status: 400, message: 'Return quantity must be greater than zero' };
    const available = totalStockUnits(product);
    if (available < quantity) {
      throw { status: 400, message: `Only ${available} units available for ${product.name}; cannot return ${quantity}` };
    }
    return {
      productId: item.productId,
      returnedBundles: item.returnedBundles,
      returnedUnits: item.returnedUnits,
      quantity,
      unitCost: item.unitCost,
      lineTotal: round2(quantity * item.unitCost),
    };
  });
  const totalReturnAmount = round2(items.reduce((sum, i) => sum + i.lineTotal, 0));

  try {
    return await prisma.$transaction(async (tx) => {
      const reason = await resolveReturnReason(tx, branchId, data, createdById);
      let created;
      try {
        created = await tx.stationarySupplierReturn.create({
          data: {
            branchId,
            supplierId: data.supplierId,
            reasonId: reason.id,
            reasonSnapshot: reason.name,
            totalReturnAmount: money(totalReturnAmount),
            note: data.note?.trim() || null,
            idempotencyKey: idempotencyKey || null,
            createdById,
            items: {
              create: items.map((i) => ({
                productId: i.productId,
                returnedBundles: i.returnedBundles,
                returnedUnits: i.returnedUnits,
                quantity: i.quantity,
                unitCost: money(i.unitCost),
                lineTotal: money(i.lineTotal),
              })),
            },
          },
          include: {
            items: { include: { product: true } },
            reason: true,
            createdBy: { select: { id: true, name: true } },
          },
        });
      } catch (err: any) {
        if (err?.code === 'P2002' && String(err?.meta?.target || '').includes('idempotencyKey') && idempotencyKey) {
          throw Object.assign(new Error('Duplicate idempotencyKey'), { replayConflict: true });
        }
        throw err;
      }

      await applyReturnStockDeltas(tx, branchId, items);

      const locked = await tx.$queryRaw<{ balanceOwedToSupplier: unknown }[]>`
        SELECT "balanceOwedToSupplier" FROM "stationary_suppliers"
        WHERE "id" = ${data.supplierId} AND "branchId" = ${branchId}
        FOR UPDATE`;
      if (!locked.length) throw { status: 404, message: 'Supplier not found' };
      await tx.$queryRaw`
        UPDATE "stationary_suppliers"
        SET "balanceOwedToSupplier" = GREATEST(0, "balanceOwedToSupplier" - ${totalReturnAmount}),
            "balanceSupplierOwesUs" = "balanceSupplierOwesUs" + GREATEST(0, ${totalReturnAmount} - "balanceOwedToSupplier")
        WHERE "id" = ${data.supplierId} AND "branchId" = ${branchId}`;

      return created;
    });
  } catch (err: any) {
    if (err?.replayConflict && idempotencyKey) {
      const existing = await findSettledReturnByIdempotencyKey(branchId, idempotencyKey);
      if (existing) return { replayed: true, returnRecord: existing };
    }
    throw err;
  }
}

router.get('/stationary/categories', asyncHandler(async (req, res) => {
  const branchId = resolveBranchId(req);
  const data = await prisma.stationaryCategory.findMany({
    where: { branchId },
    orderBy: { name: 'asc' },
  });
  res.json({ success: true, data });
}));

router.post('/stationary/categories', asyncHandler(async (req, res) => {
  const branchId = resolveBranchId(req);
  const name = String(req.body?.name || '').trim();
  if (!name) throw { status: 400, message: 'name is required' };
  const data = await prisma.stationaryCategory.create({
    data: { branchId, name },
  });
  res.status(201).json({ success: true, data });
}));

router.patch('/stationary/categories/:id', asyncHandler(async (req, res) => {
  const branchId = resolveBranchId(req);
  const current = await prisma.stationaryCategory.findUnique({ where: { id: req.params.id } });
  if (!current || current.branchId !== branchId) throw { status: 404, message: 'Category not found' };
  const data = await prisma.stationaryCategory.update({
    where: { id: req.params.id },
    data: {
      name: req.body?.name ?? undefined,
      isActive: typeof req.body?.isActive === 'boolean' ? req.body.isActive : undefined,
    },
  });
  res.json({ success: true, data });
}));

router.get('/stationary/suppliers', asyncHandler(async (req, res) => {
  const branchId = resolveBranchId(req);
  const data = await prisma.stationarySupplier.findMany({
    where: { branchId },
    orderBy: { name: 'asc' },
  });
  res.json({ success: true, data });
}));

// Supplier returns — branch-wide reasons, shared across all stationary suppliers.
router.get('/stationary/return-reasons', asyncHandler(async (req, res) => {
  const data = await listReturnReasons(resolveBranchId(req));
  res.json({ success: true, data });
}));

router.post('/stationary/return-reasons', asyncHandler(async (req, res) => {
  const branchId = resolveBranchId(req);
  const name = String(req.body?.name || '').trim();
  if (!name) {
    res.status(400).json({ success: false, message: 'name is required' });
    return;
  }
  const data = await createOrActivateReturnReason(branchId, name, (req as any).user?.id);
  res.status(201).json({ success: true, data });
}));

router.get('/stationary/suppliers/:id/returns', asyncHandler(async (req, res) => {
  const data = await listSupplierReturns(resolveBranchId(req), req.params.id);
  res.json({ success: true, data });
}));

router.post('/stationary/supplier-returns', asyncHandler(async (req, res) => {
  const branchId = resolveBranchId(req);
  const { supplierId, items, reasonId, reasonName, note, idempotencyKey } = req.body;
  const key = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : undefined;
  if (key !== undefined && (!key || key.length > 128)) {
    res.status(400).json({ success: false, message: 'idempotencyKey must be a non-empty string up to 128 characters' });
    return;
  }
  if (!supplierId || !Array.isArray(items)) {
    res.status(400).json({ success: false, message: 'supplierId and items are required' });
    return;
  }
  const data = await createSupplierReturn(
    branchId,
    { supplierId, items, reasonId, reasonName, note, idempotencyKey: key },
    (req as any).user?.id,
  );
  if ((data as any)?.replayed) {
    res.status(200).json({ success: true, data: (data as any).returnRecord, replayed: true });
    return;
  }
  res.status(201).json({ success: true, data });
}));

router.get('/stationary/suppliers/:id', asyncHandler(async (req, res) => {
  const branchId = resolveBranchId(req);
  const detail = req.query.detail === 'true';
  const supplier = await prisma.stationarySupplier.findFirst({
    where: { id: req.params.id, branchId },
  });
  if (!supplier) throw { status: 404, message: 'Supplier not found' };
  if (!detail) {
    res.json({ success: true, data: supplier });
    return;
  }

  const [purchases, payments, returns] = await Promise.all([
    prisma.stationaryRestockPurchase.findMany({
      where: { branchId, supplierId: supplier.id },
      include: {
        items: { include: { product: { select: { name: true } } } },
        createdBy: { select: { name: true } },
      },
      orderBy: { purchaseDate: 'desc' },
    }),
    prisma.stationarySupplierPayment.findMany({
      where: { supplierId: supplier.id },
      include: { createdBy: { select: { name: true } } },
      orderBy: { paidAt: 'desc' },
    }),
    listSupplierReturns(branchId, supplier.id),
  ]);

  const totalPurchased = purchases.reduce((s, p) => s + Number(p.totalCost), 0);
  const totalReturns = returns.reduce((s, r) => s + Number(r.totalReturnAmount), 0);
  const totalPaid = payments
    .filter((p) => p.direction === StationarySupplierPaymentDirection.WE_PAID_SUPPLIER)
    .reduce((s, p) => s + Number(p.amount), 0);
  const theyPaidUs = payments
    .filter((p) => p.direction === StationarySupplierPaymentDirection.SUPPLIER_PAID_US)
    .reduce((s, p) => s + Number(p.amount), 0);
  const balances = computeSupplierBalancesFromLedger(totalPurchased, payments, totalReturns);

  let currentSupplier = supplier;
  if (Math.abs(Number(supplier.balanceOwedToSupplier) - balances.balanceOwedToSupplier) > 0.009 ||
      Math.abs(Number(supplier.balanceSupplierOwesUs) - balances.balanceSupplierOwesUs) > 0.009) {
    currentSupplier = await prisma.stationarySupplier.update({
      where: { id: supplier.id },
      data: {
        balanceOwedToSupplier: money(balances.balanceOwedToSupplier),
        balanceSupplierOwesUs: money(balances.balanceSupplierOwesUs),
      },
    });
  }

  res.json({
    success: true,
    data: {
      supplier: currentSupplier,
      stats: {
        totalPurchased,
        totalReturns,
        netPurchased: totalPurchased - totalReturns,
        totalPaid,
        remainingOwed: balances.balanceOwedToSupplier,
        theyOweUs: balances.balanceSupplierOwesUs,
        purchaseCount: purchases.length,
        returnCount: returns.length,
        paymentCount: payments.length,
        supplierPaidUsTotal: theyPaidUs,
      },
      purchases,
      payments,
      returns,
    },
  });
}));

router.post('/stationary/suppliers', asyncHandler(async (req, res) => {
  const branchId = resolveBranchId(req);
  const name = String(req.body?.name || '').trim();
  if (!name) throw { status: 400, message: 'name is required' };
  const data = await prisma.stationarySupplier.create({
    data: {
      branchId,
      name,
      contactNumber: req.body?.contactNumber || null,
      note: req.body?.note || null,
    },
  });
  res.status(201).json({ success: true, data });
}));

router.patch('/stationary/suppliers/:id', asyncHandler(async (req, res) => {
  const branchId = resolveBranchId(req);
  const current = await prisma.stationarySupplier.findUnique({ where: { id: req.params.id } });
  if (!current || current.branchId !== branchId) throw { status: 404, message: 'Supplier not found' };
  const data = await prisma.stationarySupplier.update({
    where: { id: req.params.id },
    data: {
      name: req.body?.name ?? undefined,
      contactNumber: req.body?.contactNumber ?? undefined,
      note: req.body?.note ?? undefined,
      isActive: typeof req.body?.isActive === 'boolean' ? req.body.isActive : undefined,
    },
  });
  res.json({ success: true, data });
}));

router.get('/stationary/suppliers/:id/payments', asyncHandler(async (req, res) => {
  const branchId = resolveBranchId(req);
  const supplier = await prisma.stationarySupplier.findFirst({ where: { id: req.params.id, branchId } });
  if (!supplier) throw { status: 404, message: 'Supplier not found' };
  const data = await prisma.stationarySupplierPayment.findMany({
    where: { supplierId: supplier.id },
    include: { createdBy: { select: { name: true } } },
    orderBy: { paidAt: 'desc' },
  });
  res.json({ success: true, data });
}));

router.post('/stationary/suppliers/:id/payments', asyncHandler(async (req, res) => {
  const branchId = resolveBranchId(req);
  const amount = Number(req.body?.amount || 0);
  const direction = req.body?.direction as StationarySupplierPaymentDirection;
  if (!amount || amount <= 0) throw { status: 400, message: 'amount must be positive' };
  if (!direction || !Object.values(StationarySupplierPaymentDirection).includes(direction)) {
    throw { status: 400, message: 'Invalid payment direction' };
  }
  const data = await prisma.$transaction(async (tx) => {
    // Lock the supplier row to prevent concurrent balance corruption.
    const locked = await tx.$queryRaw<{ balanceOwedToSupplier: unknown; balanceSupplierOwesUs: unknown }[]>`
      SELECT "balanceOwedToSupplier", "balanceSupplierOwesUs" FROM "stationary_suppliers"
      WHERE "id" = ${req.params.id} AND "branchId" = ${branchId}
      FOR UPDATE
    `;
    if (!locked.length) throw { status: 404, message: 'Supplier not found' };
    const payment = await tx.stationarySupplierPayment.create({
      data: {
        supplierId: req.params.id,
        amount,
        direction,
        note: req.body?.note || null,
        createdById: (req as any).user?.id,
      },
      include: { createdBy: { select: { name: true } } },
    });
    if (direction === StationarySupplierPaymentDirection.WE_PAID_SUPPLIER) {
      // We paid supplier: reduce what we owe, overflow goes to what they owe us
      await tx.$queryRaw`
        UPDATE "stationary_suppliers"
        SET "balanceOwedToSupplier" = GREATEST(0, "balanceOwedToSupplier" - ${amount}),
            "balanceSupplierOwesUs" = "balanceSupplierOwesUs" + GREATEST(0, ${amount} - "balanceOwedToSupplier")
        WHERE "id" = ${req.params.id}
      `;
    } else {
      // Supplier paid us: reduce what they owe us, overflow goes to what we owe them
      await tx.$queryRaw`
        UPDATE "stationary_suppliers"
        SET "balanceSupplierOwesUs" = GREATEST(0, "balanceSupplierOwesUs" - ${amount}),
            "balanceOwedToSupplier" = "balanceOwedToSupplier" + GREATEST(0, ${amount} - "balanceSupplierOwesUs")
        WHERE "id" = ${req.params.id}
      `;
    }
    return payment;
  });
  res.status(201).json({ success: true, data });
}));

router.get('/stationary/suppliers/:id/restock-purchases', asyncHandler(async (req, res) => {
  const branchId = resolveBranchId(req);
  const supplier = await prisma.stationarySupplier.findFirst({ where: { id: req.params.id, branchId } });
  if (!supplier) throw { status: 404, message: 'Supplier not found' };
  const data = await prisma.stationaryRestockPurchase.findMany({
    where: { branchId, supplierId: supplier.id },
    include: {
      items: { include: { product: { select: { name: true } } } },
      createdBy: { select: { name: true } },
    },
    orderBy: { purchaseDate: 'desc' },
  });
  res.json({ success: true, data });
}));

router.get('/stationary/products', asyncHandler(async (req, res) => {
  const branchId = resolveBranchId(req);
  const activeOnly = req.query.activeOnly !== 'false';
  const data = await prisma.stationaryProduct.findMany({
    where: { branchId, ...(activeOnly ? { isActive: true } : {}) },
    include: {
      category: true,
      supplier: true,
    },
    orderBy: { name: 'asc' },
  });
  res.json({ success: true, data });
}));

router.post('/stationary/products', asyncHandler(async (req, res) => {
  const branchId = resolveBranchId(req);
  const { categoryId, supplierId, name } = req.body || {};
  const unitPrice = Number(req.body?.unitPrice || 0);
  if (!categoryId || !String(name || '').trim() || unitPrice <= 0) {
    throw { status: 400, message: 'categoryId, name and unitPrice are required' };
  }
  const data = await prisma.stationaryProduct.create({
    data: {
      branchId,
      categoryId,
      supplierId: supplierId || null,
      name: String(name).trim(),
      unitPrice,
      bundlePrice: req.body?.bundlePrice != null ? Number(req.body.bundlePrice) : null,
      unitsPerBundle: req.body?.unitsPerBundle != null ? Number(req.body.unitsPerBundle) : null,
      stockBundles: Number(req.body?.stockBundles || 0),
      stockUnits: Number(req.body?.stockUnits || 0),
      lowStockThreshold: Number(req.body?.lowStockThreshold || 10),
    },
    include: { category: true, supplier: true },
  });
  res.status(201).json({ success: true, data });
}));

router.patch('/stationary/products/:id', asyncHandler(async (req, res) => {
  const branchId = resolveBranchId(req);
  const current = await prisma.stationaryProduct.findUnique({ where: { id: req.params.id } });
  if (!current || current.branchId !== branchId) throw { status: 404, message: 'Product not found' };
  const data = await prisma.stationaryProduct.update({
    where: { id: req.params.id },
    data: {
      categoryId: req.body?.categoryId ?? undefined,
      supplierId: req.body?.supplierId === null ? null : (req.body?.supplierId ?? undefined),
      name: req.body?.name ?? undefined,
      unitPrice: req.body?.unitPrice != null ? Number(req.body.unitPrice) : undefined,
      bundlePrice: req.body?.bundlePrice != null ? Number(req.body.bundlePrice) : undefined,
      unitsPerBundle: req.body?.unitsPerBundle != null ? Number(req.body.unitsPerBundle) : undefined,
      lowStockThreshold: req.body?.lowStockThreshold != null ? Number(req.body.lowStockThreshold) : undefined,
      isActive: typeof req.body?.isActive === 'boolean' ? req.body.isActive : undefined,
    },
    include: { category: true, supplier: true },
  });
  res.json({ success: true, data });
}));

router.get('/stationary/inventory', asyncHandler(async (req, res) => {
  const branchId = resolveBranchId(req);
  const data = await prisma.stationaryProduct.findMany({
    where: { branchId },
    include: { category: true, supplier: true },
    orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
  });
  res.json({ success: true, data });
}));

router.post('/stationary/restock-purchases', asyncHandler(async (req, res) => {
  const branchId = resolveBranchId(req);
  const supplierId = String(req.body?.supplierId || '');
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  const note = req.body?.note ? String(req.body.note) : null;
  if (!supplierId || !items.length) throw { status: 400, message: 'supplierId and items are required' };

  const data = await prisma.$transaction(async (tx) => {
    const supplier = await tx.stationarySupplier.findFirst({ where: { id: supplierId, branchId } });
    if (!supplier) throw { status: 404, message: 'Supplier not found' };

    let totalCost = 0;
    const normalizedItems: Array<{ productId: string; quantity: number; unitCost: number; total: number }> = [];
    for (const raw of items) {
      const productId = String(raw?.productId || '');
      const quantity = Number(raw?.quantity || 0);
      const unitCost = Number(raw?.unitCost || 0);
      if (!productId || !Number.isInteger(quantity) || quantity <= 0 || !Number.isFinite(unitCost) || unitCost < 0) {
        throw { status: 400, message: 'Each item needs productId, positive quantity and non-negative unitCost' };
      }
      const product = await tx.stationaryProduct.findFirst({ where: { id: productId, branchId } });
      if (!product) throw { status: 404, message: 'Product not found in branch' };
      const lineTotal = quantity * unitCost;
      totalCost += lineTotal;
      normalizedItems.push({ productId, quantity, unitCost, total: lineTotal });
    }

    const purchase = await tx.stationaryRestockPurchase.create({
      data: {
        branchId,
        supplierId,
        totalCost,
        note,
        createdById: (req as any).user?.id,
      },
    });

    for (const item of normalizedItems) {
      // Lock the product row to prevent concurrent restock races.
      const locked = await tx.$queryRaw<{ stockBundles: number; stockUnits: number }[]>`
        SELECT "stockBundles", "stockUnits" FROM "stationary_products"
        WHERE "id" = ${item.productId}
        FOR UPDATE
      `;
      if (!locked.length) continue;
      const unitsPerBundle = Math.max(1, Number(
        (await tx.stationaryProduct.findUnique({ where: { id: item.productId }, select: { unitsPerBundle: true } }))?.unitsPerBundle || 1
      ));
      const addBundles = unitsPerBundle > 1 ? Math.floor(item.quantity / unitsPerBundle) : 0;
      const addUnits = unitsPerBundle > 1 ? item.quantity % unitsPerBundle : item.quantity;
      await tx.stationaryPurchaseItem.create({
        data: {
          restockPurchaseId: purchase.id,
          productId: item.productId,
          quantity: item.quantity,
          unitCost: item.unitCost,
        },
      });
      await tx.stationaryProduct.update({
        where: { id: item.productId },
        data: {
          stockBundles: locked[0].stockBundles + addBundles,
          stockUnits: locked[0].stockUnits + addUnits,
        },
      });
      await tx.stationaryStockMovement.create({
        data: {
          branchId,
          productId: item.productId,
          movementType: StationaryStockMovementType.STOCK_IN,
          quantityBundles: addBundles,
          quantityUnits: addUnits,
          unitPriceSnapshot: Math.round(item.unitCost * 100),
          note: `Restock purchase ${purchase.id}`,
          createdById: (req as any).user?.id,
        },
      });
    }

    const weOwe = Number(supplier.balanceOwedToSupplier);
    await tx.stationarySupplier.update({
      where: { id: supplier.id },
      data: { balanceOwedToSupplier: weOwe + totalCost },
    });

    return tx.stationaryRestockPurchase.findUnique({
      where: { id: purchase.id },
      include: {
        items: { include: { product: { select: { name: true } } } },
        createdBy: { select: { name: true } },
      },
    });
  });

  res.status(201).json({ success: true, data });
}));

router.post('/stationary/inventory/adjust', asyncHandler(async (req, res) => {
  const branchId = resolveBranchId(req);
  const { productId, quantityBundles = 0, quantityUnits = 0, note } = req.body || {};
  if (!productId) throw { status: 400, message: 'productId is required' };
  const deltaBundles = Number(quantityBundles || 0);
  const deltaUnits = Number(quantityUnits || 0);
  if (deltaBundles === 0 && deltaUnits === 0) throw { status: 400, message: 'quantityBundles or quantityUnits is required' };

  const data = await prisma.$transaction(async (tx) => {
    // Lock the product row to prevent concurrent adjustment races.
    const locked = await tx.$queryRaw<{ stockBundles: number; stockUnits: number }[]>`
      SELECT "stockBundles", "stockUnits" FROM "stationary_products"
      WHERE "id" = ${productId}
      FOR UPDATE
    `;
    if (!locked.length) throw { status: 404, message: 'Product not found' };
    const product = locked[0];
    const nextBundles = product.stockBundles + deltaBundles;
    const nextUnits = product.stockUnits + deltaUnits;
    if (nextBundles < 0 || nextUnits < 0) throw { status: 400, message: 'Insufficient stock for adjustment' };

    const updated = await tx.stationaryProduct.update({
      where: { id: productId },
      data: { stockBundles: nextBundles, stockUnits: nextUnits },
      include: { category: true, supplier: true },
    });
    await tx.stationaryStockMovement.create({
      data: {
        branchId,
        productId,
        movementType: StationaryStockMovementType.ADJUSTMENT,
        quantityBundles: deltaBundles,
        quantityUnits: deltaUnits,
        note: note || null,
        createdById: (req as any).user?.id,
      },
    });
    return updated;
  });

  res.json({ success: true, data });
}));

router.get('/stationary/sales-records', asyncHandler(async (req, res) => {
  const branchId = resolveBranchId(req);
  const search = String(req.query.search || '').trim();
  const data = await prisma.studentStationaryRecord.findMany({
    where: {
      branchId,
      ...(search ? {
        student: {
          name: { contains: search, mode: 'insensitive' },
        },
      } : {}),
    },
    include: {
      student: {
        select: {
          id: true,
          name: true,
          rollNumber: true,
          group: { select: { name: true, section: true } },
        },
      },
      studentFee: { select: { id: true, month: true, year: true } },
      items: true,
    },
    orderBy: { createdAt: 'desc' },
  });
  res.json({ success: true, data });
}));

export default router;
