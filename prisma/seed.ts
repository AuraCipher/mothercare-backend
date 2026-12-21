/**
 * MCS-App comprehensive seed — clean school with demo data.
 *
 * Creates:
 *   • Branch + ACTIVE academic year (01 Nov 2026 → 01 Nov 2027)
 *   • 5 classes (Class 1–5), 10 students each (50 total)
 *   • 5 teachers, 1 staff member, 1 worker
 *   • CEO (ceo / ceo123) and branch admin (admin / admin123)
 *   • Student, teacher and staff attendance from AY start through today
 *   • Canteen: categories, supplier, products with stock + opening restock
 *   • Stationary: categories, supplier, products with stock + opening restock
 *
 * Idempotent: every entity is upserted or guarded by a findFirst check.
 * Usage: npm run db:seed  (or npx ts-node prisma/seed.ts)
 */

import {
  PrismaClient,
  Prisma,
  Role,
  BranchRole,
  AcademicYearStatus,
  StudentStatus,
  StationaryStockMovementType,
  CanteenSupplierPaymentDirection,
  StationarySupplierPaymentDirection,
} from '@prisma/client';
import bcrypt from 'bcryptjs';
import { getOrCreateBranchChatSettings } from '../src/modules/chat/services/chat-permissions.service';
import { ensureSchoolAnnouncementRoom } from '../src/modules/chat/services/chat-community.bootstrap';
import { ensureTeacherAnnouncementRoom } from '../src/modules/chat/services/staff-chat-bootstrap.service';
import { syncSchoolAnnouncementMembers, syncTeacherAnnouncementMembers } from '../src/modules/chat/services/chat-branch-settings.service';

const prisma = new PrismaClient();

// ─── Constants ──────────────────────────────────────────────────────────────

const BRANCH_NAME = 'Mother Care School';
const BRANCH_CODE = 'MCS-MAIN';
const CALENDAR_LABEL = '2026-2027';
const AY_START = new Date('2026-11-01T00:00:00+05:00');
const AY_END = new Date('2027-11-01T00:00:00+05:00');
const CLASS_COUNT = 5;
const STUDENTS_PER_CLASS = 10;

const PASSWORDS = {
  ceo: 'ceo123',
  admin: 'admin123',
  teacher: 'teacher123',
  staff: 'staff123',
  worker: 'worker123',
} as const;

const SUBJECTS = [
  { name: 'Mathematics', code: 'MATH' },
  { name: 'English', code: 'ENG' },
  { name: 'Urdu', code: 'URD' },
  { name: 'Science', code: 'SCI' },
  { name: 'Computer Science', code: 'CSC' },
];

const FEE_HEADS = [
  { name: 'Tuition Fee', category: 'MONTHLY', description: 'Monthly tuition fee' },
  { name: 'Transport Fee', category: 'MONTHLY', description: 'School transport' },
  { name: 'Lab Fee', category: 'MONTHLY', description: 'Science and computer labs' },
  { name: 'Library Fee', category: 'MONTHLY', description: 'Library membership' },
  { name: 'Exam Fee', category: 'TERM', description: 'Midterm and final examinations' },
  { name: 'Admission Fee', category: 'ONE_TIME', description: 'One-time admission charge' },
];

const CANTEEN_CATEGORIES = ['Snacks', 'Beverages'];
const CANTEEN_SUPPLIER = 'Daily Supplies Co.';
const CANTEEN_PRODUCTS = [
  { category: 'Snacks', name: 'Potato Chips', unitPrice: 50, boxPrice: 480, unitsPerBox: 10, stockUnits: 40, low: 10 },
  { category: 'Snacks', name: 'Biscuits', unitPrice: 30, boxPrice: 340, unitsPerBox: 12, stockUnits: 60, low: 10 },
  { category: 'Snacks', name: 'Samosas', unitPrice: 40, boxPrice: null, unitsPerBox: null, stockUnits: 80, low: 15 },
  { category: 'Beverages', name: 'Tea', unitPrice: 20, boxPrice: null, unitsPerBox: null, stockUnits: 100, low: 20 },
  { category: 'Beverages', name: 'Juice', unitPrice: 60, boxPrice: 340, unitsPerBox: 6, stockUnits: 30, low: 10 },
  { category: 'Beverages', name: 'Water Bottle', unitPrice: 20, boxPrice: null, unitsPerBox: null, stockUnits: 120, low: 20 },
];

