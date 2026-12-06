import assert from "node:assert/strict";
import { test } from "node:test";
import type { Request, Response } from "express";
import { editBookingHandler } from "../src/controllers/reservations.controller.js";
import { Prisma, type PrismaClient } from "../src/generated/prisma/client.js";

const day = 24 * 60 * 60 * 1000;

for (const { description, future, roomId } of [
  { description: "future arrival with the same room", future: true, roomId: "room-a" },
  { description: "future arrival with a replacement room", future: true, roomId: "room-b" },
  { description: "departure extension on an active stay", future: false, roomId: "room-a" },
]) {
  test(description, async () => {
    const now = Date.now();
    const updatedAt = new Date(now);
    const arrivalDate = new Date(now - day);
    const pricePerNight = new Prisma.Decimal(100);
    const booking = {
      updatedAt, arrivalDate, departureDate: new Date(now + day),
      customerId: "guest", notes: "", totalAmount: pricePerNight,
      location: { timezone: "Africa/Lagos", hotelDayStart: "00:00" },
      reservationLines: [{
        id: "line", roomId: "room-a", status: "checked_in", checkInDate: arrivalDate,
        numberOfAdults: 1, numberOfChildren: 0, pricePerNight,
      }],
    };
    const lineUpdates: Prisma.ReservationLineUpdateArgs[] = [];
    const roomUpdates: Prisma.RoomUpdateManyArgs[] = [];
    const tx = {
      $queryRaw: async () => [{ id: "room-a", status: "occupied" }, { id: "room-b", status: "available" }],
      reservation: { findUniqueOrThrow: async () => booking, update: async () => {} },
      paymentAllocation: { findMany: async () => [] },
      reservationLine: {
        findMany: async () => [],
        update: async (args: Prisma.ReservationLineUpdateArgs) => { lineUpdates.push(args); },
      },
      room: {
        findMany: async () => [{ id: roomId, roomNumber: "101", roomType: { pricePerNight, maxAdults: 2, maxChildren: 0 } }],
        updateMany: async (args: Prisma.RoomUpdateManyArgs) => { roomUpdates.push(args); },
      },
      activityLog: { create: async () => {} },
    };
    const db = { $transaction: async (callback: (client: typeof tx) => unknown) => callback(tx) } as unknown as PrismaClient;
    const req = {
      user: { id: "staff", name: "Staff", locationId: "hotel" },
      params: { reservationId: "booking" },
      body: {
        updatedAt: updatedAt.toISOString(), notes: "",
        stay: {
          customerId: "guest",
          arrivalDate: (future ? new Date(now + 2 * day) : arrivalDate).toISOString(),
          departureDate: new Date(now + 3 * day).toISOString(),
          rooms: [{ roomId, adults: 1, children: 0 }],
        },
      },
    } as Request;
    const res = { code: 0, status(code: number) { this.code = code; return this; }, json() {} };
    await editBookingHandler(db)(req, res as unknown as Response);
    assert.equal(res.code, 200);

    if (!future) {
      assert.deepEqual(lineUpdates, []);
      assert.deepEqual(roomUpdates, []);
      return;
    }

    assert.deepEqual(lineUpdates, [{
      where: { id: "line" },
      data: { roomId, numberOfAdults: 1, numberOfChildren: 0, pricePerNight, status: "reserved", checkInDate: null, checkOutDate: null },
    }]);
    assert.deepEqual(roomUpdates, [{
      where: { id: { in: ["room-a"] }, locationId: "hotel", status: "occupied", reservationLines: { none: { status: "checked_in" } } },
      data: { status: "maintenance" },
    }]);
  });
}
