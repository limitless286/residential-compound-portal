import { database } from '../config/database.js';
import { selectBlockingBookings } from '../repositories/bookingRepository.js';
import { selectBookingPolicy } from '../repositories/bookingPolicyRepository.js';
import { selectActiveClosures } from '../repositories/closureRepository.js';
import {
  selectFacilityById,
  selectOpeningHours
} from '../repositories/facilityRepository.js';
import { httpError } from '../utils/httpError.js';
import {
  BOOKING_TIME_ZONE,
  addDaysToDate,
  utcToLocalDate
} from '../utils/localTime.js';
import {
  invalidInput,
  rejectUnknownFields,
  validateLocalDate,
  validateUuid
} from '../utils/validation.js';
import { calculateAvailableSlots } from './availabilitySlots.js';

const QUERY_FIELDS = Object.freeze(['date', 'durationMinutes']);
const DURATION_PATTERN = /^\d{1,4}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_MARGIN_MS = 12 * 60 * 60 * 1000;

function requireActor(actor) {
  if (!actor) {
    throw httpError(401, 'UNAUTHORIZED', 'Authentication is required.');
  }

  if (actor.role !== 'ADMIN' && actor.role !== 'RESIDENT') {
    throw httpError(403, 'FORBIDDEN', 'You do not have permission.');
  }
}

function readQuery(query) {
  const values = query && typeof query === 'object' && !Array.isArray(query)
    ? query
    : {};

  rejectUnknownFields(values, QUERY_FIELDS);

  const date = validateLocalDate(values.date, 'date');

  if (
    typeof values.durationMinutes !== 'string' ||
    !DURATION_PATTERN.test(values.durationMinutes)
  ) {
    throw invalidInput('durationMinutes must be a whole number of minutes.');
  }

  return { date, durationMinutes: Number(values.durationMinutes) };
}

// Free slots of one facility on one Cairo date. A read: no transaction and
// no lock. Booking creation re-checks every rule under its own locks.
// Slots run from today to today + advanceDays, and never start later than
// now + advanceDays * 24 hours (the same limit booking creation applies).
export async function getFacilityAvailability(actor, facilityId, query, now = new Date()) {
  requireActor(actor);

  const id = validateUuid(facilityId, 'facilityId');
  const { date, durationMinutes } = readQuery(query);
  const facility = await selectFacilityById(database, id);

  if (!facility || (facility.status !== 'ACTIVE' && actor.role !== 'ADMIN')) {
    throw httpError(404, 'FACILITY_NOT_FOUND', 'Facility not found.');
  }

  const policy = await selectBookingPolicy(database);

  if (!policy.allowedDurationMinutes.includes(durationMinutes)) {
    throw invalidInput(
      `durationMinutes must be one of ${policy.allowedDurationMinutes.join(', ')}.`
    );
  }

  const today = utcToLocalDate(now);
  const lastDate = addDaysToDate(today, policy.advanceDays);

  if (date < today || date > lastDate) {
    throw invalidInput(`date must be between ${today} and ${lastDate}.`);
  }

  const result = { facilityId: id, date, durationMinutes, timeZone: BOOKING_TIME_ZONE };

  if (facility.status !== 'ACTIVE') {
    return { ...result, slots: [] };
  }

  const fromAt = new Date(Date.parse(`${date}T00:00:00Z`) - WINDOW_MARGIN_MS);
  const toAt = new Date(Date.parse(`${date}T00:00:00Z`) + DAY_MS + WINDOW_MARGIN_MS);
  const openingHours = await selectOpeningHours(database, id);
  const bookings = await selectBlockingBookings(database, id, fromAt, toAt);
  const closures = await selectActiveClosures(database, id, fromAt, toAt);
  const latestStartMs = now.getTime() + policy.advanceDays * DAY_MS;

  const slots = calculateAvailableSlots({
    date,
    durationMinutes,
    allowedDurationMinutes: policy.allowedDurationMinutes,
    openingHours,
    busyPeriods: [...bookings, ...closures],
    now
  }).filter((slot) => Date.parse(slot.startAt) <= latestStartMs);

  return { ...result, slots };
}
