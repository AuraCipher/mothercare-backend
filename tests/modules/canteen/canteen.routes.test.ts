jest.mock('bcryptjs', () => ({
  hash: jest.fn().mockResolvedValue('$2a$12$mocked_hash'),
  compare: jest.fn().mockResolvedValue(true),
}));

import { prismaMock } from '../../mocks/prisma';
import request from 'supertest';
import app from '../../../src/app';
import { generateTestToken, getAuthHeader } from '../../helpers/auth';

const branchId = 'branch-1';
const adminToken = getAuthHeader(generateTestToken('admin-1', 'super_admin'));
const staffToken = getAuthHeader(
  generateTestToken('staff-1', 'management', { branchIds: [branchId] } as any),
);

function mockCanteenStaffMembership() {
  prismaMock.branchMember.findUnique.mockResolvedValue({
    id: 'bm-1',
    branchId,
    userId: 'staff-1',
    role: 'canteen_staff',
    isActive: true,
  } as any);
}

function mockCanteenAdminMembership() {
  prismaMock.branchMember.findUnique.mockResolvedValue({
    id: 'bm-2',
    branchId,
    userId: 'mgr-1',
    role: 'management',
    isActive: true,
  } as any);
}

describe('Canteen routes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (fn: any) => fn(prismaMock));
    prismaMock.canteenDailyDispatch.findFirst.mockResolvedValue({
      id: 'dispatch-1', branchId, businessDate: '2026-07-05', status: 'DRAFT', items: [],
    } as any);
    prismaMock.canteenDailyDispatch.findUnique.mockResolvedValue({
      id: 'dispatch-1', branchId, businessDate: '2026-07-05', status: 'DRAFT', items: [],
    } as any);
    prismaMock.canteenDailyDispatch.findMany.mockResolvedValue([]);
    prismaMock.canteenDailyDispatch.create.mockResolvedValue({
      id: 'dispatch-1', branchId, businessDate: '2026-07-05', status: 'DRAFT', items: [],
    } as any);
    prismaMock.canteenDailyDispatch.update.mockResolvedValue({
      id: 'dispatch-1', branchId, businessDate: '2026-07-05', status: 'SETTLED', items: [],
    } as any);
    prismaMock.canteenDailyDispatchItem.deleteMany.mockResolvedValue({ count: 0 } as any);
    prismaMock.canteenDailyDispatchItem.createMany.mockResolvedValue({ count: 0 } as any);
    (prismaMock.canteenSupplierReturn.groupBy as jest.Mock).mockResolvedValue([]);
    prismaMock.canteenSupplierReturn.findMany.mockResolvedValue([]);
    prismaMock.canteenSupplierReturn.findUnique.mockResolvedValue(null);
    prismaMock.canteenReturnReason.findFirst.mockResolvedValue({
      id: 'reason-1', branchId, name: 'Damaged', isActive: true,
    } as any);
    prismaMock.canteenSupplierReturn.create.mockResolvedValue({ id: 'ret-1', items: [] } as any);
  });

  test('GET /admin/canteen/products requires auth', async () => {
    const res = await request(app).get(`/admin/canteen/products?branchId=${branchId}`);
    expect(res.status).toBe(401);
  });

  test('GET /admin/canteen/products requires branchId', async () => {
    const res = await request(app).get('/admin/canteen/products').set(adminToken);
    expect(res.status).toBe(400);
  });

  test('canteen_staff can list products', async () => {
    mockCanteenStaffMembership();
    prismaMock.canteenProduct.findMany.mockResolvedValue([
      { id: 'p1', name: 'Chips', unitPrice: 50, stockBoxes: 0, stockUnits: 10, isActive: true },
    ] as any);
    const res = await request(app)
      .get(`/admin/canteen/products?branchId=${branchId}`)
      .set(staffToken);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
  });

  test('canteen_staff cannot list categories', async () => {
    mockCanteenStaffMembership();
    const res = await request(app)
      .get(`/admin/canteen/categories?branchId=${branchId}`)
      .set(staffToken);
    expect(res.status).toBe(403);
  });

  test('admin can list categories', async () => {
    prismaMock.canteenProductCategory.findMany.mockResolvedValue([
      { id: 'c1', name: 'Snacks', isActive: true },
    ] as any);
    const res = await request(app)
      .get(`/admin/canteen/categories?branchId=${branchId}`)
      .set(adminToken);
    expect(res.status).toBe(200);
    expect(res.body.data[0].name).toBe('Snacks');
  });

  test('POST /admin/canteen/categories returns 409 for duplicate name', async () => {
    prismaMock.canteenProductCategory.findFirst.mockResolvedValue({
      id: 'c1',
      branchId,
      name: 'Snacks',
      isActive: true,
    } as any);

    const res = await request(app)
      .post(`/admin/canteen/categories?branchId=${branchId}`)
      .set(adminToken)
      .send({ name: 'Snacks' });

    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/already exists/i);
  });

  test('POST /admin/canteen/categories reactivates inactive category', async () => {
    prismaMock.canteenProductCategory.findFirst.mockResolvedValue({
      id: 'c1',
      branchId,
      name: 'Snacks',
      isActive: false,
    } as any);
    prismaMock.canteenProductCategory.update.mockResolvedValue({
      id: 'c1',
      name: 'Snacks',
      isActive: true,
    } as any);

    const res = await request(app)
      .post(`/admin/canteen/categories?branchId=${branchId}`)
      .set(adminToken)
      .send({ name: 'Snacks' });

    expect(res.status).toBe(201);
    expect(res.body.data.isActive).toBe(true);
    expect(prismaMock.canteenProductCategory.create).not.toHaveBeenCalled();
  });

  test('POST /admin/canteen/sales cash decrements stock', async () => {
    mockCanteenStaffMembership();
    const product = {
      id: 'p1',
      branchId,
      name: 'Chips',
      unitPrice: { valueOf: () => 50 },
      stockBoxes: 0,
      stockUnits: 10,
      unitsPerBox: 1,
      isActive: true,
    };
    prismaMock.canteenProduct.findMany.mockResolvedValue([product] as any);
    prismaMock.canteenSale.create.mockResolvedValue({
      id: 's1',
      paymentType: 'CASH',
      totalAmount: 100,
      items: [],
    } as any);

    // Mock $queryRaw: first call is FOR UPDATE lock returning unitsPerBox
    // second call is the atomic stock decrement
    (prismaMock.$queryRaw as any)
      .mockResolvedValueOnce([{ unitsPerBox: 1 }])
      .mockResolvedValueOnce([{ cnt: 1n }]);

    const res = await request(app)
      .post(`/admin/canteen/sales?branchId=${branchId}`)
      .set(staffToken)
      .send({
        paymentType: 'CASH',
        items: [{ productId: 'p1', quantity: 2 }],
      });

    expect(res.status).toBe(201);
    expect(prismaMock.canteenSale.create).toHaveBeenCalled();
    // Verify $queryRaw was called for FOR UPDATE lock and atomic decrement
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2);
  });

  test('GET /admin/canteen/summary returns daily totals', async () => {
    mockCanteenStaffMembership();
    prismaMock.canteenSale.findMany.mockResolvedValue([
      {
        paymentType: 'CASH',
        totalAmount: 100,
        items: [
          {
            productId: 'p1',
            quantity: 2,
            unitPriceAtSale: 50,
            product: { name: 'Chips' },
          },
        ],
      },
    ] as any);

    const res = await request(app)
      .get(`/admin/canteen/summary?branchId=${branchId}&date=2026-07-05`)
      .set(staffToken);

    expect(res.status).toBe(200);
    expect(res.body.data.cashTotal).toBe(100);
    expect(res.body.data.itemsSoldBreakdown).toHaveLength(1);
  });

  test('GET /admin/canteen/summary/range returns rolling 30-day totals', async () => {
    mockCanteenStaffMembership();
    prismaMock.canteenSale.findMany.mockResolvedValue([
      { paymentType: 'CASH', totalAmount: 100 },
      { paymentType: 'CREDIT', totalAmount: 40 },
      { paymentType: 'LOSS', totalAmount: 10 },
    ] as any);

    const res = await request(app)
      .get(`/admin/canteen/summary/range?branchId=${branchId}&days=30`)
      .set(staffToken);

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      days: 30,
      totalSales: 150,
      cashTotal: 100,
      creditTotal: 40,
      lossTotal: 10,
      saleCount: 3,
    });

    const call = prismaMock.canteenSale.findMany.mock.calls[0][0] as any;
    const soldAt = call?.where?.soldAt as { gte: Date; lt: Date };
    const windowDays = Math.round(
      (soldAt.lt.getTime() - soldAt.gte.getTime()) / 86_400_000,
    );
    expect(windowDays).toBe(30);
  });

  test('GET /admin/canteen/summary returns merged dispatch and loss metrics', async () => {
    mockCanteenStaffMembership();
    prismaMock.canteenSale.findMany.mockResolvedValue([
      {
        paymentType: 'CASH',
        totalAmount: 100,
        items: [{ productId: 'p1', quantity: 2, unitPriceAtSale: 50, product: { name: 'Chips' } }],
      },
      { paymentType: 'LOSS', totalAmount: 20, items: [] },
    ] as any);
    prismaMock.canteenDailyDispatch.findMany.mockResolvedValue([
      {
        branchId,
        businessDate: '2026-07-05',
        status: 'SETTLED',
        items: [{ productId: 'p1', sentQty: 5, returnedQty: 2, soldQty: 3, product: { name: 'Chips' } }],
      },
    ] as any);

    const res = await request(app)
      .get(`/admin/canteen/summary?branchId=${branchId}&date=2026-07-05`)
      .set(staffToken);

    expect(res.status).toBe(200);
    expect(res.body.data.lossTotal).toBe(20);
    expect(res.body.data.totalSales).toBe(120);
    expect(res.body.data.dispatchTotals).toEqual({
      sentQty: 5, returnedQty: 2, soldQty: 3, hasDispatchData: true,
    });
    expect(res.body.data.itemsSoldBreakdown[0]).toEqual({
      productId: 'p1', productName: 'Chips', sentQty: 5, returnedQty: 2, soldQty: 3, revenue: 100,
    });
  });

  test('PUT /admin/canteen/sales/dispatch stores sent/returned without touching stock', async () => {
    mockCanteenStaffMembership();
    prismaMock.canteenProduct.findMany.mockResolvedValue([
      { id: 'p1', name: 'Chips', unitPrice: { valueOf: () => 50 }, stockBoxes: 0, stockUnits: 10, unitsPerBox: 1, isActive: true },
    ] as any);

    const res = await request(app)
      .put(`/admin/canteen/sales/dispatch?branchId=${branchId}`)
      .set(staffToken)
      .send({ date: '2026-07-05', items: [{ productId: 'p1', sentQty: 5, returnedQty: 2 }] });

    expect(res.status).toBe(200);
    expect(prismaMock.canteenDailyDispatchItem.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({ productId: 'p1', sentQty: 5, returnedQty: 2, soldQty: 3 })],
      }),
    );
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
    expect(prismaMock.canteenProduct.update).not.toHaveBeenCalled();
  });

  test('POST /admin/canteen/sales records loss and replays an idempotent key', async () => {
    mockCanteenStaffMembership();
    prismaMock.canteenProduct.findMany.mockResolvedValue([
      { id: 'p1', name: 'Chips', unitPrice: { valueOf: () => 50 }, stockBoxes: 0, stockUnits: 10, unitsPerBox: 1, isActive: true },
    ] as any);
    prismaMock.canteenSale.create.mockResolvedValue({ id: 'sale-1' } as any);
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'row-1', unitsPerBox: 1 }] as any);

    const body = {
      items: [{ productId: 'p1', sentQty: 5, returnedQty: 2, quantity: 3 }],
      cashAmount: 100,
      creditAmount: 0,
      lossAmount: 50,
      businessDate: '2026-07-05',
      idempotencyKey: 'dispatch-key-1',
    };

    const first = await request(app)
      .post(`/admin/canteen/sales?branchId=${branchId}`)
      .set(staffToken)
      .send(body);
    expect(first.status).toBe(201);
    const types = (prismaMock.canteenSale.create as jest.Mock).mock.calls
      .map((call) => call[0].data.paymentType);
    expect(types).toContain('CASH');
    expect(types).toContain('LOSS');

    // Same key again: replay the settled record, do not create/decrement again.
    prismaMock.canteenDailyDispatch.findUnique.mockResolvedValue({
      id: 'dispatch-1', branchId, status: 'SETTLED', items: [],
    } as any);
    const replay = await request(app)
      .post(`/admin/canteen/sales?branchId=${branchId}`)
      .set(staffToken)
      .send(body);
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(prismaMock.canteenSale.create).toHaveBeenCalledTimes(2);
  });

  test('GET /admin/canteen/return-reasons lists branch reasons', async () => {
    mockCanteenStaffMembership();
    prismaMock.canteenReturnReason.findMany.mockResolvedValue([
      { id: 'reason-1', branchId, name: 'Damaged', isActive: true },
    ] as any);

    const res = await request(app)
      .get(`/admin/canteen/return-reasons?branchId=${branchId}`)
      .set(staffToken);

    expect(res.status).toBe(200);
    expect(res.body.data[0].name).toBe('Damaged');
  });

  test('POST /admin/canteen/supplier-returns creates once and replays an idempotent key', async () => {
    mockCanteenStaffMembership();
    prismaMock.canteenSupplier.findFirst.mockResolvedValue({
      id: 'sup-1', branchId, isActive: true,
    } as any);
    prismaMock.canteenProduct.findMany.mockResolvedValue([
      {
        id: 'p1', name: 'Chips', unitPrice: { valueOf: () => 50 },
        stockBoxes: 2, stockUnits: 0, unitsPerBox: 12, isActive: true,
      },
    ] as any);
    (prismaMock.$queryRaw as any)
      .mockResolvedValueOnce([{ unitsPerBox: 12 }])
      .mockResolvedValueOnce([{ id: 'p1' }])
      .mockResolvedValueOnce([{ balanceOwedToSupplier: { valueOf: () => 600 } }])
      .mockResolvedValueOnce([]);

    const body = {
      supplierId: 'sup-1',
      items: [{ productId: 'p1', returnedBoxes: 1, returnedUnits: 2, unitCost: 10 }],
      reasonName: 'Damaged',
      idempotencyKey: 'return-key-1',
    };
    const first = await request(app)
      .post(`/admin/canteen/supplier-returns?branchId=${branchId}`)
      .set(staffToken)
      .send(body);

    expect(first.status).toBe(201);
    expect(prismaMock.canteenSupplierReturn.create).toHaveBeenCalledTimes(1);
    const createArgs = (prismaMock.canteenSupplierReturn.create as jest.Mock).mock.calls[0][0];
    expect(createArgs.data.reasonSnapshot).toBe('Damaged');
    expect(createArgs.data.items.create[0]).toMatchObject({
      returnedBoxes: 1, returnedUnits: 2, quantity: 14,
    });

    prismaMock.canteenSupplierReturn.findUnique.mockResolvedValue({
      id: 'ret-1', branchId, items: [],
    } as any);
    const replay = await request(app)
      .post(`/admin/canteen/supplier-returns?branchId=${branchId}`)
      .set(staffToken)
      .send(body);

    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(prismaMock.canteenSupplierReturn.create).toHaveBeenCalledTimes(1);
  });

  test('POST /admin/canteen/supplier-returns rejects insufficient stock', async () => {
    mockCanteenStaffMembership();
    prismaMock.canteenSupplier.findFirst.mockResolvedValue({
      id: 'sup-1', branchId, isActive: true,
    } as any);
    prismaMock.canteenProduct.findMany.mockResolvedValue([
      {
        id: 'p1', name: 'Chips', unitPrice: { valueOf: () => 50 },
        stockBoxes: 0, stockUnits: 0, unitsPerBox: 12, isActive: true,
      },
    ] as any);

    const res = await request(app)
      .post(`/admin/canteen/supplier-returns?branchId=${branchId}`)
      .set(staffToken)
      .send({
        supplierId: 'sup-1',
        items: [{ productId: 'p1', returnedBoxes: 1, returnedUnits: 0, unitCost: 10 }],
        reasonName: 'Damaged',
      });

    expect(res.status).toBe(400);
    expect(res.body.message).toContain('Only 0 units available for Chips');
    expect(prismaMock.canteenSupplierReturn.create).not.toHaveBeenCalled();
  });
});