const STATIONARY_CATEGORIES = ['Notebooks', 'Writing'];
const STATIONARY_SUPPLIER = 'Stationery Depot';
// Prices are stored in paise (integer).
const STATIONARY_PRODUCTS = [
  { category: 'Notebooks', name: 'Notebook A5', unitPrice: 5000, bundlePrice: 45000, unitsPerBundle: 10, stockBundles: 5, stockUnits: 20, low: 10 },
  { category: 'Notebooks', name: 'Notebook A4', unitPrice: 8000, bundlePrice: 72000, unitsPerBundle: 10, stockBundles: 4, stockUnits: 15, low: 10 },
  { category: 'Writing', name: 'Ball Pen (Blue)', unitPrice: 1500, bundlePrice: null, unitsPerBundle: null, stockBundles: 0, stockUnits: 200, low: 20 },
  { category: 'Writing', name: 'Pencil', unitPrice: 1000, bundlePrice: null, unitsPerBundle: null, stockBundles: 0, stockUnits: 150, low: 20 },
  { category: 'Writing', name: 'Eraser', unitPrice: 500, bundlePrice: null, unitsPerBundle: null, stockBundles: 0, stockUnits: 100, low: 20 },
  { category: 'Writing', name: 'Scale', unitPrice: 1200, bundlePrice: null, unitsPerBundle: null, stockBundles: 0, stockUnits: 80, low: 10 },
];

const money = (value: number) => new Prisma.Decimal(value);
const hash = (plain: string) => bcrypt.hash(plain, 12);

// ─── Core helpers ───────────────────────────────────────────────────────────

async function ensureBranch() {
  const existing = await prisma.branch.findUnique({ where: { code: BRANCH_CODE } });
  if (existing) return existing;
  const byName = await prisma.branch.findUnique({ where: { name: BRANCH_NAME } });
  if (byName) return byName;
  return prisma.branch.create({ data: { name: BRANCH_NAME, code: BRANCH_CODE, isActive: true } });
}

async function ensureCalendar() {
  await prisma.academicCalendar.updateMany({
    where: { isCurrent: true, label: { not: CALENDAR_LABEL } },
    data: { isCurrent: false },
  });
  const calendar = await prisma.academicCalendar.upsert({
    where: { label: CALENDAR_LABEL },
    update: { startDate: AY_START, endDate: AY_END, isCurrent: true },
    create: { label: CALENDAR_LABEL, startDate: AY_START, endDate: AY_END, isCurrent: true },
  });
  return calendar;
}

async function ensureAcademicYear(branchId: string, calendarId: string) {
  const existing = await prisma.academicYear.findFirst({ where: { branchId, calendarId } });
  if (existing) {
    return prisma.academicYear.update({
      where: { id: existing.id },
      data: { status: AcademicYearStatus.ACTIVE },
    });
  }
  return prisma.academicYear.create({
    data: { branchId, calendarId, status: AcademicYearStatus.ACTIVE },
  });
}

async function ensureUser(input: {
  username: string;
  name: string;
  password: string;
  role: Role;
  email?: string;
}) {
  const passwordHash = await hash(input.password);
  return prisma.user.upsert({
    where: { username: input.username },
    update: { name: input.name, passwordHash, role: input.role, status: 'active' },
    create: {
      username: input.username,
      name: input.name,
      passwordHash,
      role: input.role,
      email: input.email ?? `${input.username}@mcs.local`,
      status: 'active',
      isEmailVerified: true,
    },
  });
}

async function ensureBranchMember(branchId: string, userId: string, role: BranchRole) {
  return prisma.branchMember.upsert({
    where: { branchId_userId: { branchId, userId } },
    update: { role, isActive: true },
    create: { branchId, userId, role, isActive: true },
  });
}

