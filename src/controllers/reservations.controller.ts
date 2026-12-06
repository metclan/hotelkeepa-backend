import { currentCheckedInStay, lockBookingRooms, roomBookingOverlap } from "../lib/reservation-availability.js";
import { markExpiredBookings } from "../lib/booking-no-show.js";
import { recordActivity } from "../lib/activity-log.js";
import { z } from "zod";
import { Request, Response } from "express";
import { Prisma, PrismaClient } from "../generated/prisma/client.js";
import { PaymentStatus, ReservationRoomStatus, RoomStatus } from "../generated/prisma/enums.js";
import { hotelDayRange, hotelStay } from "../utils/hotel-day-range.js";
import { sendTelegramError } from "../utils/telegram.js";
import { generatesIds } from "../utils/generateIds.js";
import { formatPaymentMethod } from "../utils/payment-format.js";
import { renderPrintInvoice } from "../lib/print-invoice.js";
import { bookingPrintSchema, readPrintSettings } from "../lib/print-settings.js";

const prisma = new PrismaClient();

const formatCurrency = (value: unknown, currency: string) =>
  new Intl.NumberFormat("en-NG", {
    style: "currency",
    currency,
  }).format(Number(value ?? 0));

const formatReceiptDate = (value: Date, timeZone: string) =>
  new Intl.DateTimeFormat("en-NG", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone,
  }).format(value);

const staySelect = {
  hotelBusinessDate: true,
  stayNights: true,
  location: { select: { timezone: true } },
} satisfies Prisma.ReservationSelect;

function withStay<T extends {
  arrivalDate: Date;
  departureDate: Date;
  hotelBusinessDate: Date | null;
  stayNights: number | null;
  location: { timezone: string };
}>({ location, stayNights, hotelBusinessDate, ...booking }: T) {
  const stay = stayNights != null && hotelBusinessDate
    ? { stayNights, hotelBusinessDate }
    : hotelStay(booking.arrivalDate, booking.departureDate, location.timezone);
  return {
    ...booking,
    hotelBusinessDate: stay.hotelBusinessDate.toISOString().slice(0, 10),
    stayNights: stay.stayNights,
  };
}

export const bookingSchema = z
  .object({
    customerId: z.string().trim().min(1, "Guest is required"),
    reservationDate: z.string().trim().refine(value => Number.isFinite(Date.parse(value)), "Enter a valid reservation date"),
    arrivalDate: z.string().trim().min(1, "Arrival date and time is required"),
    autoCheckIn: z.boolean().default(false),
    departureDate: z
      .string()
      .trim()
      .min(1, "Departure date and time is required"),
    totalAmount: z.number().min(0, "Total amount cannot be negative"),
    payments: z
      .array(
        z.object({
          paymentMethodId: z.string(),
          amount: z.number().min(0, "Amount must be non-negative"),
          isChange: z.boolean().default(false),
        }),
      )
      .min(1, "At least one payment method is required"),
    notes: z.string().trim().optional(),
    rooms: z
      .array(
        z.object({
          roomId: z.string().trim().min(1),
          nights: z.number().int().min(1),
          pricePerNight: z.number().min(0),
          adults: z.number().int().min(0),
          children: z.number().int().min(0),
        }),
      )
      .min(1, "Select at least one room"),
  })
  .refine(
    (values) => new Date(values.departureDate) > new Date(values.arrivalDate),
    {
      message: "Departure must be after arrival",
      path: ["departureDate"],
    },
  );
// Validation schema for pagination
const reservationPaginationSchema = z.object({
  limit: z
    .string()
    .optional()
    .transform((val) => (val ? parseInt(val) : 10)),
  page: z
    .string()
    .optional()
    .transform((val) => (val ? parseInt(val) : 1)),
  search: z.string().trim().optional(),
  status: z.enum(ReservationRoomStatus).optional(),
  paymentStatus: z.union([z.enum(PaymentStatus), z.literal("outstanding")]).optional(),
  arrival: z.literal("today").optional(),
  checkout: z.literal("today").optional(),
  dateField: z.enum(["reservationDate", "arrivalDate", "departureDate"]).optional(),
  dateFrom: z.iso.datetime().optional(),
  dateBefore: z.iso.datetime().optional(),
  userId: z.string().trim().min(1).max(191).optional(),
}).refine(({ dateField, dateFrom, dateBefore }) =>
  (!(dateFrom || dateBefore) || Boolean(dateField)) &&
  (!dateFrom || !dateBefore || Date.parse(dateFrom) < Date.parse(dateBefore))
);

