import { prismaMock } from '../../mocks/prisma';
import * as canteenService from '../../../src/modules/canteen/canteen.service';
import { CanteenPersonType, CanteenSupplierPaymentDirection } from '@prisma/client';

const branchId = 'branch-1';

describe('CanteenService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (fn: any) => fn(prismaMock));
    prismaMock.canteenDailyDispatch.findFirst.mockResolvedValue({
      id: 'dispatch-1', branchId, businessDate: '2026-07-05', status: 'DRAFT', items: [],
    } as any);
    prismaMock.canteenDailyDispatch.create.mockResolvedValue({
      id: 'dispatch-1', branchId, businessDate: '2026-07-05', status: 'DRAFT', items: [],
    } as any);
    prismaMock.canteenDailyDispatch.update.mockResolvedValue({
      id: 'dispatch-1', branchId, businessDate: '2026-07-05', status: 'SETTLED', items: [],
    } as any);
    prismaMock.canteenDailyDispatch.findUnique.mockResolvedValue({
      id: 'dispatch-1', branchId, businessDate: '2026-07-05', status: 'DRAFT', items: [],
    } as any);
    prismaMock.canteenDailyDispatchItem.deleteMany.mockResolvedValue({ count: 0 } as any);
    prismaMock.canteenDailyDispatchItem.createMany.mockResolvedValue({ count: 0 } as any);
    (prismaMock.canteenSupplierReturn.groupBy as jest.Mock).mockResolvedValue([]);
    prismaMock.canteenSupplierReturn.findMany.mockResolvedValue([]);
    prismaMock.canteenSupplierReturn.findUnique.mockResolvedValue(null);
  });

  describe('createCategory', () => {
    test('creates a new category', async () => {
      prismaMock.canteenProductCategory.findFirst.mockResolvedValue(null);
      prismaMock.canteenProductCategory.create.mockResolvedValue({
        id: 'cat-1',
        branchId,
        name: 'Snacks',
        isActive: true,
      } as any);

      const result = await canteenService.createCategory(branchId, 'Snacks');
      expect(result.name).toBe('Snacks');
      expect(prismaMock.canteenProductCategory.create).toHaveBeenCalled();
    });

    test('reactivates inactive category with same name', async () => {
      prismaMock.canteenProductCategory.findFirst.mockResolvedValue({
        id: 'cat-1',
        branchId,
        name: 'Snacks',
        isActive: false,
      } as any);
      prismaMock.canteenProductCategory.update.mockResolvedValue({
        id: 'cat-1',
        name: 'Snacks',
        isActive: true,
      } as any);

      const result = await canteenService.createCategory(branchId, 'Snacks');
      expect(result.isActive).toBe(true);
      expect(prismaMock.canteenProductCategory.create).not.toHaveBeenCalled();
    });

    test('throws 409 when active category already exists', async () => {
      prismaMock.canteenProductCategory.findFirst.mockResolvedValue({
        id: 'cat-1',
        branchId,
        name: 'Snacks',
        isActive: true,
      } as any);

      await expect(canteenService.createCategory(branchId, 'Snacks')).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining('already exists'),
      });
    });

    test('throws 400 for empty name', async () => {
      await expect(canteenService.createCategory(branchId, '   ')).rejects.toMatchObject({
        status: 400,
      });
    });
  });

  describe('createSupplier', () => {
    test('throws 409 when supplier name already exists', async () => {
      prismaMock.canteenSupplier.findFirst.mockResolvedValue({
        id: 'sup-1',
        branchId,
        name: 'Ali Foods',
        isActive: true,
      } as any);

      await expect(
        canteenService.createSupplier(branchId, { name: 'Ali Foods' }),
      ).rejects.toMatchObject({ status: 409 });
    });
  });

  describe('createProduct', () => {
    test('throws 409 when product exists in category', async () => {
      prismaMock.canteenProductCategory.findFirst.mockResolvedValue({
        id: 'cat-1',
        branchId,
      } as any);
      prismaMock.canteenProduct.findFirst.mockResolvedValue({
        id: 'p1',
        branchId,
        categoryId: 'cat-1',
        name: 'Chips',
        isActive: true,
      } as any);

      await expect(
        canteenService.createProduct(branchId, {
          categoryId: 'cat-1',
          name: 'Chips',
          unitPrice: 50,
        }),
      ).rejects.toMatchObject({ status: 409 });
    });
  });

  describe('computeSupplierBalancesFromLedger', () => {
    test('shows they owe us when we overpay', () => {
      const balances = canteenService.computeSupplierBalancesFromLedger(90240, [
        { direction: CanteenSupplierPaymentDirection.WE_PAID_SUPPLIER, amount: 91000 },
      ]);
      expect(balances.balanceOwedToSupplier).toBe(0);
      expect(balances.balanceSupplierOwesUs).toBe(760);
    });

    test('shows remaining owed when underpaid', () => {
      const balances = canteenService.computeSupplierBalancesFromLedger(1000, [
        { direction: CanteenSupplierPaymentDirection.WE_PAID_SUPPLIER, amount: 400 },
      ]);
      expect(balances.balanceOwedToSupplier).toBe(600);
      expect(balances.balanceSupplierOwesUs).toBe(0);
    });

    test('reduces credit when supplier pays us back', () => {
      const balances = canteenService.computeSupplierBalancesFromLedger(1000, [
        { direction: CanteenSupplierPaymentDirection.WE_PAID_SUPPLIER, amount: 1200 },
        { direction: CanteenSupplierPaymentDirection.SUPPLIER_PAID_US, amount: 150 },
      ]);
      expect(balances.balanceOwedToSupplier).toBe(0);
      expect(balances.balanceSupplierOwesUs).toBe(50);
    });
  });

  describe('logSupplierPayment', () => {
    test('moves overpayment to balanceSupplierOwesUs', async () => {
      // Mock $queryRaw for FOR UPDATE lock — returns the locked supplier row
      (prismaMock.$queryRaw as any).mockResolvedValueOnce([
        { balanceOwedToSupplier: { valueOf: () => 90240 }, balanceSupplierOwesUs: { valueOf: () => 0 } },
      ]);
      prismaMock.canteenSupplierPayment.create.mockResolvedValue({ id: 'pay-1' } as any);
      // Mock $queryRaw for the atomic UPDATE
      (prismaMock.$queryRaw as any).mockResolvedValueOnce([]);

      await canteenService.logSupplierPayment(
        branchId,
        'sup-1',
        { amount: 91000, direction: CanteenSupplierPaymentDirection.WE_PAID_SUPPLIER },
        'user-1',
      );

      // Verify the atomic UPDATE was called (second $queryRaw call)
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2);
      // The UPDATE SQL should compute GREATEST(0, owed - amount) and overflow
      const updateCall = (prismaMock.$queryRaw as any).mock.calls[1];
      expect(updateCall[0].join('')).toContain('balanceOwedToSupplier');
      expect(updateCall[0].join('')).toContain('balanceSupplierOwesUs');
    });
  });

  describe('listSuppliers', () => {
    test('reconciles balances from purchase and payment ledger', async () => {
      prismaMock.canteenSupplier.findMany.mockResolvedValue([
        {
          id: 'sup-1',
          branchId,
          name: 'Hassan',
          balanceOwedToSupplier: { valueOf: () => 0 },
          balanceSupplierOwesUs: { valueOf: () => 0 },
        },
      ] as any);
      (prismaMock.canteenRestockPurchase.groupBy as jest.Mock).mockResolvedValue([
        { supplierId: 'sup-1', _sum: { totalCost: { valueOf: () => 90240 } } },
      ] as any);
      prismaMock.canteenSupplierPayment.findMany.mockResolvedValue([
        {
          supplierId: 'sup-1',
          direction: CanteenSupplierPaymentDirection.WE_PAID_SUPPLIER,
          amount: { valueOf: () => 91000 },
        },
      ] as any);
      prismaMock.canteenSupplier.update.mockResolvedValue({} as any);

      const result = await canteenService.listSuppliers(branchId);

      expect(Number(result[0].balanceSupplierOwesUs)).toBe(760);
      expect(Number(result[0].balanceOwedToSupplier)).toBe(0);
      expect(prismaMock.canteenSupplier.update).toHaveBeenCalled();
    });
  });

  describe('splitSaleItemsByCashAmount', () => {
    test('puts full amount on cash when budget covers all units', () => {
      const split = canteenService.splitSaleItemsByCashAmount(
        [{ productId: 'p1', quantity: 3, unitPrice: 50 }],
        150,
      );
      expect(split.cashItems).toEqual([{ productId: 'p1', quantity: 3 }]);
      expect(split.creditItems).toEqual([]);
    });

    test('splits units between cash and credit', () => {
      const split = canteenService.splitSaleItemsByCashAmount(
        [
          { productId: 'p1', quantity: 6, unitPrice: 100 },
          { productId: 'p2', quantity: 4, unitPrice: 100 },
        ],
        600,
      );
      expect(split.cashItems).toEqual([{ productId: 'p1', quantity: 6 }]);
      expect(split.creditItems).toEqual([{ productId: 'p2', quantity: 4 }]);
    });
  });

  describe('createSale', () => {
    test('rejects sale when stock is insufficient', async () => {
      prismaMock.canteenProduct.findMany.mockResolvedValue([
        {
          id: 'p1',
          name: 'Chips',
          unitPrice: { valueOf: () => 50 },
          stockBoxes: 0,
          stockUnits: 1,
          isActive: true,
        },
      ] as any);

      await expect(
        canteenService.createSale(
          branchId,
          { paymentType: 'CASH', items: [{ productId: 'p1', quantity: 5 }] },
          'user-1',
        ),
      ).rejects.toMatchObject({ status: 400, message: expect.stringContaining('Insufficient stock') });
    });

    test('decrements stock with total-based box re-normalization', async () => {
      prismaMock.canteenProduct.findMany.mockResolvedValue([
        {
          id: 'p1',
          name: 'Coke',
          unitPrice: { valueOf: () => 50 },
          stockBoxes: 1,
          stockUnits: 1,
          unitsPerBox: 6,
          isActive: true,
        },
      ] as any);
      prismaMock.canteenSale.create.mockResolvedValue({
        id: 's1',
        paymentType: 'CASH',
        totalAmount: 350,
        items: [],
      } as any);
      // FOR UPDATE lock, then the single atomic decrement
      (prismaMock.$queryRaw as any)
        .mockResolvedValueOnce([{ unitsPerBox: 6 }])
        .mockResolvedValueOnce([{ id: 'p1' }]);

      await canteenService.createSale(
        branchId,
        { paymentType: 'CASH', items: [{ productId: 'p1', quantity: 7 }] },
        'user-1',
      );

      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2);
      const sql = (prismaMock.$queryRaw as any).mock.calls[1][0].join('');
      // Total-based re-normalization: (boxes*upb + units - qty) div/mod upb
      expect(sql).toContain('("stockBoxes" * ');
      expect(sql).toContain(') % ');
      expect(sql).toContain('RETURNING "id"');
      // The old two-step box-break (stockUnits + upb - qty, i.e. crediting back
      // only ONE box no matter how many the quantity needed) lost
      // (ceil(qty/upb)-1)*upb units per sale and drove stock negative.
      expect(sql).not.toContain('"stockUnits" + ');
      expect(sql).not.toContain('"stockBoxes" - ');
    });
  });

  describe('createSaleWithPaymentSplit', () => {
    // Two units (Rs 40 + Rs 60) so cash/credit amounts like 60/40 cannot be formed by
    // summing whole units in line order — the exact case that used to return 400.
    const items = [
      { productId: 'p1', quantity: 1 },
      { productId: 'p2', quantity: 1 },
    ];

    function mockProducts() {
      prismaMock.canteenProduct.findMany.mockResolvedValue([
        { id: 'p1', name: 'Chips', unitPrice: { valueOf: () => 40 }, stockBoxes: 0, stockUnits: 10, unitsPerBox: null, isActive: true },
        { id: 'p2', name: 'Juice', unitPrice: { valueOf: () => 60 }, stockBoxes: 0, stockUnits: 10, unitsPerBox: null, isActive: true },
      ] as any);
    }

    function saleCreateArgs(index: number) {
      return (prismaMock.canteenSale.create as jest.Mock).mock.calls[index][0];
    }

    beforeEach(() => {
      prismaMock.canteenSale.create.mockResolvedValue({ id: 'sale-1' } as any);
      // applySaleStockDeltas: FOR UPDATE lock select + atomic decrement per product
      prismaMock.$queryRaw.mockResolvedValue([{ id: 'row-1', unitsPerBox: 1 }] as any);
    });

    test('accepts a cash/credit split that whole units cannot match exactly', async () => {
      mockProducts();
      prismaMock.canteenAccount.findFirst.mockResolvedValue({ id: 'acc-1', branchId } as any);
      prismaMock.canteenAccount.update.mockResolvedValue({} as any);

      const sales = await canteenService.createSaleWithPaymentSplit(
        branchId,
        { items, cashAmount: 60, creditAmount: 40, accountId: 'acc-1' },
        'user-1',
      );

      expect(sales).toHaveLength(2);
      expect(prismaMock.canteenSale.create).toHaveBeenCalledTimes(2);
      // Records carry the entered money, not the whole-unit sums (40/60).
      expect(saleCreateArgs(0).data.paymentType).toBe('CASH');
      expect(Number(saleCreateArgs(0).data.totalAmount)).toBe(60);
      expect(saleCreateArgs(1).data.paymentType).toBe('CREDIT');
      expect(Number(saleCreateArgs(1).data.totalAmount)).toBe(40);
      expect(saleCreateArgs(1).data.canteenAccountId).toBe('acc-1');
      // Account balance grows by the entered credit amount.
      const updateArgs = prismaMock.canteenAccount.update.mock.calls[0]?.[0] as any;
      expect(Number(updateArgs.data.runningBalance.increment)).toBe(40);
      // Every unit is still attached to exactly one record.
      const attached = [0, 1].flatMap((i) => (saleCreateArgs(i).data.items.create as any[]).map((li) => `${li.productId}:${li.quantity}`));
      expect(attached.sort()).toEqual(['p1:1', 'p2:1']);
    });

    test('accepts credit allocations that whole units cannot match exactly', async () => {
      mockProducts();
      prismaMock.student.findFirst.mockResolvedValue({ id: 's1', name: 'Ali', phone: null } as any);
      prismaMock.canteenAccount.findFirst.mockResolvedValue(null);
      prismaMock.canteenAccount.create.mockResolvedValue({ id: 'acc-new' } as any);

      const sales = await canteenService.createSaleWithPaymentSplit(
        branchId,
        {
          items,
          cashAmount: 0,
          creditAmount: 100,
          creditAllocations: [
            { personType: CanteenPersonType.STUDENT, studentId: 's1', amount: 50 },
            { personType: CanteenPersonType.STUDENT, studentId: 's2', amount: 50 },
          ],
        },
        'user-1',
      );

      expect(sales).toHaveLength(2);
      expect(prismaMock.canteenSale.create).toHaveBeenCalledTimes(2);
      expect(Number(saleCreateArgs(0).data.totalAmount)).toBe(50);
      expect(Number(saleCreateArgs(1).data.totalAmount)).toBe(50);
      expect(saleCreateArgs(0).data.paymentType).toBe('CREDIT');
      expect(saleCreateArgs(1).data.paymentType).toBe('CREDIT');
      // Leftover units fall on the final allocation so no unit is dropped from reports.
      const attached = [0, 1].flatMap((i) => (saleCreateArgs(i).data.items.create as any[]).map((li) => `${li.productId}:${li.quantity}`));
      expect(attached.sort()).toEqual(['p1:1', 'p2:1']);
      // Each person's balance grows by their allocated money.
      expect(prismaMock.canteenAccount.create).toHaveBeenCalledTimes(2);
      expect(Number((prismaMock.canteenAccount.create.mock.calls[0][0] as any).data.runningBalance)).toBe(50);
      expect(Number((prismaMock.canteenAccount.create.mock.calls[1][0] as any).data.runningBalance)).toBe(50);
    });

    test('still records an all-cash sale as a single cash record', async () => {
      mockProducts();

      const sales = await canteenService.createSaleWithPaymentSplit(
        branchId,
        { items, cashAmount: 100, creditAmount: 0 },
        'user-1',
      );

      expect(sales).toHaveLength(1);
      expect(prismaMock.canteenSale.create).toHaveBeenCalledTimes(1);
      expect(saleCreateArgs(0).data.paymentType).toBe('CASH');
      expect(Number(saleCreateArgs(0).data.totalAmount)).toBe(100);
      expect(prismaMock.canteenAccount.update).not.toHaveBeenCalled();
    });
  });

  describe('sent / returned dispatch snapshot', () => {
    function mockSingleProduct() {
      prismaMock.canteenProduct.findMany.mockResolvedValue([
        { id: 'p1', name: 'Chips', unitPrice: { valueOf: () => 50 }, stockBoxes: 0, stockUnits: 10, unitsPerBox: 1, isActive: true },
      ] as any);
    }

    test('saves sentQty/returnedQty/soldQty without touching product inventory', async () => {
      mockSingleProduct();
      await canteenService.saveDailyDispatch(
        branchId,
        { date: '2026-07-05', items: [{ productId: 'p1', sentQty: 5, returnedQty: 2 }] },
        'user-1',
      );

      expect(prismaMock.canteenDailyDispatchItem.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: [expect.objectContaining({ productId: 'p1', sentQty: 5, returnedQty: 2, soldQty: 3 })],
        }),
      );
      expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
      expect(prismaMock.canteenProduct.update).not.toHaveBeenCalled();
    });

    test('rejects a line where returned exceeds sent', async () => {
      mockSingleProduct();
      await expect(
        canteenService.saveDailyDispatch(
          branchId,
          { date: '2026-07-05', items: [{ productId: 'p1', sentQty: 2, returnedQty: 3 }] },
          'user-1',
        ),
      ).rejects.toMatchObject({ status: 400 });
      expect(prismaMock.canteenDailyDispatchItem.createMany).not.toHaveBeenCalled();
    });

    test('settlement stores loss and deducts soldQty exactly once', async () => {
      mockSingleProduct();
      prismaMock.canteenSale.create.mockResolvedValue({ id: 'sale-1' } as any);
      prismaMock.$queryRaw.mockResolvedValue([{ id: 'row-1', unitsPerBox: 1 }] as any);

      const sales = await canteenService.createSaleWithPaymentSplit(
        branchId,
        {
          items: [{ productId: 'p1', sentQty: 5, returnedQty: 2, quantity: 3 }],
          cashAmount: 100,
          creditAmount: 0,
          lossAmount: 50,
          businessDate: '2026-07-05',
          idempotencyKey: 'key-1',
        },
        'user-1',
      );

      expect(sales).toHaveLength(2); // CASH + LOSS
      const types = (prismaMock.canteenSale.create as jest.Mock).mock.calls
        .map((call) => call[0].data.paymentType);
      expect(types).toEqual(['CASH', 'LOSS']);

      const update = (prismaMock.canteenDailyDispatch.update as jest.Mock).mock.calls[0][0];
      expect(update.data.status).toBe('SETTLED');
      expect(Number(update.data.lossAmount)).toBe(50);
      expect(Number(update.data.totalSalesAmount)).toBe(150);
      const itemCreate = (prismaMock.canteenDailyDispatchItem.createMany as jest.Mock).mock.calls[0][0];
      expect(itemCreate.data[0]).toMatchObject({ sentQty: 5, returnedQty: 2, soldQty: 3 });

      // FOR UPDATE + one atomic decrement, for ONE product and ONLY soldQty.
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2);
      expect(prismaMock.canteenProduct.update).not.toHaveBeenCalled();
    });

    test('repeat settlement adds cash, credit, loss and sent/returned/sold on a backdated sale', async () => {
      mockSingleProduct();
      prismaMock.canteenSale.create.mockResolvedValue({ id: 'sale-2' } as any);
      prismaMock.$queryRaw.mockResolvedValue([{ id: 'row-1', unitsPerBox: 1 }] as any);
      prismaMock.canteenDailyDispatch.findFirst.mockResolvedValueOnce({
        id: 'dispatch-1', branchId, businessDate: '2026-07-05', status: 'SETTLED',
        cashAmount: 100, creditAmount: 50, lossAmount: 20, totalSalesAmount: 170,
      } as any);
      prismaMock.canteenDailyDispatchItem.findMany.mockResolvedValue([
        { productId: 'p1', sentQty: 5, returnedQty: 2, soldQty: 3, unitPriceSnapshot: 50 },
      ] as any);

      await canteenService.createSaleWithPaymentSplit(branchId, {
        items: [{ productId: 'p1', sentQty: 4, returnedQty: 1, quantity: 3 }],
        cashAmount: 60,
        creditAmount: 0,
        lossAmount: 90,
        businessDate: '2026-07-05',
        idempotencyKey: 'key-2',
      }, 'user-1');

      const update = (prismaMock.canteenDailyDispatch.update as jest.Mock).mock.calls[0][0];
      expect(Number(update.data.cashAmount)).toBe(160);
      expect(Number(update.data.creditAmount)).toBe(50);
      expect(Number(update.data.lossAmount)).toBe(110);
      expect(Number(update.data.totalSalesAmount)).toBe(320);
      expect(prismaMock.canteenDailyDispatch.create).not.toHaveBeenCalled();

      const itemCreate = (prismaMock.canteenDailyDispatchItem.createMany as jest.Mock).mock.calls[0][0];
      expect(itemCreate.data[0]).toMatchObject({ sentQty: 9, returnedQty: 3, soldQty: 6 });

      const sale = (prismaMock.canteenSale.create as jest.Mock).mock.calls[0][0].data;
      expect(sale.soldAt.toISOString().slice(0, 10)).toBe('2026-07-05');
    });

    test('idempotencyKey replay returns the settled dispatch without a second write', async () => {
      mockSingleProduct();
      prismaMock.canteenSale.create.mockResolvedValue({ id: 'sale-1' } as any);
      prismaMock.$queryRaw.mockResolvedValue([{ id: 'row-1', unitsPerBox: 1 }] as any);
      prismaMock.canteenDailyDispatch.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          id: 'dispatch-1', branchId, status: 'SETTLED', items: [],
        } as any);

      const data = {
        items: [{ productId: 'p1', sentQty: 4, returnedQty: 1, quantity: 3 }],
        cashAmount: 150,
        creditAmount: 0,
        businessDate: '2026-07-05',
        idempotencyKey: 'replay-key',
      };
      const first = await canteenService.createSaleWithPaymentSplit(branchId, data as any, 'user-1');
      const replay = await canteenService.createSaleWithPaymentSplit(branchId, data as any, 'user-1');

      expect(first).toHaveLength(1);
      expect((replay as any).replayed).toBe(true);
      expect((replay as any).dispatch.status).toBe('SETTLED');
      expect(prismaMock.canteenSale.create).toHaveBeenCalledTimes(1);
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2);
    });

    test('getDailySummary includes lossTotal and sent/returned/sold totals', async () => {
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

      const summary = await canteenService.getDailySummary(branchId, '2026-07-05');

      expect(summary.lossTotal).toBe(20);
      expect(summary.totalSales).toBe(120);
      expect(summary.dispatchTotals).toEqual({
        sentQty: 5, returnedQty: 2, soldQty: 3, hasDispatchData: true,
      });
      expect(summary.itemsSoldBreakdown[0]).toEqual({
        productId: 'p1',
        productName: 'Chips',
        sentQty: 5,
        returnedQty: 2,
        soldQty: 3,
        revenue: 100,
      });
    });

    test('getDailySummary falls back to sale quantities on legacy pre-dispatch days', async () => {
      prismaMock.canteenSale.findMany.mockResolvedValue([
        {
          paymentType: 'CASH',
          totalAmount: 75,
          items: [{ productId: 'p1', quantity: 3, unitPriceAtSale: 25, product: { name: 'Chips' } }],
        },
      ] as any);
      prismaMock.canteenDailyDispatch.findMany.mockResolvedValue([]);

      const summary = await canteenService.getDailySummary(branchId, '2026-06-01');

      expect(summary.lossTotal).toBe(0);
      expect(summary.totalSales).toBe(75);
      expect(summary.dispatchTotals).toEqual({
        sentQty: 0, returnedQty: 0, soldQty: 0, hasDispatchData: false,
      });
      expect(summary.itemsSoldBreakdown[0]).toEqual({
        productId: 'p1',
        productName: 'Chips',
        sentQty: null,
        returnedQty: null,
        soldQty: 3,
        revenue: 75,
      });
    });
  });

  describe('supplier returns', () => {
    function mockReturnSetup(stockBoxes = 2, stockUnits = 0) {
      prismaMock.canteenSupplier.findFirst.mockResolvedValue({
        id: 'sup-1', branchId, isActive: true,
      } as any);
      prismaMock.canteenProduct.findMany.mockResolvedValue([
        {
          id: 'p1', name: 'Chips', unitPrice: { valueOf: () => 50 },
          stockBoxes, stockUnits, unitsPerBox: 12, isActive: true,
        },
      ] as any);
      prismaMock.canteenReturnReason.findFirst.mockResolvedValue({
        id: 'reason-1', branchId, name: 'Damaged', isActive: true,
      } as any);
      prismaMock.canteenSupplierReturn.create.mockResolvedValue({ id: 'ret-1', items: [] } as any);
      (prismaMock.$queryRaw as any).mockResolvedValue([{ id: 'row-1', unitsPerBox: 12 }]);
    }

    test('reasons are branch-wide: auto-create, reactivate, and duplicate guard', async () => {
      prismaMock.canteenReturnReason.findFirst.mockResolvedValueOnce(null);
      prismaMock.canteenReturnReason.create.mockResolvedValue({
        id: 'reason-new', branchId, name: 'Broken', isActive: true,
      } as any);

      const created = await canteenService.createOrActivateReturnReason(branchId, ' Broken ', 'user-1');
      expect(created.id).toBe('reason-new');
      expect(prismaMock.canteenReturnReason.create).toHaveBeenCalledWith({
        data: { branchId, name: 'Broken', createdById: 'user-1' },
      });

      prismaMock.canteenReturnReason.findFirst.mockResolvedValueOnce({
        id: 'reason-old', branchId, name: 'Old', isActive: false,
      } as any);
      prismaMock.canteenReturnReason.update.mockResolvedValue({ id: 'reason-old', isActive: true } as any);
      const reactivated = await canteenService.createOrActivateReturnReason(branchId, 'Old');
      expect(reactivated.isActive).toBe(true);
      expect(prismaMock.canteenReturnReason.update).toHaveBeenCalledWith({
        where: { id: 'reason-old' }, data: { isActive: true },
      });

      prismaMock.canteenReturnReason.findFirst.mockResolvedValueOnce({
        id: 'reason-active', branchId, name: 'Active', isActive: true,
      } as any);
      await expect(canteenService.createOrActivateReturnReason(branchId, 'Active')).rejects.toMatchObject({ status: 409 });
    });

    test('computeSupplierBalancesFromLedger subtracts returns from purchases', () => {
      expect(canteenService.computeSupplierBalancesFromLedger(1000, [
        { direction: CanteenSupplierPaymentDirection.WE_PAID_SUPPLIER, amount: 400 },
      ], 200)).toEqual({ balanceOwedToSupplier: 400, balanceSupplierOwesUs: 0 });

      expect(canteenService.computeSupplierBalancesFromLedger(1000, [
        { direction: CanteenSupplierPaymentDirection.WE_PAID_SUPPLIER, amount: 1200 },
      ], 200)).toEqual({ balanceOwedToSupplier: 0, balanceSupplierOwesUs: 400 });
    });

    test('createSupplierReturn auto-creates a reason, deducts stock once and updates ledger', async () => {
      mockReturnSetup();
      prismaMock.canteenReturnReason.findFirst.mockResolvedValueOnce(null);
      prismaMock.canteenReturnReason.create.mockResolvedValue({
        id: 'reason-new', branchId, name: 'Damaged', isActive: true,
      } as any);
      (prismaMock.$queryRaw as any)
        .mockResolvedValueOnce([{ unitsPerBox: 12 }])
        .mockResolvedValueOnce([{ id: 'p1' }])
        .mockResolvedValueOnce([{ balanceOwedToSupplier: { valueOf: () => 600 } }])
        .mockResolvedValueOnce([]);

      const result: any = await canteenService.createSupplierReturn(branchId, {
        supplierId: 'sup-1',
        items: [{ productId: 'p1', returnedBoxes: 1, returnedUnits: 2, unitCost: 10 }],
        reasonName: 'Damaged',
        idempotencyKey: 'return-key-1',
      }, 'user-1');

      expect(result.id).toBe('ret-1');
      expect(prismaMock.canteenReturnReason.create).toHaveBeenCalledWith({
        data: { branchId, name: 'Damaged', createdById: 'user-1' },
      });
      const createArgs = (prismaMock.canteenSupplierReturn.create as jest.Mock).mock.calls[0][0];
      expect(createArgs.data.reasonSnapshot).toBe('Damaged');
      expect(Number(createArgs.data.totalReturnAmount)).toBe(140);
      expect(createArgs.data.items.create[0]).toMatchObject({
        productId: 'p1', returnedBoxes: 1, returnedUnits: 2, quantity: 14,
      });

      // FOR UPDATE + one atomic decrement + supplier lock + balance update.
      expect((prismaMock.$queryRaw as any).mock.calls).toHaveLength(4);
      const balanceSql = (prismaMock.$queryRaw as any).mock.calls[3][0].join('');
      expect(balanceSql).toContain('GREATEST(0, "balanceOwedToSupplier" -');
      expect(balanceSql).toContain('"balanceSupplierOwesUs" + GREATEST(0,');
    });

    test('rejects returning more than available stock with a clean message', async () => {
      mockReturnSetup(0, 1); // only 1 unit available
      await expect(canteenService.createSupplierReturn(branchId, {
        supplierId: 'sup-1',
        items: [{ productId: 'p1', returnedBoxes: 1, returnedUnits: 0, unitCost: 10 }],
        reasonName: 'Damaged',
      }, 'user-1')).rejects.toMatchObject({
        status: 400,
        message: expect.stringContaining('Only 1 units available for Chips'),
      });
      expect(prismaMock.canteenSupplierReturn.create).not.toHaveBeenCalled();
    });

    test('idempotencyKey replay returns the first return without a second write', async () => {
      mockReturnSetup();
      prismaMock.canteenSupplierReturn.findUnique.mockResolvedValueOnce({
        id: 'ret-1', branchId, items: [], reason: null,
      } as any);

      const result: any = await canteenService.createSupplierReturn(branchId, {
        supplierId: 'sup-1',
        items: [{ productId: 'p1', returnedBoxes: 0, returnedUnits: 2, unitCost: 10 }],
        reasonName: 'Damaged',
        idempotencyKey: 'replay-key',
      }, 'user-1');

      expect(result.replayed).toBe(true);
      expect(result.returnRecord.id).toBe('ret-1');
      expect(prismaMock.canteenSupplierReturn.create).not.toHaveBeenCalled();
      expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
    });
  });
});
