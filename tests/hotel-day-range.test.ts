import assert from "node:assert/strict";
import { test } from "node:test";
import { hotelDayRange, hotelStay } from "../src/utils/hotel-day-range.js";

test("today follows the hotel's date across UTC midnight", () => {
  const { start, end } = hotelDayRange(new Date("2026-11-22T23:30:00Z"), "Africa/Lagos");
  assert.equal(start.toISOString(), "2026-11-22T23:00:00.000Z");
  assert.equal(end.toISOString(), "2026-11-23T23:00:00.000Z");
});

test("today ends at the next local midnight on a daylight-saving transition", () => {
  const { start, end } = hotelDayRange(new Date("2026-03-08T16:00:00Z"), "America/New_York");
  assert.equal(start.toISOString(), "2026-03-08T05:00:00.000Z");
  assert.equal(end.toISOString(), "2026-03-09T04:00:00.000Z");
});

test("a 1 am walk-in belongs to the previous hotel day and checks out for one night", () => {
  const arrival = new Date("2026-12-05T00:00:00Z");
  const departure = new Date("2026-12-05T12:00:00Z");
  const { start, end } = hotelDayRange(arrival, "Africa/Lagos", "05:00");
  assert.equal(start.toISOString(), "2026-12-04T04:00:00.000Z");
  assert.equal(end.toISOString(), "2026-12-05T04:00:00.000Z");
  const stay = hotelStay(arrival, departure, "Africa/Lagos", "05:00");
  assert.equal(stay.hotelBusinessDate.toISOString(), "2026-12-04T00:00:00.000Z");
  assert.equal(stay.stayNights, 1);
  assert.equal(hotelStay(arrival, new Date("2026-12-06T12:00:00Z"), "Africa/Lagos", "05:00").stayNights, 2);
});

test("arrival at the cutoff belongs to the new hotel day", () => {
  const arrival = new Date("2026-12-05T04:00:00Z");
  const departure = new Date("2026-12-06T12:00:00Z");
  assert.equal(hotelDayRange(arrival, "Africa/Lagos", "05:00").start.getTime(), arrival.getTime());
  assert.equal(hotelStay(arrival, departure, "Africa/Lagos", "05:00").stayNights, 1);
});

test("legacy early arrival followed by next-day checkout is one calendar night", () => {
  const stay = hotelStay(new Date("2026-12-05T01:53:00Z"), new Date("2026-12-06T11:00:00Z"), "Africa/Lagos");
  assert.equal(stay.stayNights, 1);
});