export const createBooking = async (req: Request, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      res.status(401).json({ messgae: "Unauthorized" });
      return;
    }
    const result = bookingSchema.safeParse(req.body);
    if (!result.success) {
      res.status(400).json({
        message: "Validation failed",
        errors: result.error.issues.map((issue) => ({
          field: issue.path.join("."),
          message: issue.message,
        })),
      });
      return;
    }
    const {
      customerId,
      reservationDate,
      arrivalDate,
      departureDate,
      totalAmount,
      payments,
      rooms,
      notes,
      autoCheckIn,
    } = result.data;
    // Check for availability of rooms
    const roomIds = rooms.map((r: { roomId: string }) => r.roomId);
    const paymentIds = [...new Set(payments.map((payment) => payment.paymentMethodId))];
    const [guest, selectedRooms, paymentMethodCount, hotel] = await Promise.all([
      prisma.customer.findFirst({ where: { id: customerId, businessId: user.businessId, locationId: user.locationId } }),
      prisma.room.findMany({ where: { id: { in: roomIds }, locationId: user.locationId }, select: { id: true, status: true } }),
      prisma.customLabels.count({ where: { id: { in: paymentIds }, locationId: user.locationId, type: "payment", isActive: true } }),
      prisma.location.findUnique({ where: { id: user.locationId }, select: { timezone: true, hotelDayStart: true } }),
    ]);
    if (!hotel || !guest || selectedRooms.length !== roomIds.length || paymentMethodCount !== paymentIds.length) {
      res.status(400).json({ message: "Guest, rooms and payment methods must belong to the selected hotel" });
      return;
    }
    const arrival = new Date(arrivalDate);
    const departure = new Date(departureDate);
    if (autoCheckIn && departure <= new Date()) {
      res.status(400).json({ message: "Cannot check in after the scheduled departure time." });
      return;
    }
    const bookingDay = hotelStay(new Date(reservationDate), departure, hotel.timezone).hotelBusinessDate;
    const actualArrivalDay = hotelStay(arrival, departure, hotel.timezone).hotelBusinessDate;
    if (actualArrivalDay < bookingDay) {
      res.status(400).json({ message: "Arrival must be on or after the reservation date", errors: [{ field: "arrivalDate", message: "Arrival must be on or after the reservation date" }] });
      return;
    }
    const stay = hotelStay(arrival, departure, hotel.timezone, hotel.hotelDayStart);
    const expectedTotal = rooms.reduce((total, room) => total.plus(new Prisma.Decimal(room.pricePerNight).times(stay.stayNights)), new Prisma.Decimal(0));
    if (rooms.some(room => room.nights !== stay.stayNights) || !expectedTotal.toDecimalPlaces(2).equals(new Prisma.Decimal(totalAmount).toDecimalPlaces(2))) {
      res.status(400).json({ message: "The booking total does not match the hotel stay. Refresh the booking and review the selected dates." });
      return;
    }

    const maintenanceRoomIds = selectedRooms.filter(room => room.status === "maintenance").map(room => room.id);
    if (maintenanceRoomIds.length) {
      res.status(409).json({ message: "Rooms under maintenance cannot be booked.", unavailableRooms: maintenanceRoomIds });
      return;
    }

    const newReservation = await prisma.$transaction(async (tx) => {
      const lockedRooms = await lockBookingRooms(tx, user.locationId, roomIds);
      const conflictingRooms = await tx.reservationLine.findMany({
        where: { ...roomBookingOverlap(user.locationId, arrival, departure), roomId: { in: roomIds } },
        select: { roomId: true },
      });
      const blocked = [...new Set([
        ...lockedRooms.filter(room => room.status === "maintenance" || (autoCheckIn && room.status === "occupied")).map(room => room.id),
        ...conflictingRooms.map(line => line.roomId),
      ])];
      if (lockedRooms.length !== roomIds.length || blocked.length) return { unavailableRooms: blocked };
      // Increment the booking count
      const increment = await tx.documentSequence.upsert({
        where: {
          locationId_transactionType: {
            locationId: user.locationId!,
            transactionType: "reservation",
          },
        },
        update: { currentNumber: { increment: 1 } },
        create: {
          currentNumber: 1,
          transactionType: "reservation",
          locationId: user.locationId,
        },
      });
      const bookingNumber = generatesIds({
        type: "BK",
        count: increment.currentNumber,
      });
      const { totalAmountPaid, paymentStatus, inboundPayments } =
        formatPaymentMethod({
          totalAmount,
          payments,
        });
      // Create a new reservation
      const newReservation = await tx.reservation.create({
        data: {
          locationId: user.locationId,
          bookingNumber,
          userId: user.id,
          notes,
          customerId,
          reservationDate,
          paymentStatus,
          arrivalDate,
          departureDate,
          ...stay,
          totalAmount,
        },
      });
      // Create reservation lines
      await Promise.all(
        rooms.map(async (item) => {
          // Add the reservation line
          await tx.reservationLine.create({
            data: {
              reservationId: newReservation.id,
              numberOfAdults: item.adults,
              numberOfChildren: item.children,
              ...(autoCheckIn
                ? { checkInDate: arrivalDate, status: "checked_in" }
                : {}),
              roomId: item.roomId,
              pricePerNight: item.pricePerNight,
            },
          });
          // Change room status if the reservation is today
          if (autoCheckIn) {
            await tx.room.update({
              where: { id: item.roomId },
              data: { status: "occupied" },
            });
          }
        }),
      );

      // Create payments and payment allocations
      await tx.payment.create({
        data: {
          locationId: user.locationId,
          contactType: "customer",
          createdById: user.id,
          amount: totalAmountPaid,
          direction: "ingoing",
          contactId: customerId,
          paymentDate: reservationDate,
          reference: bookingNumber,
          paymentMethods: {
            create: inboundPayments.map(({ paymentMethodId, amount }) => ({
              paymentMethodId,
              amount,
            })),
          },
          allocations: {
            create: {
              amountApplied: totalAmountPaid,
              transactionId: newReservation.id,
              transactionType: "reservation",
              allocationType: "reservation",
            },
          },
        },
      });
      await recordActivity(tx, user, "Booking created", "Booking", newReservation.id, bookingNumber, roomIds);
      return { bookingNumber, reservationId: newReservation.id };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    if ("unavailableRooms" in newReservation) {
      res.status(409).json({ message: "Some rooms are unavailable for the selected dates.", ...newReservation });
      return;
    }
    res.status(200).json({
      message: "Created room successfully",
      data: { ...newReservation },
    });
  } catch (error) {
    sendTelegramError(
      error instanceof Error ? error : new Error(String(error)),
      {
        endpoint: "/api/v1/reservations",
        method: "POST",
        requestBody: req.body,
      },
    );
    res.status(500).json({
      message: "Failed to create reservation",
    });
  }
};

export async function fetchBookingUsers(req: Request, res: Response) {
  const locationId = req.user?.locationId;
  if (!locationId) { res.sendStatus(403); return; }
  const search = z.string().trim().max(191).default("").safeParse(req.query.search);
  if (!search.success) { res.status(400).json({ message: "Invalid staff search." }); return; }
  const data = await prisma.user.findMany({
    where: { name: search.data ? { contains: search.data } : undefined, reservations: { some: { locationId } } },
    select: { id: true, name: true },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    take: 100,
  });
  res.json({ data });
}

