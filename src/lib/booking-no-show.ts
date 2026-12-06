import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import { recordActivity } from "./activity-log.js";

export async function markExpiredBookings(
  db: PrismaClient,
  locationId: string,
  now = new Date(),
  scope: { reservationId?: string; roomId?: string; customerId?: string } = {},
) {
  if (!locationId) return;
  const where: Prisma.ReservationLineWhereInput = {
    OR: [{ status: "reserved" }, { status: null }],
    checkInDate: null,
    roomId: scope.roomId,
    reservation: { id: scope.reservationId, customerId: scope.customerId, locationId, departureDate: { lte: now } },
  };
  const expired = await db.reservationLine.findMany({
    where,
    orderBy: [{ reservationId: "asc" }, { id: "asc" }],
    select: { id: true, roomId: true, reservation: { select: { id: true, bookingNumber: true } } },
  });
  if (!expired.length) return;

  await db.$transaction(async tx => {
    const changed = new Map<string, { reference: string | null; rooms: string[] }>();
    for (const line of expired) {
      const result = await tx.reservationLine.updateMany({
        where: { ...where, id: line.id },
        data: { status: "no_show" },
      });
      if (!result.count) continue;
      const booking = changed.get(line.reservation.id) ?? { reference: line.reservation.bookingNumber, rooms: [] };
      booking.rooms.push(line.roomId);
      changed.set(line.reservation.id, booking);
    }
    for (const [id, booking] of changed) {
      await recordActivity(tx, { id: "system", name: "System", locationId }, "Booking marked as no show", "Booking", id, booking.reference, booking.rooms);
    }
  });
}