async function ensureGroups(academicYearId: string) {
  const groups = [];
  for (let i = 1; i <= CLASS_COUNT; i++) {
    const name = `Class ${i}`;
    const existing = await prisma.group.findFirst({ where: { academicYearId, name, section: null } });
    if (existing) {
      groups.push(await prisma.group.update({
        where: { id: existing.id },
        data: { displayOrder: i, isActive: true, capacity: 60 },
      }));
    } else {
      groups.push(await prisma.group.create({
        data: { academicYearId, name, section: null, displayOrder: i, capacity: 60, isActive: true },
      }));
    }
  }
  return groups;
}

async function ensureSubjects(academicYearId: string) {
  const rows = [];
  for (const subject of SUBJECTS) {
    rows.push(await prisma.subject.upsert({
      where: { academicYearId_code: { academicYearId, code: subject.code } },
      update: { name: subject.name },
      create: { academicYearId, name: subject.name, code: subject.code },
    }));
  }
  return rows;
}

// ─── Domain seeders ─────────────────────────────────────────────────────────

async function ensureStudents(academicYearId: string, groups: Array<{ id: string; name: string }>) {
  const students: Array<{ id: string; groupId: string }> = [];
  for (const group of groups) {
    for (let roll = 1; roll <= STUDENTS_PER_CLASS; roll++) {
      const rollNumber = String(roll);
      const existing = await prisma.student.findFirst({
        where: { academicYearId, groupId: group.id, rollNumber },
      });
      if (existing) {
        students.push({ id: existing.id, groupId: existing.groupId ?? group.id });
        continue;
      }
      const created = await prisma.student.create({
        data: {
          academicYearId,
          groupId: group.id,
          name: `${group.name} — Student ${roll}`,
          rollNumber,
          admissionDate: AY_START,
          status: StudentStatus.ACTIVE,
          isActive: true,
        },
      });
      students.push({ id: created.id, groupId: group.id });
    }
  }
  for (const student of students) {
    await prisma.enrollment.upsert({
      where: { studentId_academicYearId: { studentId: student.id, academicYearId } },
      update: {},
      create: { studentId: student.id, academicYearId, groupId: student.groupId },
    });
  }
  return students;
}

async function ensureTeachers(branchId: string, academicYearId: string) {
  const subjects = await ensureSubjects(academicYearId);
  const groups = await prisma.group.findMany({ where: { academicYearId }, orderBy: { displayOrder: 'asc' } });

  for (const group of groups) {
    for (const subject of subjects) {
      await prisma.groupSubject.upsert({
        where: { groupId_subjectId: { groupId: group.id, subjectId: subject.id } },
        update: {},
        create: { groupId: group.id, subjectId: subject.id },
      });
    }
  }

  const teachers: Array<{ id: string }> = [];
  for (let i = 1; i <= CLASS_COUNT; i++) {
    const username = `teacher${i}`;
    const user = await ensureUser({
      username,
      name: `Teacher ${i}`,
      password: PASSWORDS.teacher,
      role: Role.teacher,
    });
    await prisma.teacherProfile.upsert({
      where: { userId: user.id },
      update: { employeeId: `MCS-TCH-${String(i).padStart(3, '0')}`, portalAccess: 'FULL' },
      create: {
        userId: user.id,
        employeeId: `MCS-TCH-${String(i).padStart(3, '0')}`,
        joiningDate: AY_START,
        portalAccess: 'FULL',
      },
    });
    await ensureBranchMember(branchId, user.id, BranchRole.teacher);

    const group = groups[i - 1];
    if (group) {
      for (const [index, subject] of subjects.entries()) {
        const exists = await prisma.teacherAssignment.findFirst({
          where: { academicYearId, teacherId: user.id, groupId: group.id, subjectId: subject.id },
        });
        if (!exists) {
          await prisma.teacherAssignment.create({
            data: {
              academicYearId,
              teacherId: user.id,
              groupId: group.id,
              subjectId: subject.id,
              isClassTeacher: index === 0,
            },
          });
        }
      }
    }
    teachers.push(user);
  }
  return teachers;
}