export const fetchReservations = async (req: Request, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      res.status(401).json({ messgae: "Unauthorized" });
      return;
    }
    const parsed = reservationPaginationSchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ message: "Invalid booking filters" });
      return;
    }

    const { search, limit, page, status, paymentStatus, arrival, checkout, dateField, dateFrom, dateBefore, userId } = parsed.data;
    await markExpiredBookings(prisma, user.locationId);
    const skip = (page - 1) * limit;
    const lineStatus = checkout === "today" ? ReservationRoomStatus.checked_in : status;
    const where: Prisma.ReservationWhereInput = {
      locationId: user.locationId,
      userId,
      paymentStatus: paymentStatus === "outstanding" ? { in: [PaymentStatus.due, PaymentStatus.partially_paid] } : paymentStatus,
      ...(lineStatus && { reservationLines: { some: { status: lineStatus } } }),
    };

    if (arrival || checkout) {
      const hotel = await prisma.location.findUnique({
        where: { id: user.locationId },
        select: { timezone: true, hotelDayStart: true },
      });
      const { start, end } = hotelDayRange(new Date(), hotel?.timezone ?? "Africa/Lagos", arrival ? hotel?.hotelDayStart : undefined);
      if (arrival) where.arrivalDate = { gte: start, lt: end };
      if (checkout) where.departureDate = { gte: start, lt: end };
    }

    if (dateField && (dateFrom || dateBefore)) {
      where.AND = [{
        [dateField]: {
          gte: dateFrom ? new Date(dateFrom) : undefined,
          lt: dateBefore ? new Date(dateBefore) : undefined,
        },
      }];
    }

    if (search) {
      where.OR = [
        { bookingNumber: { contains: search } },
        { customer: { firstName: { contains: search } } },
        { customer: { lastName: { contains: search } } },
        { customer: { phone: { contains: search } } },
        { reservationLines: { some: { status: lineStatus, room: { roomNumber: { contains: search } } } } },
      ];
    }
    const select = {
      id: true,
      bookingNumber: true,
      paymentStatus: true,
      totalAmount: true,
      reservationDate: true,
      user: { select: { name: true } },
      arrivalDate: true,
      departureDate: true,
      reservationLines: { select: { status: true, checkInDate: true, checkOutDate: true } },
      ...staySelect,
      customer: { select: { id: true, firstName: true, lastName: true, phone: true } },
    } satisfies Prisma.ReservationSelect;
    const query = {
      orderBy: [checkout ? { departureDate: "asc" } : arrival ? { arrivalDate: "asc" } : { reservationDate: "desc" }, { id: "asc" }],
      skip,
      take: limit,
      where,
    } satisfies Prisma.ReservationFindManyArgs;
    const bookings = checkout
      ? prisma.reservation.findMany({
          ...query,
          select: {
            ...select,
            reservationLines: {
              where: { status: ReservationRoomStatus.checked_in },
              orderBy: { room: { roomNumber: "asc" } },
              select: { id: true, status: true, room: { select: { roomNumber: true } } },
            },
          },
        }).then(rows => rows.map(({ reservationLines, ...reservation }) => ({
          ...reservation,
          reservationLines,
          checkedInRooms: reservationLines.map(line => ({
            id: line.id,
            roomNumber: line.room.roomNumber,
          })),
        })))
      : prisma.reservation.findMany({ ...query, select });
    const [reservations, total] = await Promise.all([
      bookings,
      prisma.reservation.count({ where }),
    ]);
    res.status(200).json({
      data: reservations.map(withStay),
      pagination: {
        limit,
        page,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    sendTelegramError(
      error instanceof Error ? error : new Error(String(error)),
      {
        endpoint: "/api/v1/reservations",
        method: "GET",
        requestBody: req.body,
      },
    );
    res.status(500).json({
      message: "Failed to fetch reservation",
    });
  }
};

export const fetchReservationCalendar = async (req: Request, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      res.status(401).json({ message: "Unauthorized" });
      return;
    }

    const start = typeof req.query.start === "string" ? new Date(req.query.start) : null;
    const end = typeof req.query.end === "string" ? new Date(req.query.end) : null;
    if (!start || !end || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
      res.status(400).json({ message: "Enter a valid calendar date range" });
      return;
    }

    const filters = z.object({
      roomTypeId: z.string().trim().optional(),
      status: z.enum(RoomStatus).optional(),
      search: z.string().trim().optional(),
    }).safeParse(req.query);
    if (!filters.success) {
      res.status(400).json({ message: "Invalid calendar filters" });
      return;
    }
    const { roomTypeId, status, search } = filters.data;
    await markExpiredBookings(prisma, user.locationId);
    const [rooms, roomTypes] = await Promise.all([
      prisma.room.findMany({
        where: {
          locationId: user.locationId,
          roomTypeId,
          status,
          ...(search && { roomNumber: { contains: search } }),
        },
        orderBy: [{ floor: "asc" }, { roomNumber: "asc" }],
        select: {
          id: true,
          roomNumber: true,
          floor: true,
          status: true,
          roomType: { select: { id: true, name: true } },
          reservationLines: {
            where: {
              status: { not: "cancelled" },
              reservation: {
                arrivalDate: { lt: end },
                departureDate: { gt: start },
              },
            },
            orderBy: { reservation: { arrivalDate: "asc" } },
            select: {
              id: true,
              status: true,
              checkInDate: true,
              checkOutDate: true,
              reservation: {
                select: {
                  id: true,
                  bookingNumber: true,
                  arrivalDate: true,
                  departureDate: true,
                  ...staySelect,
                  customer: { select: { firstName: true, lastName: true, phone: true } },
                },
              },
            },
          },
        },
      }),
      prisma.roomType.findMany({
        where: { locationId: user.locationId, rooms: { some: { locationId: user.locationId } } },
        orderBy: [{ name: "asc" }, { id: "asc" }],
        select: { id: true, name: true },
      }),
    ]);

    res.status(200).json({
      data: {
        start: start.toISOString(),
        end: end.toISOString(),
        roomTypes,
        rooms: rooms.map(({ reservationLines, ...room }) => ({
          ...room,
          stays: reservationLines.map(({ reservation, ...line }) => ({ ...line, ...withStay(reservation) })),
        })),
      },
    });
  } catch (error) {
    sendTelegramError(error instanceof Error ? error : new Error(String(error)), {
      endpoint: "/api/v1/reservations/calendar",
      method: "GET",
      requestQuery: req.query,
    });
    res.status(500).json({ message: "Failed to load reservation calendar" });
  }
};
export const fetchCurrentRoomReservation = async (req: Request, res: Response) => {
  const locationId = req.user?.locationId;
  if (!locationId) {
    res.status(403).json({ message: "Select a hotel to view room bookings." });
    return;
  }

  try {
    const currentStay = currentCheckedInStay(new Date());
    const line = await prisma.reservationLine.findFirst({
      where: {
        ...currentStay,
        roomId: String(req.params.roomId),
        room: { locationId, status: "occupied" },
        reservation: { ...currentStay.reservation, locationId },
      },
      orderBy: [{ checkInDate: "desc" }, { createdAt: "desc" }, { id: "asc" }],
      select: { reservationId: true },
    });
    if (!line) {
      res.status(404).json({ message: "No checked-in booking found for this room." });
      return;
    }
    res.json(line);
  } catch (error) {
    sendTelegramError(error instanceof Error ? error : new Error(String(error)), {
      endpoint: "/api/v1/reservations/current-room/:roomId",
      method: "GET",
    });
    res.status(500).json({ message: "Failed to load the room’s current booking." });
  }
};

export const fetchReservationById = async (req: Request, res: Response) => {
  const { reservationId } = req.params;
  try {
    const user = req.user;
    if (!user) {
      res.status(401).json({ messgae: "Unauthorized" });
      return;
    }
    if (!reservationId) {
      res.status(400).json({ message: "Reservation ID required " });
      return;
    }
    await markExpiredBookings(prisma, user.locationId, new Date(), { reservationId: String(reservationId) });
    const fetchReservation = await prisma.reservation.findUnique({
      where: { id: reservationId.toString(), locationId: user.locationId },
      select: {
        id: true,
        bookingNumber: true,
        paymentStatus: true,
        totalAmount: true,
        reservationDate: true,
        notes: true,
        updatedAt: true,
        reservationLines: {
          select: {
            id: true,
            roomId: true,
            checkInDate: true,
            checkOutDate: true,
            numberOfChildren: true,
            numberOfAdults: true,
            pricePerNight: true,
            status: true,
            room: {
              select: {
                id: true,
                roomNumber: true,
                status: true,
                floor: true,
                roomTypeId: true,
                roomType: { select: { id: true, name: true, pricePerNight: true, maxAdults: true, maxChildren: true, maxOccupancy: true } },
              },
            },
          },
        },
        user: {
          select: {
            name: true,
          },
        },
        arrivalDate: true,
        departureDate: true,
        ...staySelect,
        customer: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            phone: true,
            isWalking: true,
          },
        },
      },
    });
    if (!fetchReservation) {
      res.status(403).json({ message: "Reservation not found " });
      return;
    }
    const { paid, hasPayments } = await reservationPayments(prisma, fetchReservation.id, user.locationId);
    res.status(200).json({ data: { ...withStay(fetchReservation), amountPaid: paid, hasPayments } });
  } catch (error) {
    sendTelegramError(
      error instanceof Error ? error : new Error(String(error)),
      {
        endpoint: `/api/v1/reservations/${reservationId}`,
        method: "GET",
      },
    );
    res.status(500).json({
      message: "Failed to fetch reservation by id",
    });
  }
};

