/** Stationary supplier-return routes — parity with the Canteen return flow. */

jest.mock('bcryptjs', () => ({
  hash: jest.fn().mockResolvedValue('$2a$12$mocked_hash'),
  compare: jest.fn().mockResolvedValue(true),
}));

import { prismaMock } from '../../mocks/prisma';
import request from 'supertest';
import app from '../../../src/app';
import { generateTestToken, getAuthHeader } from '../../helpers/auth';

const branchId = 'branch-1';
const headers = getAuthHeader(generateTestToken('user-1', 'management', { branchIds: [branchId] }));

function mockSupplierAndProduct(stockBundles: number) {
  prismaMock.stationarySupplier.findFirst.mockResolvedValue({
    id: 'sup-1', branchId, isActive: true,
  } as any);
  prismaMock.stationaryProduct.findMany.mockResolvedValue([
    {
      id: 'p1', name: 'Notebook', stockBundles, stockUnits: 0, unitsPerBundle: 10, isActive: true,
    },
  ] as any);
}

describe('Stationary supplier returns', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (fn: any) => fn(prismaMock) as any);
    prismaMock.branchMember.findUnique.mockResolvedValue({
      id: 'bm-1', branchId, userId: 'user-1', role: 'management', isActive: true,
    } as any);
  });

  test('GET /admin/stationary/return-reasons lists active reasons', async () => {
    prismaMock.stationaryReturnReason.findMany.mockResolvedValue([
      { id: 'r1', name: 'Damaged' },
    ] as any);
    const res = await request(app)
      .get(`/admin/stationary/return-reasons?branchId=${branchId}`)
      .set(headers);
    expect(res.status).toBe(200);
    expect(res.body.data[0].name).toBe('Damaged');
  });

  test('POST creates a return once and replays an idempotent key', async () => {
    mockSupplierAndProduct(2);
    prismaMock.stationaryReturnReason.findFirst.mockResolvedValue({
      id: 'r1', name: 'Damaged', isActive: true, branchId,
    } as any);
    (prismaMock.$queryRaw as any)
      .mockResolvedValueOnce([{ unitsPerBundle: 10 }])
      .mockResolvedValueOnce([{ id: 'p1' }])
      .mockResolvedValueOnce([{ balanceOwedToSupplier: { valueOf: () => 600 } }])
      .mockResolvedValueOnce([]);

    const body = {
      supplierId: 'sup-1',
      items: [{ productId: 'p1', returnedBundles: 1, returnedUnits: 2, unitCost: 10 }],
      reasonName: 'Damaged',
      idempotencyKey: 'stationary-return-key-1',
    };
    const first = await request(app)
      .post(`/admin/stationary/supplier-returns?branchId=${branchId}`)
      .set(headers)
      .send(body);

    expect(first.status).toBe(201);
    expect(prismaMock.stationarySupplierReturn.create).toHaveBeenCalledTimes(1);
    const createArgs = (prismaMock.stationarySupplierReturn.create as jest.Mock).mock.calls[0][0];
    expect(createArgs.data.reasonSnapshot).toBe('Damaged');
    expect(createArgs.data.items.create[0]).toMatchObject({
      returnedBundles: 1, returnedUnits: 2, quantity: 12,
    });

    prismaMock.stationarySupplierReturn.findUnique.mockResolvedValue({
      id: 'ret-1', branchId, items: [],
    } as any);
    const replay = await request(app)
      .post(`/admin/stationary/supplier-returns?branchId=${branchId}`)
      .set(headers)
      .send(body);

    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(prismaMock.stationarySupplierReturn.create).toHaveBeenCalledTimes(1);
  });

  test('POST rejects insufficient stock', async () => {
    mockSupplierAndProduct(0);
    const res = await request(app)
      .post(`/admin/stationary/supplier-returns?branchId=${branchId}`)
      .set(headers)
      .send({
        supplierId: 'sup-1',
        items: [{ productId: 'p1', returnedBundles: 1, returnedUnits: 0, unitCost: 10 }],
        reasonName: 'Damaged',
      });

    expect(res.status).toBe(400);
    expect(res.body.message).toContain('Only 0 units available for Notebook');
    expect(prismaMock.stationarySupplierReturn.create).not.toHaveBeenCalled();
  });
});
