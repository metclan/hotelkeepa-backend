import type { Request, Response } from "express";
import { z } from "zod";
import { Prisma, PrismaClient } from "../generated/prisma/client.js";
import { markExpiredBookings } from "../lib/booking-no-show.js";

const db = new PrismaClient();
const profilePages = z.object({
  tab: z.enum(["summary", "reservations", "sales", "payments"]).default("summary"),
  bookingPage: z.coerce.number().int().min(1).max(100000).default(1),
  salesPage: z.coerce.number().int().min(1).max(100000).default(1),
});
export const guestDetailsSelect = {
  id: true, firstName: true, lastName: true, phone: true, isWalking: true,
  email: true, dateOfBirth: true, address: true, gender: true, idType: true,
  idNumber: true, nationality: true, occupation: true, createdAt: true, updatedAt: true,
} satisfies Prisma.CustomerSelect;

const paidForBooking = Prisma.sql`COALESCE((
  SELECT SUM(CASE WHEN p.direction = 'ingoing' THEN a.amountApplied ELSE -a.amountApplied END)
  FROM PaymentAllocation a JOIN Payment p ON p.id = a.paymentId
  WHERE a.transactionType = 'reservation' AND a.transactionId = r.id AND p.locationId = r.locationId
), 0)`;

export const guestProfileHandler = (database: PrismaClient) => async (req: Request, res: Response) => {
  const user = req.user;
  if (!user?.locationId) { res.sendStatus(403); return; }
  const pages = profilePages.safeParse(req.query);
  if (!pages.success) { res.status(400).json({ message: "Invalid activity page." }); return; }
  const { bookingPage, salesPage, tab } = pages.data;
  const customerId = String(req.params.id);
  const { locationId, businessId } = user;
  const isAdmin = Boolean(user.isOwner || req.locationAdmin);
  const canViewBookings = isAdmin || !!req.permissions?.includes("bookings:view");
  const canViewSales = isAdmin || !!req.permissions?.includes("sales:pos");
  const pageSize = 20;

  const customer = await database.customer.findFirst({
    where: { id: customerId, locationId, businessId, isDeleted: false },
    select: guestDetailsSelect,
  });
  if (!customer) { res.status(404).json({ message: "Guest not found." }); return; }
  if (canViewBookings) await markExpiredBookings(database, locationId, new Date(), { customerId });

  const data = await database.$transaction(async tx => {
    const bookings = canViewBookings && tab === "reservations" ? await tx.reservation.findMany({
      where: { customerId, locationId },
      orderBy: [{ reservationDate: "desc" }, { id: "desc" }],
      skip: (bookingPage - 1) * pageSize, take: pageSize,
      select: {
        id: true, bookingNumber: true, reservationDate: true, arrivalDate: true, departureDate: true, totalAmount: true,
        reservationLines: { select: { status: true, room: { select: { roomNumber: true } } }, orderBy: { room: { roomNumber: "asc" } } },
      },
    }) : null;

    const [bookingSummary] = canViewBookings ? await tx.$queryRaw<{
      count: bigint; paid: Prisma.Decimal; balance: Prisma.Decimal;
    }[]>`
      SELECT COUNT(*) AS count, COALESCE(SUM(paid), 0) AS paid,
        COALESCE(SUM(CASE WHEN cancelled THEN 0 ELSE GREATEST(totalAmount - paid, 0) END), 0) AS balance
      FROM (
        SELECT r.totalAmount, ${paidForBooking} AS paid,
          EXISTS (SELECT 1 FROM ReservationLine l WHERE l.reservationId = r.id)
            AND NOT EXISTS (SELECT 1 FROM ReservationLine l WHERE l.reservationId = r.id AND (l.status IS NULL OR l.status <> 'cancelled')) AS cancelled
        FROM Reservation r WHERE r.locationId = ${locationId} AND r.customerId = ${customerId}
      ) guest_bookings
    ` : [];
    const paidByBooking = new Map(bookings?.length ? (await tx.$queryRaw<{ id: string; paid: Prisma.Decimal }[]>`
      SELECT r.id, ${paidForBooking} AS paid FROM Reservation r
      WHERE r.locationId = ${locationId} AND r.id IN (${Prisma.join(bookings.map(booking => booking.id))})
    `).map(row => [row.id, row.paid]) : []);

    const accessibleDepartments = canViewSales && !isAdmin && !req.allDepartments ? await tx.department.findMany({
      where: { locationId, users: { some: { userId: user.id, isActive: true } } }, select: { id: true },
    }) : null;
    const salesWhere = {
      customerId, status: "paid", register: { locationId, ...(isAdmin ? {} : { userId: user.id }) },
      ...(accessibleDepartments ? { departmentId: { in: accessibleDepartments.map(department => department.id) } } : {}),
    } satisfies Prisma.PosOrderWhereInput;
    const sales = canViewSales && tab === "sales" ? await tx.posOrder.findMany({
      where: salesWhere,
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      skip: (salesPage - 1) * pageSize, take: pageSize,
      select: { id: true, receiptNumber: true, departmentId: true, updatedAt: true, total: true, items: true },
    }) : null;
    const salesSummary = canViewSales ? await tx.posOrder.aggregate({ where: salesWhere, _count: { _all: true }, _sum: { total: true } }) : null;
    const departments = sales?.length ? await tx.department.findMany({
      where: { locationId, id: { in: sales.map(sale => sale.departmentId) } },
      select: { id: true, name: true },
    }) : [];
    const departmentNames = new Map(departments.map(department => [department.id, department.name]));
    const guestReservationIds = tab === "payments" && canViewBookings ? (await tx.reservation.findMany({ where: { locationId, customerId }, select: { id: true } })).map(row => row.id) : [];
    const payments = guestReservationIds.length ? await tx.payment.findMany({
      where: { locationId, allocations: { some: { transactionType: "reservation", transactionId: { in: guestReservationIds } } } },
      orderBy: [{ paymentDate: "desc" }, { id: "desc" }], skip: (bookingPage - 1) * pageSize, take: pageSize,
      select: { id: true, direction: true, amount: true, paymentDate: true, reference: true, notes: true,
        paymentMethods: { select: { amount: true, customLabels: { select: { label: true } } } },
        allocations: { where: { transactionType: "reservation", transactionId: { in: guestReservationIds } }, select: { amountApplied: true, transactionId: true } } },
    }) : null;

    return {
      customer, pageSize,
      summary: {
        spent: bookingSummary || salesSummary ? new Prisma.Decimal(bookingSummary?.paid ?? 0).plus(salesSummary?._sum.total ?? 0) : null,
        bookingPaid: bookingSummary?.paid ?? null,
        balance: bookingSummary?.balance ?? null,
        salesPaid: salesSummary ? salesSummary._sum.total ?? new Prisma.Decimal(0) : null,
      },
      bookings: bookings?.map(booking => {
        const paid = paidByBooking.get(booking.id) ?? new Prisma.Decimal(0);
        const cancelled = booking.reservationLines.length > 0 && booking.reservationLines.every(line => line.status === "cancelled");
        return { ...booking, paid, balance: cancelled ? new Prisma.Decimal(0) : Prisma.Decimal.max(booking.totalAmount.minus(paid), 0) };
      }) ?? null,
      bookingCount: Number(bookingSummary?.count ?? 0),
      sales: sales?.map(sale => ({ ...sale, departmentName: departmentNames.get(sale.departmentId) ?? null })) ?? null,
      payments,
      saleCount: salesSummary?._count._all ?? 0,
      salesLimited: canViewSales && !isAdmin,
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

  res.json({ data });
};

export const fetchGuestProfile = guestProfileHandler(db);