async function ensureStaff(branchId: string) {
  const staff = await ensureUser({
    username: 'staff1',
    name: 'Office Staff',
    password: PASSWORDS.staff,
    role: Role.management,
  });
  await prisma.staffProfile.upsert({
    where: { userId: staff.id },
    update: { workRole: 'Office Staff' },
    create: { userId: staff.id, workRole: 'Office Staff', employeeId: 'MCS-STF-001', joiningDate: AY_START },
  });
  const staffMember = await ensureBranchMember(branchId, staff.id, BranchRole.management);

  const worker = await ensureUser({
    username: 'worker1',
    name: 'Worker',
    password: PASSWORDS.worker,
    role: Role.management,
  });
  await prisma.staffProfile.upsert({
    where: { userId: worker.id },
    update: { workRole: 'Worker' },
    create: { userId: worker.id, workRole: 'Worker', employeeId: 'MCS-WRK-001', joiningDate: AY_START },
  });
  const workerMember = await ensureBranchMember(branchId, worker.id, BranchRole.worker);

  for (const member of [staffMember, workerMember]) {
    const tenure = await prisma.branchTenure.findFirst({ where: { branchMemberId: member.id, sequence: 1 } });
    if (!tenure) {
      await prisma.branchTenure.create({
        data: { branchMemberId: member.id, sequence: 1, joinedAt: AY_START },
      });
    }
  }

  return [staff, worker];
}

function attendanceDates() {
  const today = new Date();
  const end = new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()));
  const dates: Date[] = [];
  for (let d = new Date(Date.UTC(2026, 10, 1)); d <= end; d = new Date(d.getTime() + 86_400_000)) {
    dates.push(new Date(d));
  }
  return dates;
}

function statusFor(date: Date, seed: number) {
  if (date.getUTCDay() === 0) return 'holiday';
  const statuses = ['present', 'present', 'present', 'present', 'present', 'present', 'present', 'present', 'absent', 'late', 'leave', 'function'];
  const day = date.getTime() / 86_400_000;
  const value = Math.abs(Math.sin(seed * 12.9898 + day * 78.233) * 43758.5453) % 1;
  return statuses[Math.floor(value * statuses.length)];
}

async function ensureAttendance(
  academicYearId: string,
  students: Array<{ id: string }>,
  teachers: Array<{ id: string }>,
  staff: Array<{ id: string }>,
) {
  const dates = attendanceDates();
  for (const [index, date] of dates.entries()) {
    await prisma.attendance.createMany({
      data: students.map((student, i) => ({
        studentId: student.id,
        academicYearId,
        date,
        status: statusFor(date, index + i + 1),
      })),
      skipDuplicates: true,
    });
    await prisma.teacherAttendance.createMany({
      data: teachers.map((teacher, i) => ({
        teacherId: teacher.id,
        academicYearId,
        date,
        status: statusFor(date, i + 1),
      })),
      skipDuplicates: true,
    });
    await prisma.staffAttendance.createMany({
      data: staff.map((person, i) => ({
        staffUserId: person.id,
        academicYearId,
        date,
        status: statusFor(date, i + 1),
      })),
      skipDuplicates: true,
    });
  }
  return { days: dates.length, studentRows: dates.length * students.length };
}

