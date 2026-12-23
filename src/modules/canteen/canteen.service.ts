import {
  CanteenDailyDispatchStatus,
  CanteenPersonType,
  CanteenSalePaymentType,
  CanteenSupplierPaymentDirection,
  Prisma,
} from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { assertBranchCreditPerson, searchBranchTeachers } from './canteen-credit-rules';
import { applyStockDelta, aggregateSaleItemQuantities, normalizeStock, totalStockUnits, unitsPerBoxOf } from './canteen-stock';

function httpError(status: number, message: string): never {
  throw { status, message };
}

function money(n: number) {
  return new Prisma.Decimal(n);
}

/** Net supplier balance from purchase total, returns and payment ledger. */
export function computeSupplierBalancesFromLedger(
  totalPurchased: number,
  payments: Array<{ direction: CanteenSupplierPaymentDirection; amount: Prisma.Decimal | number }>,
  totalReturns = 0,
) {
  const netPurchased = totalPurchased - totalReturns;
  const wePaid = payments
    .filter((p) => p.direction === CanteenSupplierPaymentDirection.WE_PAID_SUPPLIER)
    .reduce((sum, p) => sum + Number(p.amount), 0);
  const theyPaid = payments
    .filter((p) => p.direction === CanteenSupplierPaymentDirection.SUPPLIER_PAID_US)
    .reduce((sum, p) => sum + Number(p.amount), 0);

  const netWeOwe = netPurchased - wePaid + theyPaid;
  if (netWeOwe >= 0) {
    return { balanceOwedToSupplier: netWeOwe, balanceSupplierOwesUs: 0 };
  }
  return { balanceOwedToSupplier: 0, balanceSupplierOwesUs: -netWeOwe };
}

function dayRange(dateStr: string) {
  const start = new Date(`${dateStr}T00:00:00.000Z`);
  if (Number.isNaN(start.getTime())) httpError(400, 'Invalid date');
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + 1);
  return { start, end };
}

/** Backdated sale timestamp: selected UTC business day + current time-of-day. */
function soldAtForBusinessDate(dateStr: string): Date {
  const { start } = dayRange(dateStr);
  const now = new Date();
  return new Date(
    start.getTime()
      + now.getUTCHours() * 3_600_000
      + now.getUTCMinutes() * 60_000
      + now.getUTCSeconds() * 1_000
      + now.getUTCMilliseconds(),
  );
}

async function activeAcademicYearId(branchId: string) {
  const ay = await prisma.academicYear.findFirst({
    where: { branchId, status: 'ACTIVE' },
    select: { id: true },
    orderBy: { createdAt: 'desc' },
  });
  return ay?.id ?? null;
}

function normalizeName(name: string) {
  return name.trim();
}

async function findCategoryByName(branchId: string, name: string) {
  const trimmed = normalizeName(name);
  if (!trimmed) return null;
  return prisma.canteenProductCategory.findFirst({
    where: { branchId, name: trimmed },
  });
}

async function findSupplierByName(branchId: string, name: string) {
  const trimmed = normalizeName(name);
  if (!trimmed) return null;
  return prisma.canteenSupplier.findFirst({
    where: { branchId, name: trimmed },
  });
}

// ─── Categories ───────────────────────────────────────────────────

export async function listCategories(branchId: string) {
  return prisma.canteenProductCategory.findMany({
    where: { branchId },
    orderBy: { name: 'asc' },
  });
}

export async function createCategory(branchId: string, name: string) {
  const trimmed = normalizeName(name);
  if (!trimmed) httpError(400, 'name is required');

  const existing = await findCategoryByName(branchId, trimmed);
  if (existing) {
    if (!existing.isActive) {
      return prisma.canteenProductCategory.update({
        where: { id: existing.id },
        data: { isActive: true },
      });
    }
    httpError(409, `Category "${trimmed}" already exists`);
  }

  try {
    return await prisma.canteenProductCategory.create({
      data: { branchId, name: trimmed },
    });
  } catch (err: any) {
    if (err?.code === 'P2002') httpError(409, `Category "${trimmed}" already exists`);
    throw err;
  }
}

export async function updateCategory(
  branchId: string,
  id: string,
  data: { name?: string; isActive?: boolean },
) {
  const row = await prisma.canteenProductCategory.findFirst({ where: { id, branchId } });
  if (!row) httpError(404, 'Category not found');

  if (data.name !== undefined) {
    const trimmed = normalizeName(data.name);
    if (!trimmed) httpError(400, 'name is required');
    if (trimmed !== row.name) {
      const duplicate = await findCategoryByName(branchId, trimmed);
      if (duplicate && duplicate.id !== id) {
        httpError(409, `Category "${trimmed}" already exists`);
      }
    }
  }

  try {
    return await prisma.canteenProductCategory.update({
      where: { id },
      data: {
        ...(data.name !== undefined ? { name: normalizeName(data.name) } : {}),
        ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
      },
    });
  } catch (err: any) {
    if (err?.code === 'P2002' && data.name) {
      httpError(409, `Category "${normalizeName(data.name)}" already exists`);
    }
    throw err;
  }
}

// ─── Suppliers ────────────────────────────────────────────────────

export async function listSuppliers(branchId: string) {
  const suppliers = await prisma.canteenSupplier.findMany({
    where: { branchId },
    orderBy: { name: 'asc' },
  });
  if (suppliers.length === 0) return [];

  const supplierIds = suppliers.map((s) => s.id);
  const [purchaseSums, returnSums, payments] = await Promise.all([
    prisma.canteenRestockPurchase.groupBy({
      by: ['supplierId'],
      where: { branchId, supplierId: { in: supplierIds } },
      _sum: { totalCost: true },
    }),
    prisma.canteenSupplierReturn.groupBy({
      by: ['supplierId'],
      where: { branchId, supplierId: { in: supplierIds } },
      _sum: { totalReturnAmount: true },
    }),
    prisma.canteenSupplierPayment.findMany({
      where: { supplierId: { in: supplierIds } },
    }),
  ]);

  const purchasedBySupplier = new Map(
    purchaseSums.map((p) => [p.supplierId, Number(p._sum.totalCost ?? 0)]),
  );
  const returnsBySupplier = new Map(
    returnSums.map((r) => [r.supplierId, Number(r._sum.totalReturnAmount ?? 0)]),
  );
  const paymentsBySupplier = new Map<string, typeof payments>();
  for (const payment of payments) {
    const list = paymentsBySupplier.get(payment.supplierId) ?? [];
    list.push(payment);
    paymentsBySupplier.set(payment.supplierId, list);
  }

  const syncUpdates: Array<ReturnType<typeof prisma.canteenSupplier.update>> = [];

  const result = suppliers.map((supplier) => {
    const totalPurchased = purchasedBySupplier.get(supplier.id) ?? 0;
    const totalReturns = returnsBySupplier.get(supplier.id) ?? 0;
    const supplierPayments = paymentsBySupplier.get(supplier.id) ?? [];
    const balances = computeSupplierBalancesFromLedger(totalPurchased, supplierPayments, totalReturns);

    const storedOwed = Number(supplier.balanceOwedToSupplier);
    const storedOwesUs = Number(supplier.balanceSupplierOwesUs);
    if (
      Math.abs(storedOwed - balances.balanceOwedToSupplier) > 0.009
      || Math.abs(storedOwesUs - balances.balanceSupplierOwesUs) > 0.009
    ) {
      syncUpdates.push(
        prisma.canteenSupplier.update({
          where: { id: supplier.id },
          data: {
            balanceOwedToSupplier: money(balances.balanceOwedToSupplier),
            balanceSupplierOwesUs: money(balances.balanceSupplierOwesUs),
          },
        }),
      );
    }

    return {
      ...supplier,
      balanceOwedToSupplier: money(balances.balanceOwedToSupplier),
      balanceSupplierOwesUs: money(balances.balanceSupplierOwesUs),
    };
  });

  if (syncUpdates.length > 0) {
    await Promise.all(syncUpdates);
  }

  return result;
}

export async function getSupplier(branchId: string, id: string) {
  const supplier = await prisma.canteenSupplier.findFirst({ where: { id, branchId } });
  if (!supplier) httpError(404, 'Supplier not found');
  return supplier;
}

export async function listSupplierRestockPurchases(branchId: string, supplierId: string) {
  const supplier = await prisma.canteenSupplier.findFirst({ where: { id: supplierId, branchId } });
  if (!supplier) httpError(404, 'Supplier not found');
  return prisma.canteenRestockPurchase.findMany({
    where: { branchId, supplierId },
    include: {
      items: { include: { product: true } },
      createdBy: { select: { id: true, name: true } },
    },
    orderBy: { purchaseDate: 'desc' },
  });
}

