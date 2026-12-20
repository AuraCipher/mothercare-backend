import { Router, Request, Response, NextFunction } from 'express';
import auth from '../../middleware/auth/auth.middleware';
import {
  requireCanteenBranch,
  requireCanteenAdmin,
  requireCanteenSales,
  getCanteenBranchId,
  getCanteenUserId,
} from './canteen-access.middleware';
import * as canteenService from './canteen.service';
import { CanteenPersonType, CanteenSalePaymentType, CanteenSupplierPaymentDirection } from '@prisma/client';

const router = Router();

const asyncHandler = (fn: (req: Request, res: Response, next: NextFunction) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) => {
    fn(req, res, next).catch(next);
  };

router.use(auth);
router.use(requireCanteenBranch);

// ─── Sales & POS (admin + canteen_staff) ──────────────────────────

router.get('/products', requireCanteenSales, asyncHandler(async (req, res) => {
  const branchId = getCanteenBranchId(req);
  const activeOnly = req.query.activeOnly !== 'false';
  const data = await canteenService.listProducts(branchId, activeOnly);
  res.json({ success: true, data });
}));

router.get('/credit-persons', requireCanteenSales, asyncHandler(async (req, res) => {
  const branchId = getCanteenBranchId(req);
  const type = req.query.type as CanteenPersonType;
  if (!type || !Object.values(CanteenPersonType).includes(type)) {
    res.status(400).json({ success: false, message: 'type must be STUDENT, TEACHER, or STAFF' });
    return;
  }
  const data = await canteenService.searchCreditPersons(
    branchId,
    type,
    req.query.q as string,
    req.query.groupId as string | undefined,
  );
  res.json({ success: true, data });
}));

router.get('/credit-classes', requireCanteenSales, asyncHandler(async (req, res) => {
  const data = await canteenService.listCreditStudentClasses(getCanteenBranchId(req));
  res.json({ success: true, data });
}));

// Step 1 — Sent vs. Returned draft. No inventory is touched here.
router.get('/sales/dispatch', requireCanteenSales, asyncHandler(async (req, res) => {
  const data = await canteenService.getDailyDispatch(
    getCanteenBranchId(req),
    req.query.date as string | undefined,
  );
  res.json({ success: true, data });
}));

router.put('/sales/dispatch', requireCanteenSales, asyncHandler(async (req, res) => {
  const { date, items } = req.body;
  if (!Array.isArray(items)) {
    res.status(400).json({ success: false, message: 'items must be an array' });
    return;
  }
  const data = await canteenService.saveDailyDispatch(
    getCanteenBranchId(req),
    { date, items },
    getCanteenUserId(req),
  );
  res.json({ success: true, data });
}));

// Supplier returns — branch-wide reasons, shared across all suppliers.
router.get('/return-reasons', requireCanteenSales, asyncHandler(async (req, res) => {
  const data = await canteenService.listReturnReasons(getCanteenBranchId(req));
  res.json({ success: true, data });
}));

router.post('/return-reasons', requireCanteenSales, asyncHandler(async (req, res) => {
  const { name } = req.body;
  if (!name?.trim()) {
    res.status(400).json({ success: false, message: 'name is required' });
    return;
  }
  const data = await canteenService.createOrActivateReturnReason(
    getCanteenBranchId(req),
    name,
    getCanteenUserId(req),
  );
  res.status(201).json({ success: true, data });
}));

router.get('/suppliers/:id/returns', requireCanteenSales, asyncHandler(async (req, res) => {
  const data = await canteenService.listSupplierReturns(getCanteenBranchId(req), req.params.id);
  res.json({ success: true, data });
}));

router.post('/supplier-returns', requireCanteenSales, asyncHandler(async (req, res) => {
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
  const data = await canteenService.createSupplierReturn(
    getCanteenBranchId(req),
    { supplierId, items, reasonId, reasonName, note, idempotencyKey: key },
    getCanteenUserId(req),
  );
  if ((data as any)?.replayed) {
    res.status(200).json({ success: true, data: (data as any).returnRecord, replayed: true });
    return;
  }
  res.status(201).json({ success: true, data });
}));

router.get('/accounts', requireCanteenSales, asyncHandler(async (req, res) => {
  const data = await canteenService.listAccounts(getCanteenBranchId(req));
  res.json({ success: true, data });
}));

router.get('/accounts/:id', requireCanteenSales, asyncHandler(async (req, res) => {
  const detail = req.query.detail === 'true';
  if (detail) {
    const data = await canteenService.getAccountDetail(getCanteenBranchId(req), req.params.id);
    res.json({ success: true, data });
    return;
  }
  const data = await canteenService.getAccount(getCanteenBranchId(req), req.params.id);
  res.json({ success: true, data });
}));

