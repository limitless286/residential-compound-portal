import {
  BOOKING_TIME_ZONE,
  dayOfWeekOfDate,
  localDateTimeToUtc
} from '../utils/localTime.js';

const SLOT_STEP_MINUTES = 60;
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MINUTE_MS = 60 * 1000;

function minutesOfTime(time) {
  const match = typeof time === 'string' ? TIME_PATTERN.exec(time) : null;

  if (!match) {
    throw new Error('Opening hours must use HH:MM times.');
  }

  return Number(match[1]) * 60 + Number(match[2]);
}

function timeOfMinutes(minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

function toInstantMs(value) {
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();

  if (Number.isNaN(ms)) {
    throw new Error('Busy periods must use valid timestamps.');
  }

  return ms;
}

function readBusyPeriods(busyPeriods) {
  if (!Array.isArray(busyPeriods)) {
    throw new Error('busyPeriods must be an array.');
  }

  return busyPeriods.map((period) => {
    const startMs = toInstantMs(period.startAt);
    const endMs = toInstantMs(period.endAt);

    if (endMs <= startMs) {
      throw new Error('A busy period must end after it starts.');
    }

    return { startMs, endMs };
  });
}

// Returns the free slots of one facility on one local date: hourly starts
// from opening time, ending by closing time, not overlapping any busy period
// (bookings or closures, half-open intervals) and starting after now.
export function calculateAvailableSlots({
  date,
  durationMinutes,
  allowedDurationMinutes,
  openingHours,
  busyPeriods,
  now,
  timeZone = BOOKING_TIME_ZONE
}) {
  if (
    !Array.isArray(allowedDurationMinutes) ||
    !Number.isInteger(durationMinutes) ||
    !allowedDurationMinutes.includes(durationMinutes)
  ) {
    throw new Error('durationMinutes is not an allowed duration.');
  }

  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new Error('now must be a valid Date.');
  }

  if (!Array.isArray(openingHours)) {
    throw new Error('openingHours must be an array.');
  }

  const dayOfWeek = dayOfWeekOfDate(date);
  const busy = readBusyPeriods(busyPeriods);
  const dayHours = openingHours.filter((entry) => entry.dayOfWeek === dayOfWeek);

  if (dayHours.length > 1) {
    throw new Error('A facility has more than one opening-hours entry for a day.');
  }

  if (dayHours.length === 0) {
    return [];
  }

  const openMinutes = minutesOfTime(dayHours[0].opensAt);
  const closeMinutes = minutesOfTime(dayHours[0].closesAt);

  if (closeMinutes <= openMinutes) {
    throw new Error('Opening hours must close after they open.');
  }

  const close = localDateTimeToUtc(date, dayHours[0].closesAt, timeZone);

  if (close === null) {
    return [];
  }

  const closeMs = close.getTime();
  const nowMs = now.getTime();
  const durationMs = durationMinutes * MINUTE_MS;
  const slots = [];

  for (
    let minutes = openMinutes;
    minutes < closeMinutes;
    minutes += SLOT_STEP_MINUTES
  ) {
    const start = localDateTimeToUtc(date, timeOfMinutes(minutes), timeZone);

    if (start === null) {
      continue;
    }

    const startMs = start.getTime();
    const endMs = startMs + durationMs;

    if (endMs > closeMs || startMs <= nowMs) {
      continue;
    }

    const overlaps = busy.some(
      (period) => period.startMs < endMs && startMs < period.endMs
    );

    if (!overlaps) {
      slots.push({
        startAt: new Date(startMs).toISOString(),
        endAt: new Date(endMs).toISOString()
      });
    }
  }

  return slots.sort((a, b) => (a.startAt < b.startAt ? -1 : a.startAt > b.startAt ? 1 : 0));
}