export async function getSupplierDetail(branchId: string, supplierId: string) {
  const supplier = await getSupplier(branchId, supplierId);
  const [purchases, payments, returns] = await Promise.all([
    listSupplierRestockPurchases(branchId, supplierId),
    listSupplierPayments(branchId, supplierId),
    listSupplierReturns(branchId, supplierId),
  ]);
  const totalPurchased = purchases.reduce((sum, p) => sum + Number(p.totalCost), 0);
  const totalReturns = returns.reduce((sum, r) => sum + Number(r.totalReturnAmount), 0);
  const totalPaid = payments
    .filter((p) => p.direction === CanteenSupplierPaymentDirection.WE_PAID_SUPPLIER)
    .reduce((sum, p) => sum + Number(p.amount), 0);
  const balances = computeSupplierBalancesFromLedger(totalPurchased, payments, totalReturns);

  const storedOwed = Number(supplier.balanceOwedToSupplier);
  const storedOwesUs = Number(supplier.balanceSupplierOwesUs);
  let currentSupplier = supplier;
  if (
    Math.abs(storedOwed - balances.balanceOwedToSupplier) > 0.009
    || Math.abs(storedOwesUs - balances.balanceSupplierOwesUs) > 0.009
  ) {
    currentSupplier = await prisma.canteenSupplier.update({
      where: { id: supplierId },
      data: {
        balanceOwedToSupplier: money(balances.balanceOwedToSupplier),
        balanceSupplierOwesUs: money(balances.balanceSupplierOwesUs),
      },
    });
  }

  return {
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
    },
    purchases,
    returns,
    payments,
  };
}

export async function createSupplier(
  branchId: string,
  data: { name: string; contactNumber?: string; note?: string },
  createdById?: string,
) {
  const trimmed = normalizeName(data.name);
  if (!trimmed) httpError(400, 'name is required');

  const existing = await findSupplierByName(branchId, trimmed);
  if (existing) {
    if (!existing.isActive) {
      return prisma.canteenSupplier.update({
        where: { id: existing.id },
        data: {
          isActive: true,
          contactNumber: data.contactNumber?.trim() || existing.contactNumber,
          note: data.note?.trim() || existing.note,
        },
      });
    }
    httpError(409, `Supplier "${trimmed}" already exists`);
  }

  try {
    return await prisma.canteenSupplier.create({
      data: {
        branchId,
        name: trimmed,
        contactNumber: data.contactNumber?.trim() || null,
        note: data.note?.trim() || null,
        createdById,
      },
    });
  } catch (err: any) {
    if (err?.code === 'P2002') httpError(409, `Supplier "${trimmed}" already exists`);
    throw err;
  }
}

export async function updateSupplier(
  branchId: string,
  id: string,
  data: { name?: string; contactNumber?: string; note?: string; isActive?: boolean },
) {
  const row = await prisma.canteenSupplier.findFirst({ where: { id, branchId } });
  if (!row) httpError(404, 'Supplier not found');

  if (data.name !== undefined) {
    const trimmed = normalizeName(data.name);
    if (!trimmed) httpError(400, 'name is required');
    if (trimmed !== row.name) {
      const duplicate = await findSupplierByName(branchId, trimmed);
      if (duplicate && duplicate.id !== id) {
        httpError(409, `Supplier "${trimmed}" already exists`);
      }
    }
  }

  try {
    return await prisma.canteenSupplier.update({
      where: { id },
      data: {
        ...(data.name !== undefined ? { name: normalizeName(data.name) } : {}),
        ...(data.contactNumber !== undefined ? { contactNumber: data.contactNumber?.trim() || null } : {}),
        ...(data.note !== undefined ? { note: data.note?.trim() || null } : {}),
        ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
      },
    });
  } catch (err: any) {
    if (err?.code === 'P2002' && data.name) {
      httpError(409, `Supplier "${normalizeName(data.name)}" already exists`);
    }
    throw err;
  }
}

export async function logSupplierPayment(
  branchId: string,
  supplierId: string,
  data: { amount: number; direction: CanteenSupplierPaymentDirection; note?: string },
  createdById?: string,
) {
  if (data.amount <= 0) httpError(400, 'Amount must be positive');

  return prisma.$transaction(async (tx) => {
    // Lock the supplier row inside the transaction to prevent concurrent lost updates.
    const locked = await tx.$queryRaw<{ balanceOwedToSupplier: unknown; balanceSupplierOwesUs: unknown }[]>`
      SELECT "balanceOwedToSupplier", "balanceSupplierOwesUs" FROM "canteen_suppliers"
      WHERE "id" = ${supplierId} AND "branchId" = ${branchId}
      FOR UPDATE
    `;
    if (!locked.length) httpError(404, 'Supplier not found');

    const payment = await tx.canteenSupplierPayment.create({
      data: {
        supplierId,
        amount: money(data.amount),
        direction: data.direction,
        note: data.note?.trim() || null,
        createdById,
      },
    });

    if (data.direction === CanteenSupplierPaymentDirection.WE_PAID_SUPPLIER) {
      // We paid supplier: reduce what we owe, increase what they owe us (overflow)
      await tx.$queryRaw`
        UPDATE "canteen_suppliers"
        SET "balanceOwedToSupplier" = GREATEST(0, "balanceOwedToSupplier" - ${data.amount}),
            "balanceSupplierOwesUs" = "balanceSupplierOwesUs" + GREATEST(0, ${data.amount} - "balanceOwedToSupplier")
        WHERE "id" = ${supplierId}
      `;
    } else {
      // Supplier paid us: reduce what they owe us, increase what we owe them (overflow)
      await tx.$queryRaw`
        UPDATE "canteen_suppliers"
        SET "balanceSupplierOwesUs" = GREATEST(0, "balanceSupplierOwesUs" - ${data.amount}),
            "balanceOwedToSupplier" = "balanceOwedToSupplier" + GREATEST(0, ${data.amount} - "balanceSupplierOwesUs")
        WHERE "id" = ${supplierId}
      `;
    }

    return payment;
  });
}

export async function listSupplierPayments(branchId: string, supplierId: string) {
  const supplier = await prisma.canteenSupplier.findFirst({ where: { id: supplierId, branchId } });
  if (!supplier) httpError(404, 'Supplier not found');
  return prisma.canteenSupplierPayment.findMany({
    where: { supplierId },
    orderBy: { paidAt: 'desc' },
  });
}

// ─── Supplier returns ─────────────────────────────────────────────

export async function listReturnReasons(branchId: string) {
  return prisma.canteenReturnReason.findMany({
    where: { branchId, isActive: true },
    orderBy: { name: 'asc' },
  });
}

export async function createOrActivateReturnReason(
  branchId: string,
  name: string,
  createdById?: string,
) {
  const trimmed = normalizeName(name);
  if (!trimmed) httpError(400, 'name is required');

  const existing = await prisma.canteenReturnReason.findFirst({
    where: { branchId, name: trimmed },
  });
  if (existing) {
    if (!existing.isActive) {
      return prisma.canteenReturnReason.update({
        where: { id: existing.id },
        data: { isActive: true },
      });
    }
    httpError(409, `Return reason "${trimmed}" already exists`);
  }

  try {
    return await prisma.canteenReturnReason.create({
      data: { branchId, name: trimmed, createdById },
    });
  } catch (err: any) {
    if (err?.code === 'P2002') httpError(409, `Return reason "${trimmed}" already exists`);
    throw err;
  }
}

type SupplierReturnItemInput = {
  productId: string;
  returnedBoxes: number;
  returnedUnits: number;
  unitCost: number;
};

async function resolveReturnReason(
  tx: any,
  branchId: string,
  data: { reasonId?: string; reasonName?: string },
  createdById?: string,
) {
  if (data.reasonId) {
    const reason = await tx.canteenReturnReason.findFirst({
      where: { id: data.reasonId, branchId, isActive: true },
    });
    if (!reason) httpError(400, 'Return reason not found');
    return reason;
  }

  const name = normalizeName(data.reasonName || '');
  if (!name) httpError(400, 'A return reason is required');
  const existing = await tx.canteenReturnReason.findFirst({ where: { branchId, name } });
  if (existing) {
    if (!existing.isActive) {
      return tx.canteenReturnReason.update({
        where: { id: existing.id },
        data: { isActive: true },
      });
    }
    return existing;
  }
  try {
    return await tx.canteenReturnReason.create({
      data: { branchId, name, createdById },
    });
  } catch (err: any) {
    if (err?.code === 'P2002') {
      const raced = await tx.canteenReturnReason.findFirst({ where: { branchId, name } });
      if (raced) return raced;
    }
    throw err;
  }
}

export async function listSupplierReturns(branchId: string, supplierId: string) {
  const supplier = await prisma.canteenSupplier.findFirst({ where: { id: supplierId, branchId } });
  if (!supplier) httpError(404, 'Supplier not found');
  return prisma.canteenSupplierReturn.findMany({
    where: { branchId, supplierId },
    include: {
      items: { include: { product: true } },
      reason: true,
      createdBy: { select: { id: true, name: true } },
    },
    orderBy: { returnDate: 'desc' },
  });
}

export async function findSettledReturnByIdempotencyKey(branchId: string, key: string) {
  const record = await prisma.canteenSupplierReturn.findUnique({
    where: { idempotencyKey: key },
    include: {
      items: { include: { product: true } },
      reason: true,
      createdBy: { select: { id: true, name: true } },
    },
  });
  if (!record || record.branchId !== branchId) return null;
  return record;
}