async function reservationPayments(
  db: Prisma.TransactionClient,
  reservationId: string,
  locationId: string,
) {
  const allocations = await db.paymentAllocation.findMany({
    where: { transactionType: "reservation", transactionId: reservationId, payment: { locationId } },
    select: { amountApplied: true, payment: { select: { direction: true } } },
  });
  const paid = allocations.reduce((sum, entry) => entry.payment.direction === "ingoing"
    ? sum.plus(entry.amountApplied)
    : sum.minus(entry.amountApplied), new Prisma.Decimal(0));
  return { paid, hasPayments: allocations.length > 0 };
}

async function getReservationBalance(db: Prisma.TransactionClient, reservationId: string, locationId: string, totalAmount: Prisma.Decimal) {
  const { paid } = await reservationPayments(db, reservationId, locationId);
  return Prisma.Decimal.max(totalAmount.minus(paid), 0);
}

const editBookingSchema = z.strictObject({
  updatedAt: z.iso.datetime(),
  notes: z.string().trim().max(191),
  payments: z.array(z.strictObject({
    paymentMethodId: z.string().min(1).max(191),
    amountCents: z.number().int().positive().max(9_999_999_999),
  })).max(100).optional(),
  stay: z.strictObject({
    customerId: z.string().min(1).max(191),
    arrivalDate: z.iso.datetime(),
    departureDate: z.iso.datetime(),
    rooms: z.array(z.strictObject({
      roomId: z.string().min(1).max(191),
      adults: z.number().int().min(0),
      children: z.number().int().min(0),
    })).min(1),
  }).optional(),
});