async function ensureCanteen(branchId: string, createdById: string) {
  const categories = [];
  for (const name of CANTEEN_CATEGORIES) {
    categories.push(await prisma.canteenProductCategory.upsert({
      where: { branchId_name: { branchId, name } },
      update: { isActive: true },
      create: { branchId, name },
    }));
  }

  const supplier = await prisma.canteenSupplier.upsert({
    where: { branchId_name: { branchId, name: CANTEEN_SUPPLIER } },
    update: { isActive: true, contactNumber: '0300-0000001' },
    create: { branchId, name: CANTEEN_SUPPLIER, contactNumber: '0300-0000001' },
  });

  const products = [];
  for (const spec of CANTEEN_PRODUCTS) {
    const category = categories.find(c => c.name === spec.category)!;
    products.push(await prisma.canteenProduct.upsert({
      where: { branchId_categoryId_name: { branchId, categoryId: category.id, name: spec.name } },
      update: {
        unitPrice: money(spec.unitPrice),
        boxPrice: spec.boxPrice == null ? null : money(spec.boxPrice),
        unitsPerBox: spec.unitsPerBox,
        lowStockThreshold: spec.low,
        isActive: true,
      },
      create: {
        branchId,
        categoryId: category.id,
        supplierId: supplier.id,
        name: spec.name,
        unitPrice: money(spec.unitPrice),
        boxPrice: spec.boxPrice == null ? null : money(spec.boxPrice),
        unitsPerBox: spec.unitsPerBox,
        stockBoxes: 0,
        stockUnits: spec.stockUnits,
        lowStockThreshold: spec.low,
        isActive: true,
        createdById,
      },
    }));
  }

  const note = 'SEED: canteen opening stock';
  const existingRestock = await prisma.canteenRestockPurchase.findFirst({ where: { branchId, note } });
  if (!existingRestock) {
    const totalCost = CANTEEN_PRODUCTS.reduce((sum, p) => sum + p.stockUnits * p.unitPrice * 0.8, 0);
    await prisma.canteenRestockPurchase.create({
      data: {
        branchId,
        supplierId: supplier.id,
        totalCost: money(Math.round(totalCost * 100) / 100),
        note,
        createdById,
        items: {
          create: products.map((product, i) => ({
            productId: product.id,
            quantity: CANTEEN_PRODUCTS[i].stockUnits,
            unitCost: money(Math.round(CANTEEN_PRODUCTS[i].unitPrice * 0.8 * 100) / 100),
          })),
        },
      },
    });
    await prisma.canteenSupplier.update({
      where: { id: supplier.id },
      data: { balanceOwedToSupplier: money(Math.round(totalCost * 100) / 100) },
    });
  }

  return { categories: categories.length, products: products.length };
}

async function ensureStationary(branchId: string, createdById: string) {
  const categories = [];
  for (const name of STATIONARY_CATEGORIES) {
    categories.push(await prisma.stationaryCategory.upsert({
      where: { branchId_name: { branchId, name } },
      update: { isActive: true },
      create: { branchId, name },
    }));
  }

  const supplier = await prisma.stationarySupplier.upsert({
    where: { branchId_name: { branchId, name: STATIONARY_SUPPLIER } },
    update: { isActive: true, contactNumber: '0300-0000002' },
    create: { branchId, name: STATIONARY_SUPPLIER, contactNumber: '0300-0000002' },
  });

  const products = [];
  for (const spec of STATIONARY_PRODUCTS) {
    const category = categories.find(c => c.name === spec.category)!;
    products.push(await prisma.stationaryProduct.upsert({
      where: { branchId_categoryId_name: { branchId, categoryId: category.id, name: spec.name } },
      update: {
        unitPrice: spec.unitPrice,
        bundlePrice: spec.bundlePrice,
        unitsPerBundle: spec.unitsPerBundle,
        lowStockThreshold: spec.low,
        isActive: true,
      },
      create: {
        branchId,
        categoryId: category.id,
        supplierId: supplier.id,
        name: spec.name,
        unitPrice: spec.unitPrice,
        bundlePrice: spec.bundlePrice,
        unitsPerBundle: spec.unitsPerBundle,
        stockBundles: spec.stockBundles,
        stockUnits: spec.stockUnits,
        lowStockThreshold: spec.low,
        isActive: true,
      },
    }));
  }

  const note = 'SEED: stationary opening stock';
  const existingRestock = await prisma.stationaryRestockPurchase.findFirst({ where: { branchId, note } });
  if (!existingRestock) {
    const totalCost = STATIONARY_PRODUCTS.reduce(
      (sum, p) => sum + (p.stockUnits + p.stockBundles * (p.unitsPerBundle ?? 1)) * (p.unitPrice / 100),
      0,
    );
    await prisma.stationaryRestockPurchase.create({
      data: {
        branchId,
        supplierId: supplier.id,
        totalCost: money(Math.round(totalCost * 100) / 100),
        note,
        createdById,
        items: {
          create: products.map((product, i) => ({
            productId: product.id,
            quantity: STATIONARY_PRODUCTS[i].stockUnits
              + STATIONARY_PRODUCTS[i].stockBundles * (STATIONARY_PRODUCTS[i].unitsPerBundle ?? 1),
            unitCost: money(Math.round((STATIONARY_PRODUCTS[i].unitPrice / 100) * 100) / 100),
          })),
        },
      },
    });
    await prisma.stationarySupplier.update({
      where: { id: supplier.id },
      data: { balanceOwedToSupplier: money(Math.round(totalCost * 100) / 100) },
    });

    for (const [i, product] of products.entries()) {
      const spec = STATIONARY_PRODUCTS[i];
      const movement = await prisma.stationaryStockMovement.findFirst({ where: { productId: product.id, note } });
      if (!movement) {
        await prisma.stationaryStockMovement.create({
          data: {
            branchId,
            productId: product.id,
            movementType: StationaryStockMovementType.STOCK_IN,
            quantityBundles: spec.stockBundles,
            quantityUnits: spec.stockUnits,
            unitPriceSnapshot: spec.unitPrice,
            note,
            createdById,
          },
        });
      }
    }
  }

  return { categories: categories.length, products: products.length };
}

