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
});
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

    const conflicts = await prisma.reservationLine.findMany({
      where: {
        roomId: { in: roomIds },
        status: { notIn: ["cancelled", "checked_out", "no_show"] },
        reservation: {
          AND: [
            { arrivalDate: { lt: new Date(departureDate) } },
            { departureDate: { gt: new Date(arrivalDate) } },
          ],
        },
      },
      select: {
        room: { select: { roomNumber: true, id: true } },
        reservation: { select: { arrivalDate: true, departureDate: true } },
      },
    });
    if (conflicts.length > 0) {
      const unaiablableRooms = [...new Set(conflicts.map((c) => c.room.id))];
      res.status(409).json({
        mesage: "Some rooms are unavailable for the selected dates",
        unaiablableRooms,
      });
      return;
    }
    // Create a reservation transaction
    const newReservation = await prisma.$transaction(async (tx) => {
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
      return { bookingNumber, reservationId: newReservation.id };
    });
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

    const { search, limit, page, status, paymentStatus, arrival, checkout } = parsed.data;
    const skip = (page - 1) * limit;
    const lineStatus = checkout === "today" ? ReservationRoomStatus.checked_in : status;
    const where: Prisma.ReservationWhereInput = {
      locationId: user.locationId,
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
              select: { id: true, room: { select: { roomNumber: true } } },
            },
          },
        }).then(rows => rows.map(({ reservationLines, ...reservation }) => ({
          ...reservation,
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
              status: { notIn: ["cancelled", "no_show"] },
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
    const line = await prisma.reservationLine.findFirst({
      where: {
        roomId: String(req.params.roomId),
        status: "checked_in",
        room: { locationId, status: "occupied" },
        reservation: { locationId },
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
    const fetchReservation = await prisma.reservation.findUnique({
      where: { id: reservationId.toString(), locationId: user.locationId },
      select: {
        id: true,
        bookingNumber: true,
        paymentStatus: true,
        totalAmount: true,
        reservationDate: true,
        reservationLines: {
          select: {
            id: true,
            checkInDate: true,
            checkOutDate: true,
            numberOfChildren: true,
            numberOfAdults: true,
            pricePerNight: true,
            status: true,
            room: {
              select: {
                roomNumber: true,
                roomType: {
                  select: {
                    name: true,
                  },
                },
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
          },
        },
      },
    });
    if (!fetchReservation) {
      res.status(403).json({ message: "Reservation not found " });
      return;
    }
    res.status(200).json({ data: withStay(fetchReservation) });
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

async function getReservationBalance(
  db: Prisma.TransactionClient,
  reservationId: string,
  locationId: string,
  totalAmount: Prisma.Decimal,
) {
  const allocations = await db.paymentAllocation.findMany({
    where: { transactionType: "reservation", transactionId: reservationId, payment: { locationId } },
    select: { amountApplied: true, payment: { select: { direction: true } } },
  });
  const paid = allocations.reduce((sum, entry) => entry.payment.direction === "ingoing"
    ? sum.plus(entry.amountApplied)
    : sum.minus(entry.amountApplied), new Prisma.Decimal(0));
  return Prisma.Decimal.max(totalAmount.minus(paid), 0);
}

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
        paymentMethods: {
          select: {
            amount: true,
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
      // Delete reservation
      await tx.reservation.delete({
        where: { id: reservationId.toString(), locationId: user.locationId },
      });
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
    const departureDate = new Date(reservationLine.reservation.departureDate);
    if (now >= departureDate) {
      res.status(400).json({ message: "Cannot check in after departure date" });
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
    await prisma.$transaction(async (tx) => {
      await tx.reservationLine.update({
        where: { id: reservationLineId.toString() },
        data: {
          status: "checked_in",
          checkInDate: now,
        },
      });
      // update the room status to occupied
      await tx.room.update({
        where: { id: reservationLine.roomId },
        data: { status: "occupied" },
      });
    });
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
    const now = new Date();
    await prisma.$transaction(async (tx) => {
      await tx.reservationLine.update({
        where: { id: reservationLineId.toString() },
        data: {
          status: "checked_out",
          checkOutDate: now,
        },
      });
      // update the room status to maintainance
      await tx.room.update({
        where: { id: reservationLine.roomId },
        data: { status: "maintenance" },
      });
      // Update the reservation departure date to checkout time and date
      await tx.reservation.update({
        where: { id: reservationLine.reservation.id.toString() },
        data: { departureDate: now },
      });
    });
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