export const editBookingHandler = (db: PrismaClient) => async (req: Request, res: Response) => {
  const user = req.user;
  if (!user?.locationId) { res.sendStatus(403); return; }
  const parsed = editBookingSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ message: "Check the booking details and try again." }); return; }
  const id = String(req.params.reservationId);
  const { updatedAt, notes, stay, payments } = parsed.data;
  if (payments !== undefined && !user.isOwner && !req.locationAdmin && !req.permissions?.includes("bookings:payments:receive")) {
    res.status(403).json({ message: "You do not have permission to change booking payments." });
    return;
  }
  if (payments && new Set(payments.map(payment => payment.paymentMethodId)).size !== payments.length) {
    res.status(400).json({ message: "Enter one amount for each payment method." });
    return;
  }
  const fail = (status: number, message: string, unavailableRooms: string[] = []) => ({
    status, body: { message, unavailableRooms },
  });

  try {
    const result = await db.$transaction(async tx => {
      const [locked] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM Reservation WHERE id = ${id} AND locationId = ${user.locationId} FOR UPDATE
      `;
      if (!locked) return fail(404, "Booking not found.");
      await tx.$queryRaw`SELECT id FROM ReservationLine WHERE reservationId = ${id} ORDER BY id FOR UPDATE`;
      const booking = await tx.reservation.findUniqueOrThrow({
        where: { id },
        include: { reservationLines: { orderBy: { room: { roomNumber: "asc" } } }, location: { select: { timezone: true, hotelDayStart: true } } },
      });
      if (booking.updatedAt.toISOString() !== updatedAt) return fail(409, "This booking has changed. Reload it before saving.");
      const originalRooms = booking.reservationLines.map(line => line.roomId);
      const linesByRoom = new Map(booking.reservationLines.map(line => [line.roomId, line]));
      const roomIds = stay?.rooms.map(room => room.roomId) ?? originalRooms;
      if (stay && new Set(roomIds).size !== roomIds.length) return fail(400, "Select each room only once.");
      const arrival = stay ? new Date(stay.arrivalDate) : booking.arrivalDate;
      const departure = stay ? new Date(stay.departureDate) : booking.departureDate;
      const arrivalChanged = +arrival !== +booking.arrivalDate;
      const departureChanged = +departure !== +booking.departureDate;
      const guestChanged = Boolean(stay && stay.customerId !== booking.customerId);
      const assignmentChanged = roomIds.length !== originalRooms.length || roomIds.some(roomId => !linesByRoom.has(roomId));
      const roomsChanged = assignmentChanged || Boolean(stay?.rooms.some(room => {
        const line = linesByRoom.get(room.roomId);
        return line && ((line.numberOfAdults ?? 0) !== room.adults || (line.numberOfChildren ?? 0) !== room.children);
      }));
      const stayChanged = arrivalChanged || departureChanged || guestChanged || roomsChanged;

      const notesChanged = (booking.notes ?? "") !== notes;
      if (!stayChanged && !notesChanged && payments === undefined) {
        return { status: 200, body: { id, bookingNumber: booking.bookingNumber } };
      }
      const datesChanged = arrivalChanged || departureChanged;
      const pricingChanged = datesChanged || assignmentChanged;
      const { paid } = await reservationPayments(tx, id, user.locationId);
      const replacementAmount = payments?.reduce(
        (sum, payment) => sum.plus(new Prisma.Decimal(payment.amountCents).div(100)), new Prisma.Decimal(0),
      );
      if (replacementAmount?.greaterThan(99_999_999.99)) return fail(400, "The payment total exceeds the supported amount.");

      let existingPayments: { id: string; paymentDate: Date }[] = [];
      if (payments !== undefined) {
        const records = await tx.payment.findMany({
          where: { locationId: user.locationId, allocations: { some: { transactionType: "reservation", transactionId: id } } },
          orderBy: [{ paymentDate: "asc" }, { id: "asc" }],
          select: { id: true, paymentDate: true,
            paymentMethods: { select: { paymentMethodId: true } },
            allocations: { select: { transactionType: true, transactionId: true } },
          },
        });
        if (records.some(record => record.allocations.some(allocation => allocation.transactionType !== "reservation" || allocation.transactionId !== id))) {
          return fail(409, "A payment is shared with another transaction and cannot be replaced from this booking.");
        }
        const previousMethods = new Set(records.flatMap(record => record.paymentMethods.map(method => method.paymentMethodId)));
        const newMethodIds = payments.map(payment => payment.paymentMethodId).filter(methodId => !previousMethods.has(methodId));
        if (newMethodIds.length && await tx.customLabels.count({
          where: { id: { in: newMethodIds }, locationId: user.locationId, type: "payment", isActive: true },
        }) !== newMethodIds.length) return fail(400, "Choose active payment methods for this hotel.");
        existingPayments = records;
      }

      let totalAmount = booking.totalAmount;
      let changes: Prisma.ReservationUncheckedUpdateInput = { notes };
      if (stay && stayChanged) {
        const now = new Date();
        if (arrival >= departure) return fail(400, "Departure must be after arrival.");
        const rescheduledToFuture = datesChanged && arrival > now;
        const { timezone, hotelDayStart } = booking.location;

        const roomLocks = await lockBookingRooms(tx, user.locationId, [...new Set([...originalRooms, ...roomIds])]);
        const availableRoomIds = new Set(roomLocks.map(room => room.id));
        if (roomIds.some(roomId => !availableRoomIds.has(roomId))) return fail(400, "Select rooms belonging to this hotel.");
        const removedLines = booking.reservationLines.filter(line => !roomIds.includes(line.roomId));
        const addedRooms = stay.rooms.filter(room => !linesByRoom.has(room.roomId));
        const replacements = new Map(addedRooms.map((room, index) => [room.roomId, removedLines[index]]));
        const transferredOccupancy = rescheduledToFuture
          ? []
          : addedRooms.filter(room => replacements.get(room.roomId)?.status === "checked_in");
        const occupiedTargets = new Set(transferredOccupancy.map(room => room.roomId));
        const conflictSelect = { roomId: true, room: { select: { roomNumber: true } } } as const;
        const conflicts = datesChanged || assignmentChanged ? await tx.reservationLine.findMany({
          where: {
            OR: [
              { ...roomBookingOverlap(user.locationId, arrival, departure, id), roomId: { in: roomIds } },
              ...addedRooms.flatMap(room => {
                const previous = replacements.get(room.roomId);
                if (!previous || (previous.status !== "checked_in" && previous.status !== "checked_out")) return [];
                if (rescheduledToFuture && previous.status === "checked_in") return [];
                const actualStart = previous.checkInDate ?? booking.arrivalDate;
                const actualEnd = previous.status === "checked_in" && now > departure
                  ? now : previous.checkOutDate ?? departure;
                return actualEnd > actualStart
                  ? [{ ...roomBookingOverlap(user.locationId, actualStart, actualEnd, id), roomId: room.roomId }]
                  : [];
              }),
              ...(occupiedTargets.size ? [{ reservationId: { not: id }, status: "checked_in" as const, roomId: { in: [...occupiedTargets] } }] : []),
            ],
          },
          select: conflictSelect,
        }) : [];
        const maintenance = datesChanged || assignmentChanged ? roomLocks.filter(room => {
          if (!roomIds.includes(room.id) || room.status !== "maintenance") return false;
          const line = linesByRoom.get(room.id) ?? replacements.get(room.id);
          const needsReservation = !line || line.status === "reserved" || line.status === "no_show" ||
            line.status === null || (rescheduledToFuture && line.status === "checked_in");
          return occupiedTargets.has(room.id) || (departure > now && needsReservation);
        }) : [];
        if (maintenance.length || conflicts.length) {
          const numbers = [...new Set(conflicts.map(line => line.room.roomNumber))];
          const message = numbers.length
            ? `Room ${numbers.join(", ")} overlaps another booking for these dates. Change the dates or select another room.`
            : "Rooms under maintenance cannot be booked.";
          return fail(409, message, [...new Set([...maintenance.map(room => room.id), ...conflicts.map(line => line.roomId)])]);
        }

        if (guestChanged) {
          if (!await tx.customer.findFirst({ where: { id: stay.customerId, locationId: user.locationId, businessId: user.businessId } })) {
            return fail(400, "Select a guest belonging to this hotel.");
          }
        }
        const catalog = await tx.room.findMany({
          where: { id: { in: roomIds }, locationId: user.locationId },
          select: { id: true, roomNumber: true, roomType: { select: { pricePerNight: true, maxAdults: true, maxChildren: true, maxOccupancy: true } } },
        });
        const catalogByRoom = new Map(catalog.map(room => [room.id, room]));
        const stayInfo = !datesChanged && booking.stayNights != null && booking.hotelBusinessDate
          ? { stayNights: booking.stayNights, hotelBusinessDate: booking.hotelBusinessDate }
          : hotelStay(arrival, departure, timezone, hotelDayStart);
        if (pricingChanged) totalAmount = new Prisma.Decimal(0);
        const editedRooms = [];
        for (const room of stay.rooms) {
          const existing = linesByRoom.get(room.roomId);
          const { roomType, roomNumber } = catalogByRoom.get(room.roomId)!;
          const occupancyChanged = !existing || (existing.numberOfAdults ?? 0) !== room.adults || (existing.numberOfChildren ?? 0) !== room.children;
          const maxAdults = roomType.maxAdults ?? 0;
          const maxChildren = roomType.maxChildren ?? 0;
          const maxOccupancy = roomType.maxOccupancy ?? maxAdults + maxChildren;
          if (occupancyChanged && (room.adults > maxAdults || room.children > maxChildren || room.adults + room.children > maxOccupancy)) {
            return fail(400, `Occupancy exceeds the limit for room ${roomNumber}.`);
          }
          const pricePerNight = existing?.pricePerNight ?? roomType.pricePerNight;
          if (pricingChanged) totalAmount = totalAmount.plus(pricePerNight.times(stayInfo.stayNights));
          editedRooms.push({ room, existing, pricePerNight });
        }
        if (totalAmount.greaterThan(99_999_999.99)) return fail(400, "The booking total exceeds the supported amount.");
        if (pricingChanged && replacementAmount === undefined && paid.greaterThan(totalAmount)) {
          return fail(409, "The new total is below the recorded payments. Correct the payments before saving.");
        }
        const droppedLineIds = removedLines.slice(addedRooms.length).map(line => line.id);
        if (droppedLineIds.length) await tx.reservationLine.deleteMany({ where: { reservationId: id, id: { in: droppedLineIds } } });
        for (const { room, existing, pricePerNight } of editedRooms) {
          const guests = { numberOfAdults: room.adults, numberOfChildren: room.children };
          const previous = existing ?? replacements.get(room.roomId);
          if (previous) {
            const resetCheckIn = rescheduledToFuture && previous.status === "checked_in";
            const rescheduledNoShow = datesChanged && departure > now && previous.status === "no_show" && !previous.checkInDate;
            if (roomsChanged || resetCheckIn || rescheduledNoShow) {
              await tx.reservationLine.update({ where: { id: previous.id }, data: {
                ...guests, roomId: room.roomId, pricePerNight,
                ...(resetCheckIn || rescheduledNoShow ? { status: "reserved" } : {}),
                ...(resetCheckIn ? { checkInDate: null, checkOutDate: null } : {}),
              } });
            }
          } else await tx.reservationLine.create({ data: { reservationId: id, roomId: room.roomId, pricePerNight, ...guests } });
        }
        const vacatedRooms = (rescheduledToFuture ? booking.reservationLines : removedLines)
          .filter(line => line.status === "checked_in").map(line => line.roomId);
        if (vacatedRooms.length) await tx.room.updateMany({
          where: { id: { in: vacatedRooms }, locationId: user.locationId, status: "occupied", reservationLines: { none: { status: "checked_in" } } },
          data: { status: "maintenance" },
        });
        if (occupiedTargets.size) await tx.room.updateMany({
          where: { id: { in: [...occupiedTargets] }, locationId: user.locationId },
          data: { status: "occupied" },
        });
        changes = { ...changes, customerId: stay.customerId, arrivalDate: arrival, departureDate: departure, totalAmount, ...stayInfo };
      }

      if (guestChanged && stay && payments === undefined) {
        await tx.payment.updateMany({
          where: {
            locationId: user.locationId, contactType: "customer", contactId: booking.customerId,
            allocations: {
              some: { transactionType: "reservation", transactionId: id },
              every: { transactionType: "reservation", transactionId: id },
            },
          },
          data: { contactId: stay.customerId },
        });
      }

      if (payments !== undefined && replacementAmount !== undefined) {
        if (existingPayments.length) await tx.payment.deleteMany({
          where: { locationId: user.locationId, id: { in: existingPayments.map(payment => payment.id) } },
        });
        if (payments.length) {
          await tx.payment.create({ data: {
            locationId: user.locationId, contactType: "customer", contactId: stay?.customerId ?? booking.customerId,
            direction: "ingoing", amount: replacementAmount, createdById: user.id,
            paymentDate: existingPayments[0]?.paymentDate ?? new Date(), reference: booking.bookingNumber,
            paymentMethods: { create: payments.map(payment => ({
              paymentMethodId: payment.paymentMethodId, amount: new Prisma.Decimal(payment.amountCents).div(100),
            })) },
            allocations: { create: { transactionType: "reservation", transactionId: id, allocationType: "reservation", amountApplied: replacementAmount } },
          } });
        }
        await recordActivity(tx, user, "Booking payments replaced", "Booking", id, booking.bookingNumber, [...originalRooms, ...roomIds]);
      }
      if (pricingChanged || payments !== undefined) {
        const applied = replacementAmount ?? paid;
        changes.paymentStatus = applied.greaterThanOrEqualTo(totalAmount) ? "paid" : applied.greaterThan(0) ? "partially_paid" : "due";
      }
      await tx.reservation.update({ where: { id }, data: changes });
      if (stayChanged || notesChanged) {
        await recordActivity(tx, user, "Booking edited", "Booking", id, booking.bookingNumber, [...originalRooms, ...roomIds]);
      }
      return { status: 200, body: { id, bookingNumber: booking.bookingNumber } };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15_000 });
    res.status(result.status).json(result.body);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034") {
      res.status(409).json({ message: "Room availability changed while saving. Review the booking and try again." });
      return;
    }
    console.error("Could not edit booking", error instanceof Error ? error.name : "Unknown error");
    res.status(500).json({ message: "Could not save booking changes." });
  }
};

export const editBooking = editBookingHandler(prisma);

export const fetchReservationBalance = async (req: Request, res: Response) => {
  const locationId = req.user?.locationId;
  if (!locationId) {
    res.status(403).json({ message: "Select a hotel to view the booking balance." });
    return;
  }
  try {
    const reservation = await prisma.reservation.findUnique({
      where: { id: String(req.params.reservationId), locationId },
      select: { id: true, totalAmount: true, paymentStatus: true },
    });
    if (!reservation) {
      res.status(404).json({ message: "Booking not found." });
      return;
    }
    const balance = await getReservationBalance(prisma, reservation.id, locationId, reservation.totalAmount);
    res.json({ balance, paymentStatus: reservation.paymentStatus });
  } catch (error) {
    sendTelegramError(error instanceof Error ? error : new Error(String(error)), { endpoint: "/api/v1/reservations/:id/payment-balance", method: "GET" });
    res.status(500).json({ message: "Could not load the booking balance." });
  }
};

const receivePaymentSchema = z.object({
  paymentId: z.uuid(),
  methods: z.array(z.object({
    paymentMethodId: z.string().min(1),
    amountCents: z.number().int().positive().max(9_999_999_999),
  })).min(1),
});

export const receiveReservationPayment = async (req: Request, res: Response) => {
  const user = req.user;
  if (!user?.locationId) {
    res.status(403).json({ message: "Select a hotel to receive a booking payment." });
    return;
  }
  const input = receivePaymentSchema.safeParse(req.body);
  if (!input.success || new Set(input.data.methods.map(method => method.paymentMethodId)).size !== input.data.methods.length) {
    res.status(400).json({ message: "Enter a positive amount for each selected payment method." });
    return;
  }

  const reservationId = String(req.params.reservationId);
  const { paymentId, methods } = input.data;
  const amount = methods.reduce((sum, method) => sum.plus(new Prisma.Decimal(method.amountCents).div(100)), new Prisma.Decimal(0));
  try {
    const result = await prisma.$transaction(async tx => {
      const [reservation] = await tx.$queryRaw<{
        id: string; customerId: string; bookingNumber: string | null; totalAmount: Prisma.Decimal;
        paymentStatus: PaymentStatus;
      }[]>`
        SELECT id, customerId, bookingNumber, totalAmount, paymentStatus FROM Reservation
        WHERE id = ${reservationId} AND locationId = ${user.locationId} FOR UPDATE
      `;
      if (!reservation) return { status: 404, body: { message: "Booking not found." } };
      const balance = await getReservationBalance(tx, reservation.id, user.locationId, reservation.totalAmount);
      const existingPayment = await tx.payment.findUnique({
        where: { id: paymentId, locationId: user.locationId, allocations: { some: { transactionId: reservationId, transactionType: "reservation" } } },
        select: { id: true },
      });
      if (existingPayment) return { status: 200, body: { balance, paymentStatus: reservation.paymentStatus } };
      if (reservation.paymentStatus === "paid" || balance.isZero()) {
        return { status: 409, body: { message: "This booking has no outstanding balance.", balance } };
      }
      if (amount.gt(balance)) {
        return { status: 409, body: { message: "Payment exceeds the current booking balance.", balance } };
      }
      const activeMethods = await tx.customLabels.count({
        where: { id: { in: methods.map(method => method.paymentMethodId) }, locationId: user.locationId, type: "payment", isActive: true },
      });
      if (activeMethods !== methods.length) {
        return { status: 400, body: { message: "Select active payment methods for this hotel." } };
      }
      await tx.payment.create({
        data: {
          id: paymentId,
          locationId: user.locationId,
          contactType: "customer",
          contactId: reservation.customerId,
          createdById: user.id,
          amount,
          direction: "ingoing",
          paymentDate: new Date(),
          reference: reservation.bookingNumber,
          paymentMethods: {
            create: methods.map(method => ({
              paymentMethodId: method.paymentMethodId,
              amount: new Prisma.Decimal(method.amountCents).div(100),
            })),
          },
          allocations: {
            create: { amountApplied: amount, transactionId: reservationId, transactionType: "reservation", allocationType: "reservation" },
          },
        },
      });
      const remaining = balance.minus(amount);
      const paymentStatus = remaining.isZero() ? "paid" : "partially_paid";
      await tx.reservation.update({ where: { id: reservationId, locationId: user.locationId }, data: { paymentStatus } });
      const rooms = await tx.reservationLine.findMany({ where: { reservationId }, select: { roomId: true } });
      await recordActivity(tx, user, "Booking payment received", "Booking", reservationId, reservation.bookingNumber, rooms.map(room => room.roomId));
      return { status: 200, body: { balance: remaining, paymentStatus } };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    res.status(result.status).json(result.body);
  } catch (error) {
    sendTelegramError(error instanceof Error ? error : new Error(String(error)), { endpoint: "/api/v1/reservations/:id/payment", method: "POST" });
    res.status(500).json({ message: "Could not record the booking payment." });
  }
};

export const fetchReservationPayment = async (req: Request, res: Response) => {
  const { reservationId } = req.params;
  try {
    const user = req.user;
    if (!user) {
      res.status(401).json({ messgae: "Unauthorized" });
      return;
    }
    if (!reservationId) {
      res.status(400).json({ message: "Reservation ID required " });
      return;
    }
    const fetchReservationPayment = await prisma.payment.findMany({
      where: {
        locationId: user.locationId,
        allocations: {
          some: {
            transactionType: "reservation",
            transactionId: reservationId.toString(),
          },
        },
      },
      select: {
        paymentDate: true,
        amount: true,
        direction: true,
        paymentMethods: {
          select: {
            amount: true,
            paymentMethodId: true,
            customLabels: {
              select: {
                label: true,
              },
            },
          },
        },
      },
    });
    if (!fetchReservationPayment) {
      res.status(403).json({ message: "Reservation not found " });
      return;
    }
    res.status(200).json({ data: fetchReservationPayment });
  } catch (error) {
    sendTelegramError(
      error instanceof Error ? error : new Error(String(error)),
      {
        endpoint: `/api/v1/reservations/${reservationId}`,
        method: "GET",
      },
    );
    res.status(500).json({
      message: "Failed to fetch reservation by id",
    });
  }
};

export const deleteReservation = async (req: Request, res: Response) => {
  const { reservationId } = req.params;
  try {
    const user = req.user;
    if (!user) {
      res.status(401).json({ messgae: "Unauthorized" });
      return;
    }
    if (!reservationId) {
      res.status(400).json({ message: "Reservation ID required " });
      return;
    }
    const fetchReservation = await prisma.reservation.findUnique({
      where: { id: reservationId.toString(), locationId: user.locationId },
    });
    if (!fetchReservation) {
      res.status(403).json({ message: "Reservation not found " });
      return;
    }
    // Create delete reservation transaction
    await prisma.$transaction(async (tx) => {
      const rooms = await tx.reservationLine.findMany({ where: { reservationId: fetchReservation.id }, select: { roomId: true } });
      const deleted = await tx.reservation.delete({
        where: { id: fetchReservation.id, locationId: user.locationId },
      });
      await recordActivity(tx, user, "Booking deleted", "Booking", deleted.id, deleted.bookingNumber, rooms.map(room => room.roomId));
      // Delete payments
      await tx.payment.deleteMany({
        where: {
          locationId: user.locationId,
          allocations: {
            some: {
              transactionType: "reservation",
              transactionId: reservationId.toString(),
            },
          },
        },
      });
    });
    res.status(200).json({ message: "Deleted successfully" });
  } catch (error) {
    sendTelegramError(
      error instanceof Error ? error : new Error(String(error)),
      {
        endpoint: `/api/v1/reservations/${reservationId}`,
        method: "DELETE",
      },
    );
    res.status(500).json({
      message: "Failed to delete reservation by id",
    });
  }
};
export const printBookingReceipt = async (req: Request, res: Response) => {
  const { reservationId } = req.params;
  try {
    const user = req.user;
    if (!user) {
      res.status(401).json({ messgae: "Unauthorized" });
      return;
    }
    if (!reservationId) {
      res.status(400).json({ message: "Reservation ID required " });
      return;
    }
    const [paymentInformation, reservationInformation, locationInformation] =
      await Promise.all([
        prisma.payment.findMany({
          where: {
            locationId: user.locationId,
            allocations: {
              some: {
                transactionType: "reservation",
                transactionId: reservationId.toString(),
              },
            },
          },
          select: {
            direction: true,
            allocations: {
              where: { transactionType: "reservation", transactionId: String(reservationId) },
              select: { amountApplied: true },
            },
            paymentMethods: {
              select: {
                customLabels: {
                  select: {
                    label: true,
                  },
                },
              },
            },
          },
        }),
        prisma.reservation.findUnique({
          where: { id: reservationId.toString(), locationId: user.locationId },
          select: {
            id: true,
            bookingNumber: true,
            totalAmount: true,
            reservationDate: true,
            user: {
              select: {
                name: true,
              },
            },
            arrivalDate: true,
            departureDate: true,
            ...staySelect,
            customer: {
              select: {
                firstName: true,
                lastName: true,
                phone: true,
              },
            },
            reservationLines: {
              select: {
                pricePerNight: true,
                room: {
                  select: {
                    roomNumber: true,
                  },
                },
              },
            },
          },
        }),
        prisma.location.findUnique({
          where: {
            id: user.locationId,
          },
          select: {
            name: true,
            address: true,
            city: true,
            state: true,
            phone: true,
            logo: true,
            timezone: true,
            bookingPrintSettings: true,
            receiptTitle: true,
            receiptFooter: true,
            business: { select: { currency: { select: { code: true } } } },
          },
        }),
      ]);
    if (!reservationInformation || !locationInformation) {
      res.status(403).json({ message: "Reservation not found " });
      return;
    }
    const { stayNights: numberOfNights, hotelBusinessDate } = withStay(reservationInformation);
    const paid = paymentInformation.reduce((sum, payment) => {
      const applied = payment.allocations.reduce((amount, allocation) => amount.plus(allocation.amountApplied), new Prisma.Decimal(0));
      return payment.direction === "ingoing" ? sum.plus(applied) : sum.minus(applied);
    }, new Prisma.Decimal(0));
    const paymentMethods = [...new Set(paymentInformation.flatMap((payment) =>
      payment.paymentMethods.map((method) => method.customLabels?.label ?? "Unknown"),
    ))].join(", ");
    const { name, address, city, state, phone, logo, timezone, business, receiptTitle, receiptFooter } = locationInformation;
    const settings = readPrintSettings(bookingPrintSchema, locationInformation.bookingPrintSettings);
    const currency = (value: unknown) => formatCurrency(value, business.currency?.code ?? "NGN");
    const date = (value: Date) => formatReceiptDate(value, timezone);
    const { customer, reservationDate, arrivalDate, departureDate, reservationLines, totalAmount } = reservationInformation;
    res.json(renderPrintInvoice({
      title: receiptTitle ?? (settings.format === "a4" ? "BOOKING INVOICE" : "BOOKING RECEIPT"),
      number: reservationInformation.bookingNumber ?? reservationInformation.id,
      hotel: {
        name,
        address: settings.showAddress ? [address, city, state].filter(Boolean).join(", ") : "",
        phone: settings.showPhone ? phone : null,
        logo: settings.showLogo ? logo : null,
      },
      details: [
        [["Booking date", date(reservationDate)], ["Booked by", settings.showStaff ? reservationInformation.user.name : null]],
        [
          ["Guest", settings.showGuest ? [customer.firstName, customer.lastName].filter(Boolean).join(" ") : null],
          ["Guest phone", settings.showGuestPhone ? customer.phone : null],
        ],
        settings.showStay ? [["Arrival", date(arrivalDate)], ["Departure", date(departureDate)], ["Nights", numberOfNights], ["Hotel day", hotelBusinessDate]] : [],
      ],
      columns: settings.showRooms ? ["Room", "Nightly rate", "Amount"] : [],
      lines: reservationLines.map((line) => [line.room.roomNumber, currency(line.pricePerNight), currency(line.pricePerNight.times(numberOfNights))]),
      total: currency(totalAmount),
      totals: settings.showPaymentDetails ? [
        ["Paid", currency(paid)],
        ["Balance due", currency(Prisma.Decimal.max(totalAmount.minus(paid), 0))],
        ["Payment methods", paymentMethods],
      ] : [],
      footer: settings.showFooter ? receiptFooter ?? "THANK YOU" : undefined,
    }, settings));
  } catch (error) {
    sendTelegramError(
      error instanceof Error ? error : new Error(String(error)),
      {
        endpoint: `/api/v1/reservations/${reservationId}`,
        method: "GET",
      },
    );
    res.status(500).json({
      message: "Failed to fetch reservation by id",
    });
  }
};
export const checkIn = async (req: Request, res: Response) => {
  const { reservationLineId } = req.params;
  try {
    const user = req.user;
    if (!user) {
      res.status(401).json({ messgae: "Unauthorized" });
      return;
    }
    if (!reservationLineId) {
      res.status(400).json({ message: "Reservation ID required " });
      return;
    }
    const reservationLine = await prisma.reservationLine.findUnique({
      where: {
        id: reservationLineId.toString(),
        reservation: { locationId: user.locationId },
      },
      select: {
        status: true,
        roomId: true,
        reservation: {
          select: {
            id: true,
            bookingNumber: true,
            departureDate: true,
            arrivalDate: true,
          },
        },
      },
    });
    if (!reservationLine) {
      res.status(403).json({ message: "Reservation not found for checkin" });
      return;
    }
    // already checkin in
    if (reservationLine.status === "checked_in") {
      res.status(400).json({ message: "Guest is already checked in " });
      return;
    }
    // already check out
    if (reservationLine.status === "checked_out") {
      res
        .status(400)
        .json({ message: "This reservation has already been checkout out" });
      return;
    }
    // cancelled
    if (reservationLine.status === "cancelled") {
      res
        .status(400)
        .json({ message: "Cannot check in a cancelled reservation" });
      return;
    }
    const now = new Date();
    if (reservationLine.status === "no_show" || now >= reservationLine.reservation.departureDate) {
      await markExpiredBookings(prisma, user.locationId, now, { reservationId: reservationLine.reservation.id });
      res.status(409).json({ message: "This room is marked as a no show. The scheduled departure time has passed." });
      return;
    }
    // early check-in warning
    const arrivalDate = new Date(reservationLine.reservation.arrivalDate);
    if (now < arrivalDate) {
      res
        .status(400)
        .json({ message: "Guest cannot check in before arrival date/time" });
      return;
    }
    const changed = await prisma.$transaction(async (tx) => {
      const line = await tx.reservationLine.updateMany({
        where: {
          id: reservationLineId.toString(),
          status: reservationLine.status,
          roomId: reservationLine.roomId,
          reservation: { locationId: user.locationId, arrivalDate: { lte: now }, departureDate: { gt: new Date() } },
        },
        data: {
          status: "checked_in",
          checkInDate: now,
        },
      });
      if (!line.count) return false;
      // update the room status to occupied
      await tx.room.update({
        where: { id: reservationLine.roomId },
        data: { status: "occupied" },
      });
      await recordActivity(tx, user, "Guest checked in", "Booking", reservationLine.reservation.id, reservationLine.reservation.bookingNumber, [reservationLine.roomId]);
      return true;
    });
    if (!changed) {
      await markExpiredBookings(prisma, user.locationId, new Date(), { reservationId: reservationLine.reservation.id });
      res.status(409).json({ message: "The booking status changed. Reload and try again." });
      return;
    }
    res.status(200).json({
      message: "Guest checked in successfully",
    });
  } catch (error) {
    sendTelegramError(
      error instanceof Error ? error : new Error(String(error)),
      {
        endpoint: `/api/v1/reservations/${reservationLineId}/checkin`,
        method: "POST",
      },
    );
    res.status(500).json({
      message: "Failed to check in guest",
    });
  }
};
export const checkOut = async (req: Request, res: Response) => {
  const { reservationLineId } = req.params;
  try {
    const user = req.user;
    if (!user) {
      res.status(401).json({ messgae: "Unauthorized" });
      return;
    }
    if (!reservationLineId) {
      res.status(400).json({ message: "Reservation ID required " });
      return;
    }
    const reservationLine = await prisma.reservationLine.findUnique({
      where: {
        id: reservationLineId.toString(),
        reservation: { locationId: user.locationId },
      },
      select: {
        status: true,
        roomId: true,
        reservation: {
          select: {
            id: true,
            bookingNumber: true,
            departureDate: true,
            arrivalDate: true,
          },
        },
      },
    });
    if (!reservationLine) {
      res.status(403).json({ message: "Reservation not found for checkin" });
      return;
    }
    // already check out
    if (reservationLine.status === "checked_out") {
      res
        .status(400)
        .json({ message: "This reservation has already been checkout out" });
      return;
    }
    // cancelled
    if (reservationLine.status === "cancelled") {
      res
        .status(400)
        .json({ message: "Cannot check in a cancelled reservation" });
      return;
    }
    if (reservationLine.status !== "checked_in") {
      await markExpiredBookings(prisma, user.locationId, new Date(), { reservationId: reservationLine.reservation.id });
      res.status(409).json({ message: "Only checked-in rooms can be checked out." });
      return;
    }
    const now = new Date();
    const changed = await prisma.$transaction(async (tx) => {
      const line = await tx.reservationLine.updateMany({
        where: { id: reservationLineId.toString(), status: reservationLine.status, roomId: reservationLine.roomId },
        data: {
          status: "checked_out",
          checkOutDate: now,
        },
      });
      if (!line.count) return false;
      // update the room status to maintainance
      await tx.room.update({
        where: { id: reservationLine.roomId },
        data: { status: "maintenance" },
      });
      await recordActivity(tx, user, "Guest checked out", "Booking", reservationLine.reservation.id, reservationLine.reservation.bookingNumber, [reservationLine.roomId]);
      return true;
    });
    if (!changed) {
      res.status(409).json({ message: "The booking status changed. Reload and try again." });
      return;
    }
    res.status(200).json({
      message: "Guest checked out successfully",
    });
  } catch (error) {
    sendTelegramError(
      error instanceof Error ? error : new Error(String(error)),
      {
        endpoint: `/api/v1/reservations/${reservationLineId}/checkin`,
        method: "POST",
      },
    );
    res.status(500).json({
      message: "Failed to check in guest",
    });
  }
};