async function ensureFeeHeads() {
  let created = 0;
  for (const head of FEE_HEADS) {
    const existing = await prisma.feeHead.findFirst({ where: { name: head.name } });
    if (existing) continue;
    await prisma.feeHead.create({
      data: {
        name: head.name,
        category: head.category,
        description: head.description,
        isOptional: false,
        isActive: true,
      },
    });
    created++;
  }
  return { total: FEE_HEADS.length, created };
}

async function ensureChatBootstrap(branchId: string, academicYearId: string) {
  try {
    await getOrCreateBranchChatSettings(branchId);
    await ensureSchoolAnnouncementRoom(branchId, academicYearId);
    await ensureTeacherAnnouncementRoom(branchId, academicYearId);
    await syncSchoolAnnouncementMembers(branchId, academicYearId);
    await syncTeacherAnnouncementMembers(branchId, academicYearId);
    console.log('   Chat bootstrap: ok');
  } catch (error) {
    console.warn('   Chat bootstrap skipped:', error instanceof Error ? error.message : String(error));
  }
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main() {
  console.log('Seeding MCS-App…');

  const branch = await ensureBranch();
  const calendar = await ensureCalendar();
  const academicYear = await ensureAcademicYear(branch.id, calendar.id);
  console.log(`   Branch: ${branch.name} (${branch.code})`);
  console.log(`   Academic year: ${CALENDAR_LABEL} (${AcademicYearStatus.ACTIVE})`);

  const ceo = await ensureUser({ username: 'ceo', name: 'CEO', password: PASSWORDS.ceo, role: Role.super_admin });
  await ensureBranchMember(branch.id, ceo.id, BranchRole.branch_admin);

  const admin = await ensureUser({ username: 'admin', name: 'Branch Admin', password: PASSWORDS.admin, role: Role.management });
  await ensureBranchMember(branch.id, admin.id, BranchRole.branch_admin);
  console.log('   CEO + branch admin: ready');

  const groups = await ensureGroups(academicYear.id);
  const students = await ensureStudents(academicYear.id, groups);
  console.log(`   Classes: ${groups.length}, students: ${students.length}`);

  const teachers = await ensureTeachers(branch.id, academicYear.id);
  const staff = await ensureStaff(branch.id);
  console.log(`   Teachers: ${teachers.length}, staff: 1, worker: 1`);

  const attendance = await ensureAttendance(academicYear.id, students, teachers, staff);
  console.log(`   Attendance: ${attendance.days} days × ${students.length} students (+ teachers/staff)`);

  const canteen = await ensureCanteen(branch.id, admin.id);
  const stationary = await ensureStationary(branch.id, admin.id);
  console.log(`   Canteen: ${canteen.categories} categories, ${canteen.products} products`);
  console.log(`   Stationary: ${stationary.categories} categories, ${stationary.products} products`);

  const feeHeads = await ensureFeeHeads();
  console.log(`   Fee heads: ${feeHeads.total} (${feeHeads.created} new)`);

  await ensureChatBootstrap(branch.id, academicYear.id);

  console.log('\nSeed complete.');
  console.log('   CEO:          ceo / ceo123');
  console.log('   Branch admin: admin / admin123');
  console.log('   Teachers:     teacher1..teacher5 / teacher123');
  console.log('   Staff:        staff1 / staff123');
  console.log('   Worker:       worker1 / worker123');
}

if (require.main === module) {
  main()
    .catch((error) => {
      console.error('Seed failed:', error);
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}
