import { Prisma } from "../generated/prisma/client.js";

export function currentCheckedInStay(now: Date) {
  return {
    status: "checked_in",
    reservation: { arrivalDate: { lte: now } },
    OR: [{ checkInDate: { lte: now } }, { checkInDate: null }],
  } satisfies Prisma.ReservationLineWhereInput;
}

export function roomBookingOverlap(
  locationId: string, arrival: Date, departure: Date, excludeReservationId?: string,
): Prisma.ReservationLineWhereInput {
  return {
    reservationId: excludeReservationId ? { not: excludeReservationId } : undefined,
    reservation: { locationId },
    OR: [
      {
        OR: [{ status: "reserved" }, { status: null }],
        reservation: { arrivalDate: { lt: departure }, departureDate: { gt: arrival } },
      },
      {
        status: "checked_in",
        OR: [{ checkInDate: { lt: departure } }, { checkInDate: null, reservation: { arrivalDate: { lt: departure } } }],
        ...(arrival >= new Date() ? { reservation: { departureDate: { gt: arrival } } } : {}),
      },
      {
        status: "checked_out",
        OR: [{ checkInDate: { lt: departure } }, { checkInDate: null, reservation: { arrivalDate: { lt: departure } } }],
        AND: [{ OR: [{ checkOutDate: { gt: arrival } }, { checkOutDate: null, reservation: { departureDate: { gt: arrival } } }] }],
      },
    ],
  };
}

export function lockBookingRooms(tx: Prisma.TransactionClient, locationId: string, roomIds: string[]) {
  return tx.$queryRaw<{ id: string; status: string }[]>`
    SELECT id, status FROM Room
    WHERE locationId = ${locationId} AND id IN (${Prisma.join(roomIds)})
    ORDER BY id FOR UPDATE
  `;
}