router.get('/accounts/:id/payments', requireCanteenSales, asyncHandler(async (req, res) => {
  const data = await canteenService.listAccountPayments(getCanteenBranchId(req), req.params.id);
  res.json({ success: true, data });
}));

router.get('/accounts/:id/sales', requireCanteenSales, asyncHandler(async (req, res) => {
  const data = await canteenService.listAccountSales(getCanteenBranchId(req), req.params.id);
  res.json({ success: true, data });
}));

router.post('/sales', requireCanteenSales, asyncHandler(async (req, res) => {
  const branchId = getCanteenBranchId(req);
  const {
    paymentType,
    items,
    accountId,
    personType,
    studentId,
    userId,
    cashAmount,
    creditAmount,
    lossAmount,
    businessDate,
    dispatchId,
    idempotencyKey,
    creditAllocations,
  } = req.body;

  // Idempotent replay: a settled dispatch with this key is returned verbatim,
  // never re-deducted from stock or re-charged to credit accounts.
  const key = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : undefined;
  if (key !== undefined && (!key || key.length > 128)) {
    res.status(400).json({ success: false, message: 'idempotencyKey must be a non-empty string up to 128 characters' });
    return;
  }
  if (key) {
    const replay = await canteenService.findSettledDispatchByIdempotencyKey(branchId, key);
    if (replay) {
      res.status(200).json({ success: true, data: replay, replayed: true });
      return;
    }
  }

  if (cashAmount != null || creditAmount != null || lossAmount != null || businessDate != null) {
    const data = await canteenService.createSaleWithPaymentSplit(
      branchId,
      {
        items: items || [],
        cashAmount: Number(cashAmount) || 0,
        creditAmount: Number(creditAmount) || 0,
        lossAmount: lossAmount == null ? 0 : Number(lossAmount),
        businessDate: businessDate || undefined,
        dispatchId: dispatchId || undefined,
        idempotencyKey: key,
        accountId,
        personType,
        studentId,
        userId,
        creditAllocations: Array.isArray(creditAllocations) ? creditAllocations : undefined,
      },
      getCanteenUserId(req),
    );
    if ((data as any)?.replayed) {
      res.status(200).json({ success: true, data: (data as any).dispatch, replayed: true });
      return;
    }
    res.status(201).json({ success: true, data });
    return;
  }

  if (!paymentType || !Object.values(CanteenSalePaymentType).includes(paymentType)) {
    res.status(400).json({ success: false, message: 'paymentType must be CASH, CREDIT, or LOSS' });
    return;
  }
  const data = await canteenService.createSale(
    branchId,
    { paymentType, items: items || [], accountId, personType, studentId, userId },
    getCanteenUserId(req),
  );
  res.status(201).json({ success: true, data });
}));

router.get('/sales', requireCanteenSales, asyncHandler(async (req, res) => {
  const data = await canteenService.listSales(
    getCanteenBranchId(req),
    req.query.date as string | undefined,
  );
  res.json({ success: true, data });
}));

router.get('/summary', requireCanteenSales, asyncHandler(async (req, res) => {
  const date = (req.query.date as string) || new Date().toISOString().slice(0, 10);
  const data = await canteenService.getDailySummary(getCanteenBranchId(req), date);
  res.json({ success: true, data });
}));

router.get('/summary/range', requireCanteenSales, asyncHandler(async (req, res) => {
  const days = Number(req.query.days) || 30;
  const data = await canteenService.getRangeSummary(getCanteenBranchId(req), days);
  res.json({ success: true, data });
}));

// ─── Admin-only catalog & ledger ──────────────────────────────────

router.use(requireCanteenAdmin);

router.get('/categories', asyncHandler(async (req, res) => {
  const data = await canteenService.listCategories(getCanteenBranchId(req));
  res.json({ success: true, data });
}));

router.post('/categories', asyncHandler(async (req, res) => {
  const { name } = req.body;
  if (!name?.trim()) {
    res.status(400).json({ success: false, message: 'name is required' });
    return;
  }
  const data = await canteenService.createCategory(getCanteenBranchId(req), name);
  res.status(201).json({ success: true, data });
}));

router.patch('/categories/:id', asyncHandler(async (req, res) => {
  const data = await canteenService.updateCategory(
    getCanteenBranchId(req),
    req.params.id,
    req.body,
  );
  res.json({ success: true, data });
}));

router.get('/suppliers', asyncHandler(async (req, res) => {
  const data = await canteenService.listSuppliers(getCanteenBranchId(req));
  res.json({ success: true, data });
}));

router.get('/suppliers/:id', asyncHandler(async (req, res) => {
  const detail = req.query.detail === 'true';
  if (detail) {
    const data = await canteenService.getSupplierDetail(getCanteenBranchId(req), req.params.id);
    res.json({ success: true, data });
    return;
  }
  const data = await canteenService.getSupplier(getCanteenBranchId(req), req.params.id);
  res.json({ success: true, data });
}));

