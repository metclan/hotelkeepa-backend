const DAY_MS = 86_400_000;

function hotelClock(timeZone: string) {
  const formatter = new Intl.DateTimeFormat("sv-SE", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  return (date: Date | number) => formatter.format(date).replace(" ", "T");
}

export function hotelDayRange(now: Date, timeZone: string, dayStart = "00:00") {
  const clock = hotelClock(timeZone);
  const businessDay = hotelBusinessDay(clock(now), dayStart);

  function boundary(day: number) {
    const target = `${new Date(day).toISOString().slice(0, 10)}T${dayStart}`;
    let before = day - DAY_MS;
    let after = day + 2 * DAY_MS;
    while (after - before > 1) {
      const middle = Math.floor((before + after) / 2);
      if (clock(middle) < target) before = middle;
      else after = middle;
    }
    return new Date(after);
  }

  return { start: boundary(businessDay), end: boundary(businessDay + DAY_MS) };
}

function hotelBusinessDay(wallTime: string, dayStart: string) {
  return Date.parse(wallTime.slice(0, 10)) - (wallTime.slice(11) < dayStart ? DAY_MS : 0);
}

export function hotelStay(arrival: Date, departure: Date, timeZone: string, dayStart = "00:00") {
  const clock = hotelClock(timeZone);
  const businessDay = hotelBusinessDay(clock(arrival), dayStart);
  const checkoutDay = Date.parse(clock(departure).slice(0, 10));
  return {
    hotelBusinessDate: new Date(businessDay),
    stayNights: Math.max(1, (checkoutDay - businessDay) / DAY_MS),
  };
}