export async function createSupplierReturn(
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
  const idempotencyKey = data.idempotencyKey?.trim() || undefined;
  if (idempotencyKey) {
    const existing = await findSettledReturnByIdempotencyKey(branchId, idempotencyKey);
    if (existing) return { replayed: true, returnRecord: existing };
  }

  if (!data.items?.length) httpError(400, 'At least one item is required');
  const supplier = await prisma.canteenSupplier.findFirst({
    where: { id: data.supplierId, branchId, isActive: true },
  });
  if (!supplier) httpError(404, 'Supplier not found');

  const seen = new Set<string>();
  for (const item of data.items) {
    if (seen.has(item.productId)) httpError(400, 'Same product cannot appear twice — combine quantities');
    seen.add(item.productId);
    if (!Number.isInteger(item.returnedBoxes) || item.returnedBoxes < 0
      || !Number.isInteger(item.returnedUnits) || item.returnedUnits < 0) {
      httpError(400, 'Boxes and units must be whole numbers >= 0');
    }
    if (!Number.isFinite(item.unitCost) || item.unitCost < 0) {
      httpError(400, 'Unit cost must be zero or positive');
    }
  }

  const productIds = data.items.map((i) => i.productId);
  const products = await prisma.canteenProduct.findMany({
    where: { id: { in: productIds }, branchId, isActive: true },
  });
  if (products.length !== productIds.length) {
    httpError(400, 'One or more products are invalid or inactive');
  }
  const productMap = new Map(products.map((p) => [p.id, p]));

  const items = data.items.map((item) => {
    const product = productMap.get(item.productId)!;
    const upb = unitsPerBoxOf(product.unitsPerBox);
    const quantity = item.returnedBoxes * upb + item.returnedUnits;
    if (quantity <= 0) httpError(400, 'Return quantity must be greater than zero');
    const available = totalStockUnits(product.stockBoxes, product.stockUnits, product.unitsPerBox);
    if (available < quantity) {
      httpError(400, `Only ${available} units available for ${product.name}; cannot return ${quantity}`);
    }
    return {
      productId: item.productId,
      returnedBoxes: item.returnedBoxes,
      returnedUnits: item.returnedUnits,
      quantity,
      unitCost: item.unitCost,
      lineTotal: Math.round(quantity * item.unitCost * 100) / 100,
    };
  });
  const totalReturnAmount = Math.round(items.reduce((sum, i) => sum + i.lineTotal, 0) * 100) / 100;

  try {
    return await prisma.$transaction(async (tx) => {
      const reason = await resolveReturnReason(tx, branchId, data, createdById);

      let created;
      try {
        created = await tx.canteenSupplierReturn.create({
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
                returnedBoxes: i.returnedBoxes,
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

      // Single atomic stock deduction for the whole return.
      await applySaleStockDeltas(
        tx,
        branchId,
        items.map((i) => ({ productId: i.productId, quantity: i.quantity })),
      );

      // Lock supplier row, then apply payable -> credit overflow in one statement.
      const locked = await tx.$queryRaw<{ balanceOwedToSupplier: unknown }[]>`
        SELECT "balanceOwedToSupplier" FROM "canteen_suppliers"
        WHERE "id" = ${data.supplierId} AND "branchId" = ${branchId}
        FOR UPDATE
      `;
      if (!locked.length) httpError(404, 'Supplier not found');
      await tx.$queryRaw`
        UPDATE "canteen_suppliers"
        SET "balanceOwedToSupplier" = GREATEST(0, "balanceOwedToSupplier" - ${totalReturnAmount}),
            "balanceSupplierOwesUs" = "balanceSupplierOwesUs" + GREATEST(0, ${totalReturnAmount} - "balanceOwedToSupplier")
        WHERE "id" = ${data.supplierId} AND "branchId" = ${branchId}
      `;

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

// ─── Products ─────────────────────────────────────────────────────

export async function listProducts(branchId: string, activeOnly = false) {
  return prisma.canteenProduct.findMany({
    where: { branchId, ...(activeOnly ? { isActive: true } : {}) },
    include: { category: true, supplier: true },
    orderBy: [{ category: { name: 'asc' } }, { name: 'asc' }],
  });
}

export async function createProduct(
  branchId: string,
  data: {
    categoryId: string;
    supplierId?: string;
    name: string;
    unitPrice: number;
    boxPrice?: number;
    unitsPerBox?: number;
    stockBoxes?: number;
    stockUnits?: number;
    lowStockThreshold?: number;
  },
  createdById?: string,
) {
  const category = await prisma.canteenProductCategory.findFirst({
    where: { id: data.categoryId, branchId },
  });
  if (!category) httpError(400, 'Category not found in this branch');
  if (data.supplierId) {
    const supplier = await prisma.canteenSupplier.findFirst({
      where: { id: data.supplierId, branchId },
    });
    if (!supplier) httpError(400, 'Supplier not found in this branch');
  }

  const trimmed = normalizeName(data.name);
  if (!trimmed) httpError(400, 'name is required');
  if (data.unitPrice < 0) httpError(400, 'unitPrice must be zero or positive');
  if (data.boxPrice != null && data.boxPrice < 0) httpError(400, 'boxPrice must be zero or positive');
  if (data.unitsPerBox != null && data.unitsPerBox < 1) {
    httpError(400, 'unitsPerBox must be at least 1');
  }

  const existing = await prisma.canteenProduct.findFirst({
    where: { branchId, categoryId: data.categoryId, name: trimmed },
  });
  if (existing) {
    if (!existing.isActive) {
      return prisma.canteenProduct.update({
        where: { id: existing.id },
        data: {
          isActive: true,
          unitPrice: money(data.unitPrice),
          ...(data.boxPrice != null ? { boxPrice: money(data.boxPrice) } : {}),
          ...(data.unitsPerBox != null ? { unitsPerBox: data.unitsPerBox } : {}),
          lowStockThreshold: data.lowStockThreshold ?? existing.lowStockThreshold,
          supplierId: data.supplierId || null,
        },
        include: { category: true, supplier: true },
      });
    }
    httpError(409, `Product "${trimmed}" already exists in this category`);
  }

  try {
    const opening = normalizeStock(
      data.stockBoxes ?? 0,
      data.stockUnits ?? 0,
      data.unitsPerBox,
    );
    return await prisma.canteenProduct.create({
      data: {
        branchId,
        categoryId: data.categoryId,
        supplierId: data.supplierId || null,
        name: trimmed,
        unitPrice: money(data.unitPrice),
        boxPrice: data.boxPrice != null ? money(data.boxPrice) : null,
        unitsPerBox: data.unitsPerBox ?? null,
        stockBoxes: opening.stockBoxes,
        stockUnits: opening.stockUnits,
        lowStockThreshold: data.lowStockThreshold ?? 5,
        createdById,
      },
      include: { category: true, supplier: true },
    });
  } catch (err: any) {
    if (err?.code === 'P2002') httpError(409, `Product "${trimmed}" already exists in this category`);
    throw err;
  }
}

export async function updateProduct(
  branchId: string,
  id: string,
  data: {
    categoryId?: string;
    supplierId?: string | null;
    name?: string;
    unitPrice?: number;
    boxPrice?: number | null;
    unitsPerBox?: number | null;
    lowStockThreshold?: number;
    stockBoxes?: number;
    stockUnits?: number;
    isActive?: boolean;
  },
) {
  const product = await prisma.canteenProduct.findFirst({ where: { id, branchId } });
  if (!product) httpError(404, 'Product not found');

  let stockPatch: { stockBoxes: number; stockUnits: number } | undefined;
  if (data.stockBoxes !== undefined || data.stockUnits !== undefined) {
    try {
      stockPatch = normalizeStock(
        data.stockBoxes ?? product.stockBoxes,
        data.stockUnits ?? product.stockUnits,
        data.unitsPerBox ?? product.unitsPerBox,
      );
    } catch (err: any) {
      if (err?.status) throw err;
      throw err;
    }
  } else if (data.unitsPerBox !== undefined && data.unitsPerBox !== product.unitsPerBox) {
    stockPatch = normalizeStock(product.stockBoxes, product.stockUnits, data.unitsPerBox);
  }

  if (data.categoryId) {
    const category = await prisma.canteenProductCategory.findFirst({
      where: { id: data.categoryId, branchId },
    });
    if (!category) httpError(400, 'Category not found in this branch');
  }
  if (data.supplierId) {
    const supplier = await prisma.canteenSupplier.findFirst({
      where: { id: data.supplierId, branchId },
    });
    if (!supplier) httpError(400, 'Supplier not found in this branch');
  }

  const nextCategoryId = data.categoryId ?? product.categoryId;
  if (data.name !== undefined) {
    const trimmed = normalizeName(data.name);
    if (!trimmed) httpError(400, 'name is required');
    if (trimmed !== product.name || nextCategoryId !== product.categoryId) {
      const duplicate = await prisma.canteenProduct.findFirst({
        where: { branchId, categoryId: nextCategoryId, name: trimmed, NOT: { id } },
      });
      if (duplicate) httpError(409, `Product "${trimmed}" already exists in this category`);
    }
  } else if (data.categoryId && data.categoryId !== product.categoryId) {
    const duplicate = await prisma.canteenProduct.findFirst({
      where: { branchId, categoryId: data.categoryId, name: product.name, NOT: { id } },
    });
    if (duplicate) httpError(409, `Product "${product.name}" already exists in this category`);
  }

  try {
    return await prisma.canteenProduct.update({
      where: { id },
      data: {
        ...(data.categoryId !== undefined ? { categoryId: data.categoryId } : {}),
        ...(data.supplierId !== undefined ? { supplierId: data.supplierId } : {}),
        ...(data.name !== undefined ? { name: normalizeName(data.name) } : {}),
        ...(data.unitPrice !== undefined ? { unitPrice: money(data.unitPrice) } : {}),
        ...(data.boxPrice !== undefined ? { boxPrice: data.boxPrice == null ? null : money(data.boxPrice) } : {}),
        ...(data.unitsPerBox !== undefined ? { unitsPerBox: data.unitsPerBox } : {}),
        ...(data.lowStockThreshold !== undefined ? { lowStockThreshold: data.lowStockThreshold } : {}),
        ...(stockPatch ? { stockBoxes: stockPatch.stockBoxes, stockUnits: stockPatch.stockUnits } : {}),
        ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
      },
      include: { category: true, supplier: true },
    });
  } catch (err: any) {
    if (err?.code === 'P2002') {
      const label = data.name ? normalizeName(data.name) : product.name;
      httpError(409, `Product "${label}" already exists in this category`);
    }
    throw err;
  }
}

export async function deactivateProduct(branchId: string, id: string) {
  return updateProduct(branchId, id, { isActive: false });
}

// ─── Restock ──────────────────────────────────────────────────────

export async function createRestockPurchase(
  branchId: string,
  data: {
    supplierId: string;
    items: { productId: string; quantity: number; unitCost: number }[];
    note?: string;
    paidImmediately?: boolean;
  },
  createdById?: string,
) {
  if (!data.items.length) httpError(400, 'At least one line item is required');

  for (const item of data.items) {
    if (!item.productId?.trim()) httpError(400, 'Each line must have a product');
    if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
      httpError(400, 'Quantity must be a positive whole number');
    }
    if (!Number.isFinite(item.unitCost) || item.unitCost < 0) {
      httpError(400, 'Unit cost must be zero or positive');
    }
  }

  const supplier = await prisma.canteenSupplier.findFirst({
    where: { id: data.supplierId, branchId, isActive: true },
  });
  if (!supplier) httpError(404, 'Supplier not found');

  const productIds = data.items.map((i) => i.productId);
  const products = await prisma.canteenProduct.findMany({
    where: { id: { in: productIds }, branchId },
  });
  if (products.length !== productIds.length) httpError(400, 'One or more products not found in this branch');

  const totalCost = data.items.reduce((s, i) => s + i.quantity * i.unitCost, 0);

  return prisma.$transaction(async (tx) => {
    const purchase = await tx.canteenRestockPurchase.create({
      data: {
        branchId,
        supplierId: data.supplierId,
        totalCost: money(totalCost),
        note: data.note?.trim() || null,
        createdById,
        items: {
          create: data.items.map((i) => ({
            productId: i.productId,
            quantity: i.quantity,
            unitCost: money(i.unitCost),
          })),
        },
      },
      include: { items: true },
    });

    for (const item of data.items) {
      const product = await tx.canteenProduct.findFirst({ where: { id: item.productId, branchId } });
      if (!product) httpError(400, 'Product not found in this branch');
      let next: { stockBoxes: number; stockUnits: number };
      try {
        next = applyStockDelta(product.stockBoxes, product.stockUnits, item.quantity, product.unitsPerBox);
      } catch (err: any) {
        if (err?.status) throw err;
        throw err;
      }
      await tx.canteenProduct.update({
        where: { id: item.productId },
        data: next,
      });
    }

    await tx.canteenSupplier.update({
      where: { id: data.supplierId },
      data: {
        balanceOwedToSupplier: { increment: money(totalCost) },
      },
    });

    if (data.paidImmediately && totalCost > 0) {
      await tx.canteenSupplierPayment.create({
        data: {
          supplierId: data.supplierId,
          amount: money(totalCost),
          direction: CanteenSupplierPaymentDirection.WE_PAID_SUPPLIER,
          note: 'Paid on restock',
          createdById,
        },
      });
      await tx.canteenSupplier.update({
        where: { id: data.supplierId },
        data: { balanceOwedToSupplier: { decrement: money(totalCost) } },
      });
    }

    return purchase;
  });
}

export async function listRestockPurchases(branchId: string) {
  return prisma.canteenRestockPurchase.findMany({
    where: { branchId },
    include: { supplier: true, items: { include: { product: true } } },
    orderBy: { purchaseDate: 'desc' },
  });
}

// ─── Credit accounts ──────────────────────────────────────────────

export async function listAccounts(branchId: string) {
  return prisma.canteenAccount.findMany({
    where: { branchId, isActive: true },
    orderBy: { displayName: 'asc' },
  });
}

export async function getAccount(branchId: string, id: string) {
  const account = await prisma.canteenAccount.findFirst({
    where: { id, branchId },
    include: {
      student: { select: { id: true, name: true, rollNumber: true } },
      user: { select: { id: true, name: true, role: true } },
    },
  });
  if (!account) httpError(404, 'Account not found');
  return account;
}

export async function createAccount(
  branchId: string,
  data: { personType: CanteenPersonType; studentId?: string; userId?: string },
  createdById?: string,
) {
  const person = await assertBranchCreditPerson({
    branchId,
    personType: data.personType,
    studentId: data.studentId,
    userId: data.userId,
  });

  const existing = await prisma.canteenAccount.findFirst({
    where: {
      branchId,
      OR: [
        person.studentId ? { studentId: person.studentId } : {},
        person.userId ? { userId: person.userId } : {},
      ].filter((o) => Object.keys(o).length > 0),
    },
  });
  if (existing) return existing;

  return prisma.canteenAccount.create({
    data: {
      branchId,
      personType: data.personType,
      studentId: person.studentId,
      userId: person.userId,
      displayName: person.displayName,
      displayPhone: person.displayPhone,
      createdById,
    },
  });
}

export async function recordAccountPayment(
  branchId: string,
  accountId: string,
  data: { amountPaid: number; note?: string },
  createdById?: string,
) {
  if (data.amountPaid <= 0) httpError(400, 'Amount must be positive');

  return prisma.$transaction(async (tx) => {
    // Lock the account row inside the transaction to prevent concurrent lost updates.
    const locked = await tx.$queryRaw<{ runningBalance: unknown }[]>`
      SELECT "runningBalance" FROM "canteen_accounts"
      WHERE "id" = ${accountId} AND "branchId" = ${branchId}
      FOR UPDATE
    `;
    if (!locked.length) httpError(404, 'Account not found');

    const payment = await tx.canteenAccountPayment.create({
      data: {
        canteenAccountId: accountId,
        amountPaid: money(data.amountPaid),
        note: data.note?.trim() || null,
        createdById,
      },
    });

    // Atomic decrement — prevents concurrent payments from over-deducting.
    await tx.$queryRaw`
      UPDATE "canteen_accounts"
      SET "runningBalance" = GREATEST(0, "runningBalance" - ${data.amountPaid})
      WHERE "id" = ${accountId}
    `;

    return payment;
  });
}

export async function listAccountSales(branchId: string, accountId: string) {
  const account = await prisma.canteenAccount.findFirst({ where: { id: accountId, branchId } });
  if (!account) httpError(404, 'Account not found');
  return prisma.canteenSale.findMany({
    where: { branchId, canteenAccountId: accountId, paymentType: CanteenSalePaymentType.CREDIT },
    include: {
      items: { include: { product: true } },
      createdBy: { select: { id: true, name: true } },
    },
    orderBy: { soldAt: 'desc' },
  });
}

export async function listAccountPayments(branchId: string, accountId: string) {
  const account = await prisma.canteenAccount.findFirst({ where: { id: accountId, branchId } });
  if (!account) httpError(404, 'Account not found');
  return prisma.canteenAccountPayment.findMany({
    where: { canteenAccountId: accountId },
    include: { createdBy: { select: { id: true, name: true } } },
    orderBy: { paidAt: 'desc' },
  });
}

export async function getAccountDetail(branchId: string, accountId: string) {
  const account = await getAccount(branchId, accountId);
  const [sales, payments] = await Promise.all([
    listAccountSales(branchId, accountId),
    listAccountPayments(branchId, accountId),
  ]);
  const totalOrdered = sales.reduce((sum, s) => sum + Number(s.totalAmount), 0);
  const totalPaid = payments.reduce((sum, p) => sum + Number(p.amountPaid), 0);
  return {
    account,
    stats: {
      totalOrdered,
      totalPaid,
      remaining: Number(account.runningBalance),
      orderCount: sales.length,
      paymentCount: payments.length,
    },
    sales,
    payments,
  };
}

// ─── Credit person search (branch students / teachers / staff) ───

export async function searchCreditPersons(
  branchId: string,
  type: CanteenPersonType,
  q?: string,
  groupId?: string,
) {
  const term = q?.trim();

  if (type === CanteenPersonType.STUDENT) {
    const ayId = await activeAcademicYearId(branchId);
    if (!ayId) return [];
    return prisma.student.findMany({
      where: {
        academicYearId: ayId,
        isActive: true,
        status: 'ACTIVE',
        ...(groupId ? { groupId } : {}),
        ...(term
          ? {
              OR: [
                { name: { contains: term, mode: 'insensitive' } },
                { rollNumber: { contains: term, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      select: {
        id: true,
        name: true,
        rollNumber: true,
        phone: true,
        group: { select: { name: true, section: true } },
      },
      take: 50,
      orderBy: { name: 'asc' },
    });
  }

  if (type === CanteenPersonType.TEACHER) {
    return searchBranchTeachers(branchId, term);
  }

  const members = await prisma.branchMember.findMany({
    where: {
      branchId,
      isActive: true,
      role: { in: ['branch_admin', 'sub_admin', 'management', 'canteen_staff'] },
    },
    include: {
      user: {
        select: { id: true, name: true, phone: true, role: true, status: true },
      },
    },
    take: 50,
  });
  return members
    .filter((m) => m.user?.status === 'active' && m.user.role !== 'teacher')
    .filter((m) => !term || m.user!.name.toLowerCase().includes(term.toLowerCase()))
    .map((m) => ({ id: m.user!.id, name: m.user!.name, phone: m.user!.phone }));
}

export async function listCreditStudentClasses(branchId: string) {
  const ayId = await activeAcademicYearId(branchId);
  if (!ayId) return [];
  return prisma.group.findMany({
    where: { academicYearId: ayId, isActive: true },
    select: { id: true, name: true, section: true, displayOrder: true },
    orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
  });
}

// ─── Sales ────────────────────────────────────────────────────────

type SaleItemInput = { productId: string; quantity: number };

type DispatchSaleItemInput = SaleItemInput & {
  sentQty?: number;
  returnedQty?: number;
};

type PricedSaleItem = { productId: string; quantity: number; unitPrice: number };

type DispatchProduct = {
  id: string;
  name: string;
  unitPrice: Prisma.Decimal;
  stockBoxes: number;
  stockUnits: number;
  unitsPerBox: number | null;
};

type NormalizedDispatchLine = {
  productId: string;
  productName: string;
  sentQty: number;
  returnedQty: number;
  soldQty: number;
  unitPriceSnapshot: Prisma.Decimal;
};

function normalizeBusinessDate(value?: string): string {
  const date = (value || '').trim() || new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) httpError(400, 'date must be YYYY-MM-DD');
  dayRange(date); // rejects impossible dates such as 2026-02-31
  return date;
}

async function loadDispatchProducts(
  branchId: string,
  productIds: string[],
): Promise<Map<string, DispatchProduct>> {
  if (productIds.length === 0) return new Map();
  const products = await prisma.canteenProduct.findMany({
    where: { branchId, id: { in: productIds }, isActive: true },
  });
  if (products.length !== productIds.length) {
    httpError(400, 'One or more products are invalid or inactive');
  }
  return new Map(products.map((p) => [p.id, p as DispatchProduct]));
}

/**
 * Shared validation for Step 1 (draft) and Step 2 (settlement). Never touches
 * inventory — stock is deducted exactly once at settlement.
 */
function normalizeDispatchLines(
  raw: Array<{ productId: string; sentQty?: number; returnedQty?: number; quantity?: number }>,
  products: Map<string, DispatchProduct>,
  enforceSoldEqualsQuantity: boolean,
): NormalizedDispatchLine[] {
  return raw.map((line) => {
    const product = products.get(line.productId);
    if (!product) httpError(400, 'One or more products are invalid or inactive');
    // Legacy callers that only send `quantity` are treated as sent=quantity,
    // returned=0 so the existing POS contract keeps working.
    const sent = line.sentQty ?? line.quantity ?? 0;
    const returned = line.returnedQty ?? 0;
    if (!Number.isInteger(sent) || sent! < 0) {
      httpError(400, 'sentQty must be a whole number >= 0');
    }
    if (!Number.isInteger(returned) || returned < 0) {
      httpError(400, 'returnedQty must be a whole number >= 0');
    }
    if (returned > sent!) {
      httpError(400, 'returnedQty cannot exceed sentQty');
    }
    const onHand = totalStockUnits(product.stockBoxes, product.stockUnits, product.unitsPerBox);
    if (sent! > onHand) {
      httpError(400, `Sent quantity exceeds available stock for ${product.name}`);
    }
    const soldQty = sent! - returned;
    if (enforceSoldEqualsQuantity && line.quantity !== soldQty) {
      httpError(400, 'quantity must equal sentQty - returnedQty');
    }
    return {
      productId: product.id,
      productName: product.name,
      sentQty: sent!,
      returnedQty: returned,
      soldQty,
      unitPriceSnapshot: product.unitPrice,
    };
  });
}

/** GET/PUT Step 1 — fetch (or create) the branch's DRAFT dispatch for a day. */
export async function getDailyDispatch(branchId: string, dateStr?: string) {
  const businessDate = normalizeBusinessDate(dateStr);
  const existing = await prisma.canteenDailyDispatch.findFirst({
    where: { branchId, businessDate, status: CanteenDailyDispatchStatus.DRAFT },
    include: { items: { include: { product: true } } },
    orderBy: { createdAt: 'desc' },
  });
  if (existing) return existing;
  return prisma.canteenDailyDispatch.create({
    data: { branchId, businessDate, status: CanteenDailyDispatchStatus.DRAFT },
    include: { items: { include: { product: true } } },
  });
}

/**
 * PUT Step 1 — persist Sent / Returned / Sold without any stock mutation.
 */
export async function saveDailyDispatch(
  branchId: string,
  data: { date?: string; items: Array<{ productId: string; sentQty: number; returnedQty?: number }> },
  createdById?: string,
) {
  const businessDate = normalizeBusinessDate(data.date);
  const rawLines = Array.isArray(data.items) ? data.items : [];
  const productIds = [...new Set(rawLines.map((l) => l.productId))];
  const products = await loadDispatchProducts(branchId, productIds);
  const lines = normalizeDispatchLines(rawLines, products, false);

  return prisma.$transaction(async (tx) => {
    let dispatch = await tx.canteenDailyDispatch.findFirst({
      where: { branchId, businessDate, status: CanteenDailyDispatchStatus.DRAFT },
    });
    if (!dispatch) {
      dispatch = await tx.canteenDailyDispatch.create({
        data: { branchId, businessDate, status: CanteenDailyDispatchStatus.DRAFT, createdById },
      });
    }
    if (!dispatch) httpError(500, 'Failed to create daily dispatch');
    await tx.canteenDailyDispatchItem.deleteMany({ where: { dispatchId: dispatch.id } });
    if (lines.length) {
      await tx.canteenDailyDispatchItem.createMany({
        data: lines.map((line) => ({
          dispatchId: dispatch.id,
          productId: line.productId,
          sentQty: line.sentQty,
          returnedQty: line.returnedQty,
          soldQty: line.soldQty,
          unitPriceSnapshot: line.unitPriceSnapshot,
        })),
      });
    }
    return tx.canteenDailyDispatch.findUnique({
      where: { id: dispatch.id },
      include: { items: { include: { product: true } } },
    });
  });
}

export async function findSettledDispatchByIdempotencyKey(branchId: string, key: string) {
  const dispatch = await prisma.canteenDailyDispatch.findUnique({
    where: { idempotencyKey: key },
    include: { items: { include: { product: true } } },
  });
  if (!dispatch || dispatch.branchId !== branchId) return null;
  return dispatch.status === CanteenDailyDispatchStatus.SETTLED ? dispatch : null;
}

/** Finalize the dispatch inside the sale transaction; claims the idempotency key. */
async function finalizeDailyDispatch(
  tx: any,
  branchId: string,
  data: {
    businessDate: string;
    dispatchId?: string;
    idempotencyKey?: string;
    cashAmount: number;
    creditAmount: number;
    lossAmount: number;
    totalSalesAmount: number;
    lines: NormalizedDispatchLine[];
  },
  createdById?: string,
) {
  // A date may be settled more than once (backdated / repeat entries).
  // Accumulate money and per-product quantities into the single SETTLED row
  // for that business date instead of replacing it or creating a duplicate.
  const existingSettled = await tx.canteenDailyDispatch.findFirst({
    where: { branchId, businessDate: data.businessDate, status: CanteenDailyDispatchStatus.SETTLED },
  });
  if (existingSettled?.status === CanteenDailyDispatchStatus.SETTLED) {
    const existingItems = (await tx.canteenDailyDispatchItem.findMany({
      where: { dispatchId: existingSettled.id },
    })) || [];
    const merged = new Map<string, {
      productId: string;
      sentQty: number;
      returnedQty: number;
      soldQty: number;
      unitPriceSnapshot: Prisma.Decimal | number;
    }>();
    for (const item of existingItems) {
      merged.set(item.productId, {
        productId: item.productId,
        sentQty: item.sentQty,
        returnedQty: item.returnedQty,
        soldQty: item.soldQty,
        unitPriceSnapshot: item.unitPriceSnapshot,
      });
    }
    for (const line of data.lines) {
      const prev = merged.get(line.productId);
      merged.set(line.productId, {
        productId: line.productId,
        sentQty: (prev?.sentQty ?? 0) + line.sentQty,
        returnedQty: (prev?.returnedQty ?? 0) + line.returnedQty,
        soldQty: (prev?.soldQty ?? 0) + line.soldQty,
        unitPriceSnapshot: line.unitPriceSnapshot,
      });
    }

    const settled = await tx.canteenDailyDispatch.update({
      where: { id: existingSettled.id },
      data: {
        cashAmount: money(Number(existingSettled.cashAmount) + data.cashAmount),
        creditAmount: money(Number(existingSettled.creditAmount) + data.creditAmount),
        lossAmount: money(Number(existingSettled.lossAmount) + data.lossAmount),
        totalSalesAmount: money(Number(existingSettled.totalSalesAmount) + data.totalSalesAmount),
        settledAt: new Date(),
      },
    });
    await tx.canteenDailyDispatchItem.deleteMany({ where: { dispatchId: existingSettled.id } });
    if (merged.size) {
      await tx.canteenDailyDispatchItem.createMany({
        data: Array.from(merged.values()).map((row) => ({
          dispatchId: existingSettled.id,
          productId: row.productId,
          sentQty: row.sentQty,
          returnedQty: row.returnedQty,
          soldQty: row.soldQty,
          unitPriceSnapshot: row.unitPriceSnapshot,
        })),
      });
    }
    return settled;
  }

  let dispatch = data.dispatchId
    ? await tx.canteenDailyDispatch.findFirst({ where: { id: data.dispatchId, branchId } })
    : await tx.canteenDailyDispatch.findFirst({
        where: { branchId, businessDate: data.businessDate, status: CanteenDailyDispatchStatus.DRAFT },
      });
  if (!dispatch) {
    dispatch = await tx.canteenDailyDispatch.create({
      data: {
        branchId,
        businessDate: data.businessDate,
        status: CanteenDailyDispatchStatus.DRAFT,
        createdById,
      },
    });
  }
  if (!dispatch) httpError(500, 'Failed to create daily dispatch');

  const settled = await tx.canteenDailyDispatch.update({
    where: { id: dispatch.id },
    data: {
      status: CanteenDailyDispatchStatus.SETTLED,
      settledAt: new Date(),
      cashAmount: money(data.cashAmount),
      creditAmount: money(data.creditAmount),
      lossAmount: money(data.lossAmount),
      totalSalesAmount: money(data.totalSalesAmount),
      idempotencyKey: data.idempotencyKey || null,
    },
  });
  await tx.canteenDailyDispatchItem.deleteMany({ where: { dispatchId: dispatch.id } });
  if (data.lines.length) {
    await tx.canteenDailyDispatchItem.createMany({
      data: data.lines.map((line) => ({
        dispatchId: dispatch.id,
        productId: line.productId,
        sentQty: line.sentQty,
        returnedQty: line.returnedQty,
        soldQty: line.soldQty,
        unitPriceSnapshot: line.unitPriceSnapshot,
      })),
    });
  }
  return settled;
}

/** Allocate whole units to cash first (in line order), remainder to credit. */
export function splitSaleItemsByCashAmount(
  items: PricedSaleItem[],
  cashAmount: number,
): { cashItems: SaleItemInput[]; creditItems: SaleItemInput[] } {
  const { taken, remainder } = splitPricedItemsByAmount(items, cashAmount);
  return { cashItems: taken, creditItems: pricedItemsToSaleInputs(remainder) };
}

function pricedItemsToSaleInputs(items: PricedSaleItem[]): SaleItemInput[] {
  const out: SaleItemInput[] = [];
  for (const line of items) {
    const existing = out.find((i) => i.productId === line.productId);
    if (existing) existing.quantity += line.quantity;
    else out.push({ productId: line.productId, quantity: line.quantity });
  }
  return out;
}

/** Take units worth up to `amount` from the front of the list; return taken + leftover pool. */
export function splitPricedItemsByAmount(
  items: PricedSaleItem[],
  amount: number,
): { taken: SaleItemInput[]; remainder: PricedSaleItem[] } {
  let budget = Math.round(amount * 100) / 100;
  const taken: SaleItemInput[] = [];
  const remainder: PricedSaleItem[] = [];

  const pushTaken = (productId: string, qty: number) => {
    const existing = taken.find((i) => i.productId === productId);
    if (existing) existing.quantity += qty;
    else taken.push({ productId, quantity: qty });
  };

  for (const line of items) {
    let qtyLeft = line.quantity;
    while (qtyLeft > 0 && budget >= line.unitPrice - 0.005) {
      pushTaken(line.productId, 1);
      budget = Math.round((budget - line.unitPrice) * 100) / 100;
      qtyLeft -= 1;
    }
    if (qtyLeft > 0) {
      remainder.push({ productId: line.productId, quantity: qtyLeft, unitPrice: line.unitPrice });
    }
  }

  return { taken, remainder };
}

function pricedItemsFromSaleInputs(
  items: SaleItemInput[],
  productMap: Map<string, { unitPrice: Prisma.Decimal }>,
): PricedSaleItem[] {
  return items.map((item) => ({
    productId: item.productId,
    quantity: item.quantity,
    unitPrice: Number(productMap.get(item.productId)!.unitPrice),
  }));
}

async function resolveCreditAccountId(
  tx: any,
  branchId: string,
  creditAmount: number,
  data: {
    accountId?: string;
    personType?: CanteenPersonType;
    studentId?: string;
    userId?: string;
  },
  createdById?: string,
) {
  if (creditAmount <= 0) return null;

  if (data.accountId) {
    const account = await tx.canteenAccount.findFirst({
      where: { id: data.accountId, branchId, isActive: true },
    });
    if (!account) httpError(404, 'Credit account not found');
    await tx.canteenAccount.update({
      where: { id: account.id },
      data: { runningBalance: { increment: money(creditAmount) } },
    });
    return account.id;
  }

  if (!data.personType) httpError(400, 'personType is required for credit portion');
  const person = await assertBranchCreditPerson({
    branchId,
    personType: data.personType,
    studentId: data.studentId,
    userId: data.userId,
  });

  let account = await tx.canteenAccount.findFirst({
    where: {
      branchId,
      OR: [
        person.studentId ? { studentId: person.studentId } : {},
        person.userId ? { userId: person.userId } : {},
      ].filter((o) => Object.keys(o).length > 0),
    },
  });

  if (!account) {
    account = await tx.canteenAccount.create({
      data: {
        branchId,
        personType: data.personType,
        studentId: person.studentId,
        userId: person.userId,
        displayName: person.displayName,
        displayPhone: person.displayPhone,
        runningBalance: money(creditAmount),
        createdById,
      },
    });
  } else {
    await tx.canteenAccount.update({
      where: { id: account.id },
      data: { runningBalance: { increment: money(creditAmount) } },
    });
  }

  return account.id;
}

async function applySaleStockDeltas(
  tx: any,
  branchId: string,
  items: SaleItemInput[],
) {
  for (const item of aggregateSaleItemQuantities(items)) {
    // Atomic conditional decrement: lock row + check + update in one SQL statement.
    // Prevents concurrent sales from overselling the same product.
    const upbResult = await tx.$queryRaw<{ unitsPerBox: number }[]>`
      SELECT "unitsPerBox" FROM "canteen_products"
      WHERE "id" = ${item.productId} AND "branchId" = ${branchId} AND "isActive" = true
      FOR UPDATE
    `;
    if (!upbResult.length) httpError(400, 'Product not found in this branch');
    const upb = Math.max(1, Number(upbResult[0].unitsPerBox || 1));
    const qty = item.quantity;

    // Total-based decrement + re-normalization into boxes/units in a single
    // statement. The old two-step (loose units first, then break boxes) credited
    // back only `upb - qty` when breaking a box instead of
    // `ceil(qty/upb) * upb - qty`, losing (ceil(qty/upb)-1)*upb units per sale
    // and driving stockUnits/stockBoxes negative whenever qty > unitsPerBox.
    // The total guard also covers the upb<=1 case (stock folded into stockBoxes
    // by normalizeStock), which the old stockUnits-only branch never matched.
    const dec = await tx.$queryRaw<{ id: string }[]>`
      UPDATE "canteen_products"
      SET "stockBoxes" = (("stockBoxes" * ${upb} + "stockUnits" - ${qty}) / ${upb}),
          "stockUnits" = (("stockBoxes" * ${upb} + "stockUnits" - ${qty}) % ${upb})
      WHERE "id" = ${item.productId}
        AND ("stockBoxes" * ${upb} + "stockUnits") >= ${qty}
      RETURNING "id"
    `;
    if (!dec.length) httpError(400, 'Insufficient stock');
  }
}

async function createSaleRecord(
  tx: any,
  branchId: string,
  data: {
    paymentType: CanteenSalePaymentType;
    lineItems: { productId: string; quantity: number; unitPriceAtSale: Prisma.Decimal }[];
    totalAmount: number;
    canteenAccountId: string | null;
    soldAt?: Date;
  },
  createdById?: string,
) {
  return tx.canteenSale.create({
    data: {
      branchId,
      canteenAccountId: data.canteenAccountId,
      paymentType: data.paymentType,
      totalAmount: money(data.totalAmount),
      ...(data.soldAt ? { soldAt: data.soldAt } : {}),
      createdById,
      items: {
        create: data.lineItems.map((li) => ({
          productId: li.productId,
          quantity: li.quantity,
          unitPriceAtSale: li.unitPriceAtSale,
        })),
      },
    },
    include: { items: { include: { product: true } }, account: true },
  });
}

function lineItemsTotal(
  lineItems: { quantity: number; unitPriceAtSale: Prisma.Decimal }[],
) {
  return lineItems.reduce((sum, li) => sum + Number(li.unitPriceAtSale) * li.quantity, 0);
}

function buildPricedLineItems(
  items: SaleItemInput[],
  productMap: Map<string, { id: string; name: string; unitPrice: Prisma.Decimal; stockBoxes: number; stockUnits: number; unitsPerBox: number | null }>,
) {
  const lineItems: { productId: string; quantity: number; unitPriceAtSale: Prisma.Decimal }[] = [];
  for (const item of items) {
    if (item.quantity <= 0) httpError(400, 'Quantity must be positive');
    const product = productMap.get(item.productId)!;
    const onHand = totalStockUnits(product.stockBoxes, product.stockUnits, product.unitsPerBox);
    if (onHand < item.quantity) {
      httpError(400, `Insufficient stock for ${product.name}`);
    }
    lineItems.push({
      productId: item.productId,
      quantity: item.quantity,
      unitPriceAtSale: product.unitPrice,
    });
  }
  return lineItems;
}

type CreditAllocationInput = {
  personType: CanteenPersonType;
  amount: number;
  studentId?: string;
  userId?: string;
  accountId?: string;
};

export async function createSaleWithPaymentSplit(
  branchId: string,
  data: {
    items: DispatchSaleItemInput[];
    cashAmount: number;
    creditAmount: number;
    lossAmount?: number;
    businessDate?: string;
    dispatchId?: string;
    idempotencyKey?: string;
    accountId?: string;
    personType?: CanteenPersonType;
    studentId?: string;
    userId?: string;
    creditAllocations?: CreditAllocationInput[];
  },
  createdById?: string,
) {
  const idempotencyKey = data.idempotencyKey?.trim() || undefined;
  if (idempotencyKey) {
    const settled = await findSettledDispatchByIdempotencyKey(branchId, idempotencyKey);
    if (settled) {
      return Object.assign([], { replayed: true, dispatch: settled }) as any;
    }
  }

  if (!data.items.length) httpError(400, 'At least one item is required');
  const cashAmount = data.cashAmount;
  const creditAmount = data.creditAmount;
  const lossAmount = data.lossAmount ?? 0;
  if (!Number.isFinite(cashAmount) || !Number.isFinite(creditAmount) || !Number.isFinite(lossAmount)
    || cashAmount < 0 || creditAmount < 0 || lossAmount < 0) {
    httpError(400, 'Cash, credit and loss amounts must be zero or positive');
  }
  if (cashAmount === 0 && creditAmount === 0 && lossAmount === 0) {
    httpError(400, 'Enter cash, credit and/or loss amount');
  }

  const businessDate = normalizeBusinessDate(data.businessDate);
  const soldAt = soldAtForBusinessDate(businessDate);
  const productIds = [...new Set(data.items.map((i) => i.productId))];
  const products = await loadDispatchProducts(branchId, productIds);
  const lines = normalizeDispatchLines(data.items, products, true);
  const productMap = products as Map<string, any>;
  const soldItems: SaleItemInput[] = lines
    .filter((line) => line.soldQty > 0)
    .map((line) => ({ productId: line.productId, quantity: line.soldQty }));

  const allLineItems = buildPricedLineItems(soldItems, productMap);
  const itemsTotal = lineItemsTotal(allLineItems);
  const paymentTotal = Math.round((cashAmount + creditAmount + lossAmount) * 100) / 100;

  if (Math.abs(itemsTotal - paymentTotal) > 0.02) {
    httpError(400, `Cash + credit + loss (${paymentTotal}) must equal products total (${itemsTotal})`);
  }

  const allocations = data.creditAllocations?.filter((a) => a.amount > 0) ?? [];
  if (creditAmount > 0) {
    if (allocations.length > 0) {
      const allocTotal = allocations.reduce((sum, a) => sum + a.amount, 0);
      if (Math.abs(allocTotal - creditAmount) > 0.02) {
        httpError(400, `Credit allocations (${allocTotal}) must equal total credit (${creditAmount})`);
      }
    } else if (!data.accountId && !data.personType) {
      httpError(400, 'Credit allocations or account/person is required for credit portion');
    }
  }

  const pricedItems = allLineItems.map((li) => ({
    productId: li.productId,
    quantity: li.quantity,
    unitPrice: Number(li.unitPriceAtSale),
  }));
  const { cashItems, creditItems } = splitSaleItemsByCashAmount(pricedItems, cashAmount);
  const cashLineItems = cashItems.length ? buildPricedLineItems(cashItems, productMap) : [];
  const creditLineItems = creditItems.length ? buildPricedLineItems(creditItems, productMap) : [];

  // Entered money is authoritative; whole units are attributed best-effort so
  // every sold unit lands on exactly one cash/credit record. Stock is deducted
  // ONCE at the end from `soldItems` (sent - returned), never in Step 1.

  try {
    return await prisma.$transaction(async (tx) => {
      // Claim the idempotency key before any writes so a race rolls back cleanly.
      try {
        await finalizeDailyDispatch(tx, branchId, {
          businessDate,
          dispatchId: data.dispatchId,
          idempotencyKey,
          cashAmount,
          creditAmount,
          lossAmount,
          totalSalesAmount: paymentTotal,
          lines,
        }, createdById);
      } catch (err: any) {
        if (err?.code === 'P2002' && String(err?.meta?.target || '').includes('idempotencyKey') && idempotencyKey) {
          throw Object.assign(new Error('Duplicate idempotencyKey'), { replayConflict: true });
        }
        throw err;
      }

      const sales: any[] = [];

      if (cashAmount > 0 || cashLineItems.length > 0) {
        sales.push(await createSaleRecord(tx, branchId, {
          paymentType: CanteenSalePaymentType.CASH,
          lineItems: cashLineItems,
          totalAmount: cashAmount,
          canteenAccountId: null,
          soldAt,
        }, createdById));
      }

      if (creditAmount > 0) {
        let creditPool = pricedItemsFromSaleInputs(creditItems, productMap);

        if (allocations.length > 0 && creditAmount > 0) {
          for (let i = 0; i < allocations.length; i++) {
            const allocation = allocations[i];
            let taken: SaleItemInput[];
            if (i === allocations.length - 1) {
              taken = pricedItemsToSaleInputs(creditPool);
              creditPool = [];
            } else {
              const split = splitPricedItemsByAmount(creditPool, allocation.amount);
              taken = split.taken;
              creditPool = split.remainder;
            }
            const takenLineItems = taken.length ? buildPricedLineItems(taken, productMap) : [];
            const accountId = await resolveCreditAccountId(
              tx,
              branchId,
              allocation.amount,
              allocation,
              createdById,
            );
            sales.push(await createSaleRecord(tx, branchId, {
              paymentType: CanteenSalePaymentType.CREDIT,
              lineItems: takenLineItems,
              totalAmount: allocation.amount,
              canteenAccountId: accountId,
              soldAt,
            }, createdById));
          }
        } else {
          const accountId = await resolveCreditAccountId(
            tx,
            branchId,
            creditAmount,
            data,
            createdById,
          );
          sales.push(await createSaleRecord(tx, branchId, {
            paymentType: CanteenSalePaymentType.CREDIT,
            lineItems: creditLineItems,
            totalAmount: creditAmount,
            canteenAccountId: accountId,
            soldAt,
          }, createdById));
        }
      }

      if (lossAmount > 0) {
        sales.push(await createSaleRecord(tx, branchId, {
          paymentType: CanteenSalePaymentType.LOSS,
          lineItems: allLineItems,
          totalAmount: lossAmount,
          canteenAccountId: null,
          soldAt,
        }, createdById));
      }

      // Single inventory deduction: ONLY soldQty, exactly once, never in Step 1.
      if (soldItems.length) await applySaleStockDeltas(tx, branchId, soldItems);

      return sales;
    });
  } catch (err: any) {
    if (err?.replayConflict && idempotencyKey) {
      const settled = await findSettledDispatchByIdempotencyKey(branchId, idempotencyKey);
      if (settled) return Object.assign([], { replayed: true, dispatch: settled }) as any;
    }
    throw err;
  }
}

export async function createSale(
  branchId: string,
  data: {
    paymentType: CanteenSalePaymentType;
    items: SaleItemInput[];
    accountId?: string;
    personType?: CanteenPersonType;
    studentId?: string;
    userId?: string;
  },
  createdById?: string,
) {
  if (!data.items.length) httpError(400, 'At least one item is required');

  const productIds = [...new Set(data.items.map((i) => i.productId))];
  const products = await prisma.canteenProduct.findMany({
    where: {
      branchId,
      id: { in: productIds },
      isActive: true,
    },
  });
  if (products.length !== productIds.length) {
    httpError(400, 'One or more products are invalid or inactive');
  }

  const productMap = new Map(products.map((p) => [p.id, p]));
  let totalAmount = 0;
  const lineItems: { productId: string; quantity: number; unitPriceAtSale: Prisma.Decimal }[] = [];

  for (const item of data.items) {
    if (item.quantity <= 0) httpError(400, 'Quantity must be positive');
    const product = productMap.get(item.productId)!;
    const onHand = totalStockUnits(product.stockBoxes, product.stockUnits, product.unitsPerBox);
    if (onHand < item.quantity) {
      httpError(400, `Insufficient stock for ${product.name}`);
    }
    const unitPrice = product.unitPrice;
    totalAmount += Number(unitPrice) * item.quantity;
    lineItems.push({
      productId: item.productId,
      quantity: item.quantity,
      unitPriceAtSale: unitPrice,
    });
  }

  return prisma.$transaction(async (tx) => {
    let canteenAccountId: string | null = null;

    if (data.paymentType === CanteenSalePaymentType.CREDIT) {
      if (data.accountId) {
        const account = await tx.canteenAccount.findFirst({
          where: { id: data.accountId, branchId, isActive: true },
        });
        if (!account) httpError(404, 'Credit account not found');
        canteenAccountId = account.id;
        await tx.canteenAccount.update({
          where: { id: account.id },
          data: { runningBalance: { increment: money(totalAmount) } },
        });
      } else {
        if (!data.personType) httpError(400, 'personType is required for new credit sale');
        const person = await assertBranchCreditPerson({
          branchId,
          personType: data.personType,
          studentId: data.studentId,
          userId: data.userId,
        });
        let account = await tx.canteenAccount.findFirst({
          where: {
            branchId,
            OR: [
              person.studentId ? { studentId: person.studentId } : {},
              person.userId ? { userId: person.userId } : {},
            ].filter((o) => Object.keys(o).length > 0),
          },
        });
        if (!account) {
          account = await tx.canteenAccount.create({
            data: {
              branchId,
              personType: data.personType,
              studentId: person.studentId,
              userId: person.userId,
              displayName: person.displayName,
              displayPhone: person.displayPhone,
              runningBalance: money(totalAmount),
              createdById,
            },
          });
        } else {
          await tx.canteenAccount.update({
            where: { id: account.id },
            data: { runningBalance: { increment: money(totalAmount) } },
          });
        }
        canteenAccountId = account.id;
      }
    }

    const sale = await tx.canteenSale.create({
      data: {
        branchId,
        canteenAccountId,
        paymentType: data.paymentType,
        totalAmount: money(totalAmount),
        createdById,
        items: {
          create: lineItems.map((li) => ({
            productId: li.productId,
            quantity: li.quantity,
            unitPriceAtSale: li.unitPriceAtSale,
          })),
        },
      },
      include: { items: { include: { product: true } }, account: true },
    });

    await applySaleStockDeltas(tx, branchId, data.items);

    return sale;
  });
}

export async function listSales(branchId: string, dateStr?: string) {
  const where: Prisma.CanteenSaleWhereInput = { branchId };
  if (dateStr) {
    const { start, end } = dayRange(dateStr);
    where.soldAt = { gte: start, lt: end };
  }
  return prisma.canteenSale.findMany({
    where,
    include: {
      items: { include: { product: true } },
      account: true,
      createdBy: { select: { id: true, name: true } },
    },
    orderBy: { soldAt: 'desc' },
  });
}

type DailySummaryRow = {
  productId: string;
  productName: string;
  sentQty: number | null;
  returnedQty: number | null;
  soldQty: number;
  revenue: number;
};

export async function getDailySummary(branchId: string, dateStr: string) {
  const { start, end } = dayRange(dateStr);
  const [sales, dispatches] = await Promise.all([
    prisma.canteenSale.findMany({
      where: { branchId, soldAt: { gte: start, lt: end } },
      include: { items: { include: { product: true } } },
    }),
    prisma.canteenDailyDispatch.findMany({
      where: {
        branchId,
        businessDate: dateStr,
        status: CanteenDailyDispatchStatus.SETTLED,
      },
      include: { items: { include: { product: true } } },
    }),
  ]);

  const round2 = (n: number) => Math.round(n * 100) / 100;
  let cashTotal = 0;
  let creditTotal = 0;
  let lossTotal = 0;

  // Revenue comes from sale lines; LOSS rows carry product context but are
  // never counted as sold units (that would double-report quantities).
  const saleRows = new Map<string, { productName: string; revenue: number; saleQty: number }>();
  for (const sale of sales) {
    const amount = Number(sale.totalAmount);
    if (sale.paymentType === CanteenSalePaymentType.CASH) cashTotal += amount;
    else if (sale.paymentType === CanteenSalePaymentType.LOSS) lossTotal += amount;
    else creditTotal += amount;

    if (sale.paymentType === CanteenSalePaymentType.LOSS) continue;
    for (const item of sale.items) {
      const prev = saleRows.get(item.productId) ?? {
        productName: item.product?.name ?? item.productId,
        revenue: 0,
        saleQty: 0,
      };
      prev.revenue += Number(item.unitPriceAtSale) * item.quantity;
      prev.saleQty += item.quantity;
      saleRows.set(item.productId, prev);
    }
  }

  // Sent/Returned/Sold come only from settled dispatches for this business date.
  const dispatchRows = new Map<string, {
    productName: string;
    sentQty: number;
    returnedQty: number;
    soldQty: number;
  }>();
  const dispatchTotals = { sentQty: 0, returnedQty: 0, soldQty: 0, hasDispatchData: false };
  for (const dispatch of dispatches || []) {
    dispatchTotals.hasDispatchData = true;
    for (const item of dispatch.items) {
      const prev = dispatchRows.get(item.productId) ?? {
        productName: item.product?.name ?? item.productId,
        sentQty: 0,
        returnedQty: 0,
        soldQty: 0,
      };
      prev.sentQty += item.sentQty;
      prev.returnedQty += item.returnedQty;
      prev.soldQty += item.soldQty;
      dispatchRows.set(item.productId, prev);
      dispatchTotals.sentQty += item.sentQty;
      dispatchTotals.returnedQty += item.returnedQty;
      dispatchTotals.soldQty += item.soldQty;
    }
  }

  // Union of both sources. Dispatch stats win when present; legacy sale-only
  // days expose null sent/returned but still report soldQty from sale lines.
  const breakdown = new Map<string, DailySummaryRow>();
  for (const [productId, row] of saleRows) {
    breakdown.set(productId, {
      productId,
      productName: row.productName,
      sentQty: null,
      returnedQty: null,
      soldQty: row.saleQty,
      revenue: round2(row.revenue),
    });
  }
  for (const [productId, row] of dispatchRows) {
    const existing = breakdown.get(productId);
    breakdown.set(productId, {
      productId,
      productName: row.productName || existing?.productName || productId,
      sentQty: row.sentQty,
      returnedQty: row.returnedQty,
      soldQty: row.soldQty,
      revenue: existing?.revenue ?? 0,
    });
  }

  return {
    date: dateStr,
    totalSales: round2(cashTotal + creditTotal + lossTotal),
    cashTotal: round2(cashTotal),
    creditTotal: round2(creditTotal),
    lossTotal: round2(lossTotal),
    saleCount: sales.length,
    dispatchTotals,
    itemsSoldBreakdown: Array.from(breakdown.values()).sort(
      (a, b) => b.revenue - a.revenue || b.soldQty - a.soldQty,
    ),
  };
}

/** Rolling totals for the N days ending today (inclusive), same money rules as the daily summary. */
export async function getRangeSummary(branchId: string, days: number) {
  const count = Number.isFinite(days) && days > 0 ? Math.min(Math.floor(days), 365) : 30;
  const toDate = new Date().toISOString().slice(0, 10);
  const { end } = dayRange(toDate);
  const from = new Date(end);
  from.setUTCDate(from.getUTCDate() - count);

  const sales = await prisma.canteenSale.findMany({
    where: { branchId, soldAt: { gte: from, lt: end } },
    select: { totalAmount: true, paymentType: true },
  });

  const round2 = (n: number) => Math.round(n * 100) / 100;
  let cashTotal = 0;
  let creditTotal = 0;
  let lossTotal = 0;
  for (const sale of sales) {
    const amount = Number(sale.totalAmount);
    if (sale.paymentType === CanteenSalePaymentType.CASH) cashTotal += amount;
    else if (sale.paymentType === CanteenSalePaymentType.LOSS) lossTotal += amount;
    else creditTotal += amount;
  }

  return {
    days: count,
    fromDate: from.toISOString().slice(0, 10),
    toDate,
    totalSales: round2(cashTotal + creditTotal + lossTotal),
    cashTotal: round2(cashTotal),
    creditTotal: round2(creditTotal),
    lossTotal: round2(lossTotal),
    saleCount: sales.length,
  };
}
