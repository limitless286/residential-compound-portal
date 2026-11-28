const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const formatters = new Map();

export const BOOKING_TIME_ZONE = 'Africa/Cairo';

function formatterFor(timeZone) {
  let formatter = formatters.get(timeZone);

  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
    formatters.set(timeZone, formatter);
  }

  return formatter;
}

function partsOf(instantMs, timeZone) {
  const parts = {};

  for (const part of formatterFor(timeZone).formatToParts(new Date(instantMs))) {
    parts[part.type] = part.value;
  }

  return parts;
}

function offsetMs(instantMs, timeZone) {
  const parts = partsOf(instantMs, timeZone);
  const wallClockAsUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second)
  );

  return wallClockAsUtc - (instantMs - (instantMs % 1000));
}

function parseDate(date) {
  const match = typeof date === 'string' ? DATE_PATTERN.exec(date) : null;

  if (!match) {
    throw new Error('date must be YYYY-MM-DD.');
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const startMs = Date.UTC(year, month - 1, day);
  const check = new Date(startMs);

  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new Error('date must be a real calendar date.');
  }

  return startMs;
}

function formatDate(ms) {
  const value = new Date(ms);

  return [
    String(value.getUTCFullYear()).padStart(4, '0'),
    String(value.getUTCMonth() + 1).padStart(2, '0'),
    String(value.getUTCDate()).padStart(2, '0')
  ].join('-');
}

// Converts a wall-clock date and time in the zone to its UTC instant;
// null in a DST gap, the earlier instant when the time is ambiguous.
export function localDateTimeToUtc(date, time, timeZone = BOOKING_TIME_ZONE) {
  const dayStartMs = parseDate(date);
  const match = typeof time === 'string' ? TIME_PATTERN.exec(time) : null;

  if (!match) {
    throw new Error('time must be HH:MM.');
  }

  const guessMs =
    dayStartMs + (Number(match[1]) * 60 + Number(match[2])) * 60 * 1000;
  const offsets = new Set([
    offsetMs(guessMs - DAY_MS, timeZone),
    offsetMs(guessMs + DAY_MS, timeZone)
  ]);
  const candidates = [];

  for (const offset of offsets) {
    const candidateMs = guessMs - offset;
    const parts = partsOf(candidateMs, timeZone);

    if (
      `${parts.year}-${parts.month}-${parts.day}` === date &&
      `${parts.hour}:${parts.minute}` === time
    ) {
      candidates.push(candidateMs);
    }
  }

  if (candidates.length === 0) {
    return null;
  }

  return new Date(Math.min(...candidates));
}

// Returns the zone's local calendar date (YYYY-MM-DD) of a UTC instant.
export function utcToLocalDate(instant, timeZone = BOOKING_TIME_ZONE) {
  if (!(instant instanceof Date) || Number.isNaN(instant.getTime())) {
    throw new Error('instant must be a valid Date.');
  }

  const parts = partsOf(instant.getTime(), timeZone);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

// Returns the day of week of a calendar date, 0 = Sunday .. 6 = Saturday.
export function dayOfWeekOfDate(date) {
  return new Date(parseDate(date)).getUTCDay();
}

// Adds a whole number of calendar days to a YYYY-MM-DD date.
export function addDaysToDate(date, days) {
  if (!Number.isInteger(days)) {
    throw new Error('days must be a whole number.');
  }

  return formatDate(parseDate(date) + days * DAY_MS);
}