router.get('/suppliers/:id/restock-purchases', asyncHandler(async (req, res) => {
  const data = await canteenService.listSupplierRestockPurchases(
    getCanteenBranchId(req),
    req.params.id,
  );
  res.json({ success: true, data });
}));

router.post('/suppliers', asyncHandler(async (req, res) => {
  const { name, contactNumber, note } = req.body;
  if (!name?.trim()) {
    res.status(400).json({ success: false, message: 'name is required' });
    return;
  }
  const data = await canteenService.createSupplier(
    getCanteenBranchId(req),
    { name, contactNumber, note },
    getCanteenUserId(req),
  );
  res.status(201).json({ success: true, data });
}));

router.patch('/suppliers/:id', asyncHandler(async (req, res) => {
  const data = await canteenService.updateSupplier(
    getCanteenBranchId(req),
    req.params.id,
    req.body,
  );
  res.json({ success: true, data });
}));

router.get('/suppliers/:id/payments', asyncHandler(async (req, res) => {
  const data = await canteenService.listSupplierPayments(
    getCanteenBranchId(req),
    req.params.id,
  );
  res.json({ success: true, data });
}));

router.post('/suppliers/:id/payments', asyncHandler(async (req, res) => {
  const { amount, direction, note } = req.body;
  if (!amount || amount <= 0) {
    res.status(400).json({ success: false, message: 'amount must be positive' });
    return;
  }
  if (!direction || !Object.values(CanteenSupplierPaymentDirection).includes(direction)) {
    res.status(400).json({ success: false, message: 'Invalid payment direction' });
    return;
  }
  const data = await canteenService.logSupplierPayment(
    getCanteenBranchId(req),
    req.params.id,
    { amount, direction, note },
    getCanteenUserId(req),
  );
  res.status(201).json({ success: true, data });
}));

router.post('/products', asyncHandler(async (req, res) => {
  const { categoryId, supplierId, name, unitPrice, boxPrice, unitsPerBox, stockBoxes, stockUnits, lowStockThreshold } = req.body;
  if (!categoryId || !name?.trim() || unitPrice == null) {
    res.status(400).json({ success: false, message: 'categoryId, name, and unitPrice are required' });
    return;
  }
  const data = await canteenService.createProduct(
    getCanteenBranchId(req),
    { categoryId, supplierId, name, unitPrice, boxPrice, unitsPerBox, stockBoxes, stockUnits, lowStockThreshold },
    getCanteenUserId(req),
  );
  res.status(201).json({ success: true, data });
}));

router.patch('/products/:id', asyncHandler(async (req, res) => {
  const data = await canteenService.updateProduct(
    getCanteenBranchId(req),
    req.params.id,
    req.body,
  );
  res.json({ success: true, data });
}));

router.delete('/products/:id', asyncHandler(async (req, res) => {
  const data = await canteenService.deactivateProduct(getCanteenBranchId(req), req.params.id);
  res.json({ success: true, data });
}));

router.post('/restock-purchases', asyncHandler(async (req, res) => {
  const { supplierId, items, note, paidImmediately } = req.body;
  if (!supplierId || !items?.length) {
    res.status(400).json({ success: false, message: 'supplierId and items are required' });
    return;
  }
  const data = await canteenService.createRestockPurchase(
    getCanteenBranchId(req),
    { supplierId, items, note, paidImmediately },
    getCanteenUserId(req),
  );
  res.status(201).json({ success: true, data });
}));

router.get('/restock-purchases', asyncHandler(async (req, res) => {
  const data = await canteenService.listRestockPurchases(getCanteenBranchId(req));
  res.json({ success: true, data });
}));

router.post('/accounts', asyncHandler(async (req, res) => {
  const { personType, studentId, userId } = req.body;
  if (!personType || !Object.values(CanteenPersonType).includes(personType)) {
    res.status(400).json({ success: false, message: 'personType is required' });
    return;
  }
  const data = await canteenService.createAccount(
    getCanteenBranchId(req),
    { personType, studentId, userId },
    getCanteenUserId(req),
  );
  res.status(201).json({ success: true, data });
}));

router.post('/accounts/:id/payments', asyncHandler(async (req, res) => {
  const { amountPaid, note } = req.body;
  if (!amountPaid || amountPaid <= 0) {
    res.status(400).json({ success: false, message: 'amountPaid must be positive' });
    return;
  }
  const data = await canteenService.recordAccountPayment(
    getCanteenBranchId(req),
    req.params.id,
    { amountPaid, note },
    getCanteenUserId(req),
  );
  res.status(201).json({ success: true, data });
}));

export default router;
