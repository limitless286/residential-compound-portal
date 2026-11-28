import { database, withTransaction } from '../config/database.js';
import {
  cancelBooking,
  countActiveBookingsForUnit,
  insertBooking,
  lockUnitForBooking,
  selectBlockingBookings,
  selectBookingByIdForUpdate,
  selectBookingFacilityId,
  selectBookings
} from '../repositories/bookingRepository.js';
import { selectBookingPolicy } from '../repositories/bookingPolicyRepository.js';
import { selectActiveClosures } from '../repositories/closureRepository.js';
import {
  selectFacilityByIdForUpdate,
  selectOpeningHours
} from '../repositories/facilityRepository.js';
import { httpError } from '../utils/httpError.js';
import { logAction } from '../utils/logger.js';
import { addDaysToDate, utcToLocalDate } from '../utils/localTime.js';
import {
  invalidInput,
  readText,
  readTimestamp,
  readUuid,
  rejectUnknownFields,
  requireJsonObject,
  validateUuid
} from '../utils/validation.js';
import { calculateAvailableSlots } from './availabilitySlots.js';

const CREATE_FIELDS = Object.freeze(['facilityId', 'startAt', 'endAt']);
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const WINDOW_MARGIN_MS = 12 * 60 * MINUTE_MS;
const OVERLAP_CONSTRAINT_CODE = '23P01';
const LIST_FIELDS = Object.freeze(['status', 'facilityId', 'from', 'to', 'limit', 'offset']);
const BOOKING_STATUSES = Object.freeze(['CONFIRMED', 'CANCELLED', 'COMPLETED']);
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const MAX_OFFSET = 10000;
const DIGITS_PATTERN = /^\d{1,5}$/;
const REASON_MAX_LENGTH = 500;
const RESIDENT_DEFAULT_REASON = 'Cancelled by resident.';

function toMs(value) {
  return (value instanceof Date ? value : new Date(value)).getTime();
}

function overlaps(period, startMs, endMs) {
  return toMs(period.startAt) < endMs && startMs < toMs(period.endAt);
}

function requireResident(actor) {
  if (!actor) {
    throw httpError(401, 'UNAUTHORIZED', 'Authentication is required.');
  }

  if (actor.role !== 'RESIDENT' || !actor.unitId) {
    throw httpError(403, 'FORBIDDEN', 'Only residents with a unit can create bookings.');
  }
}

function readCreateBody(body) {
  requireJsonObject(body);
  rejectUnknownFields(body, CREATE_FIELDS);

  const facilityId = readUuid(body, 'facilityId');
  const startAt = readTimestamp(body, 'startAt');
  const endAt = readTimestamp(body, 'endAt');
  const startMs = Date.parse(startAt);
  const endMs = Date.parse(endAt);

  if (endMs <= startMs) {
    throw invalidInput('endAt must be later than startAt.');
  }

  if ((endMs - startMs) % MINUTE_MS !== 0) {
    throw invalidInput('The booking must last a whole number of minutes.');
  }

  return { facilityId, startAt, endAt, startMs, endMs };
}

// Creates a booking for the resident's own unit. One transaction, locks in
// protocol order: (a) unit, then (b) facility. Every check that depends on
// the database is read after the locks. The database overlap constraint is
// the final safety net (23P01 -> 409 BOOKING_CONFLICT).
export async function createBooking(actor, body, requestId, now = new Date()) {
  requireResident(actor);

  const request = readCreateBody(body);
  const durationMinutes = (request.endMs - request.startMs) / MINUTE_MS;

  if (request.startMs <= now.getTime()) {
    throw invalidInput('startAt must be in the future.');
  }

  const booking = await withTransaction(async (client) => {
    await lockUnitForBooking(client, actor.unitId);

    const facility = await selectFacilityByIdForUpdate(client, request.facilityId);

    if (!facility || facility.status !== 'ACTIVE') {
      throw httpError(404, 'FACILITY_NOT_FOUND', 'Facility not found.');
    }

    const policy = await selectBookingPolicy(client);

    if (!policy.allowedDurationMinutes.includes(durationMinutes)) {
      throw invalidInput(
        `The booking must last one of ${policy.allowedDurationMinutes.join(', ')} minutes.`
      );
    }

    const date = utcToLocalDate(new Date(request.startMs));
    const today = utcToLocalDate(now);
    const lastDate = addDaysToDate(today, policy.advanceDays);

    if (
      date < today ||
      date > lastDate ||
      request.startMs > now.getTime() + policy.advanceDays * DAY_MS
    ) {
      throw invalidInput(
        `startAt must be within ${policy.advanceDays} days from now.`
      );
    }

    const activeCount = await countActiveBookingsForUnit(client, actor.unitId, now);

    if (activeCount >= policy.maxFutureBookingsPerUnit) {
      throw httpError(
        409,
        'BOOKING_LIMIT_REACHED',
        `A unit can hold at most ${policy.maxFutureBookingsPerUnit} active bookings.`
      );
    }

    const openingHours = await selectOpeningHours(client, request.facilityId);
    const dayStartMs = Date.parse(`${date}T00:00:00Z`);
    const fromAt = new Date(dayStartMs - WINDOW_MARGIN_MS);
    const toAt = new Date(dayStartMs + DAY_MS + WINDOW_MARGIN_MS);
    const bookings = await selectBlockingBookings(client, request.facilityId, fromAt, toAt);
    const closures = await selectActiveClosures(client, request.facilityId, fromAt, toAt);

    const isSlot = calculateAvailableSlots({
      date,
      durationMinutes,
      allowedDurationMinutes: policy.allowedDurationMinutes,
      openingHours,
      busyPeriods: [],
      now
    }).some((slot) => slot.startAt === request.startAt && slot.endAt === request.endAt);

    if (!isSlot) {
      throw invalidInput('The requested time is not a bookable slot for this facility.');
    }

    if (closures.some((closure) => overlaps(closure, request.startMs, request.endMs))) {
      throw httpError(409, 'FACILITY_CLOSED', 'The facility is closed at that time.');
    }

    if (bookings.some((existing) => overlaps(existing, request.startMs, request.endMs))) {
      throw httpError(409, 'BOOKING_CONFLICT', 'That time is already booked.');
    }

    try {
      return await insertBooking(client, {
        facilityId: request.facilityId,
        userId: actor.id,
        unitId: actor.unitId,
        startAt: request.startAt,
        endAt: request.endAt
      });
    } catch (error) {
      if (error?.code === OVERLAP_CONSTRAINT_CODE) {
        throw httpError(409, 'BOOKING_CONFLICT', 'That time is already booked.');
      }

      throw error;
    }
  });

  logAction({
    requestId,
    action: 'BOOKING_CREATE',
    outcome: 'SUCCESS',
    actorId: actor.id,
    bookingId: booking.id,
    facilityId: booking.facilityId
  });

  return booking;
}

function requireActor(actor) {
  if (!actor) {
    throw httpError(401, 'UNAUTHORIZED', 'Authentication is required.');
  }

  if (actor.role !== 'ADMIN' && actor.role !== 'RESIDENT') {
    throw httpError(403, 'FORBIDDEN', 'You do not have permission.');
  }
}

function readCount(values, field, { fallback, min, max }) {
  const value = values[field];

  if (value === undefined) {
    return fallback;
  }

  if (typeof value !== 'string' || !DIGITS_PATTERN.test(value)) {
    throw invalidInput(`${field} must be a whole number.`);
  }

  const number = Number(value);

  if (number < min || number > max) {
    throw invalidInput(`${field} must be between ${min} and ${max}.`);
  }

  return number;
}

function readListQuery(query) {
  const values = query && typeof query === 'object' && !Array.isArray(query) ? query : {};
  rejectUnknownFields(values, LIST_FIELDS);

  let status = null;
  if (values.status !== undefined) {
    if (typeof values.status !== 'string' || !BOOKING_STATUSES.includes(values.status)) {
      throw invalidInput(`status must be one of ${BOOKING_STATUSES.join(', ')}.`);
    }
    status = values.status;
  }

  const facilityId = values.facilityId === undefined ? null : readUuid(values, 'facilityId');
  const fromAt = values.from === undefined ? null : readTimestamp(values, 'from');
  const toAt = values.to === undefined ? null : readTimestamp(values, 'to');

  if (fromAt && toAt && Date.parse(toAt) <= Date.parse(fromAt)) {
    throw invalidInput('to must be later than from.');
  }

  return {
    status,
    facilityId,
    fromAt,
    toAt,
    limit: readCount(values, 'limit', { fallback: DEFAULT_PAGE_SIZE, min: 1, max: MAX_PAGE_SIZE }),
    offset: readCount(values, 'offset', { fallback: 0, min: 0, max: MAX_OFFSET })
  };
}

// Residents see only their own bookings; admins see everyone's. Newest
// start first, one page at a time.
export async function listBookings(actor, query) {
  requireActor(actor);

  const filters = readListQuery(query);
  const rows = await selectBookings(database, {
    ...filters,
    userId: actor.role === 'ADMIN' ? null : actor.id
  });

  return {
    bookings: rows.slice(0, filters.limit),
    pagination: {
      limit: filters.limit,
      offset: filters.offset,
      hasMore: rows.length > filters.limit
    }
  };
}

function readCancelReason(actor, body) {
  const values = body === undefined || body === null ? {} : requireJsonObject(body);
  rejectUnknownFields(values, ['reason']);

  if (actor.role === 'ADMIN') {
    return readText(values, 'reason', { min: 1, max: REASON_MAX_LENGTH });
  }

  return readText(values, 'reason', { min: 1, max: REASON_MAX_LENGTH, optional: true }) ??
    RESIDENT_DEFAULT_REASON;
}

function notCancellable(message) {
  return httpError(409, 'BOOKING_NOT_CANCELLABLE', message);
}

// Cancels one booking. Residents: own bookings only (others look like 404),
// at least cancellationCutoffMinutes before the start, reason optional.
// Admins: any booking that has not ended, reason required. Locks follow the
// protocol: plain read of the facility id, then (b) facility, then (c) the
// booking row, then the status is checked again.
export async function cancelBookingById(actor, bookingId, body, requestId, now = new Date()) {
  requireActor(actor);

  const id = validateUuid(bookingId, 'bookingId');
  const reason = readCancelReason(actor, body);

  const cancelled = await withTransaction(async (client) => {
    const facilityId = await selectBookingFacilityId(client, id);

    if (!facilityId) {
      throw httpError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
    }

    await selectFacilityByIdForUpdate(client, facilityId);
    const booking = await selectBookingByIdForUpdate(client, id);

    if (!booking || (actor.role !== 'ADMIN' && booking.userId !== actor.id)) {
      throw httpError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
    }

    if (booking.status !== 'CONFIRMED') {
      throw notCancellable('Only confirmed bookings can be cancelled.');
    }

    if (toMs(booking.endAt) <= now.getTime()) {
      throw notCancellable('A booking that has ended cannot be cancelled.');
    }

    if (actor.role !== 'ADMIN') {
      const policy = await selectBookingPolicy(client);
      const cutoffMs = policy.cancellationCutoffMinutes * MINUTE_MS;

      if (toMs(booking.startAt) - now.getTime() < cutoffMs) {
        throw httpError(
          409,
          'CANCELLATION_TOO_LATE',
          `Bookings can be cancelled up to ${policy.cancellationCutoffMinutes} minutes before they start.`
        );
      }
    }

    const updated = await cancelBooking(client, { bookingId: id, cancelledBy: actor.id, reason });

    if (!updated) {
      throw notCancellable('Only confirmed bookings can be cancelled.');
    }

    return updated;
  });

  logAction({
    requestId,
    action: 'BOOKING_CANCEL',
    outcome: 'SUCCESS',
    actorId: actor.id,
    actorRole: actor.role,
    bookingId: cancelled.id,
    facilityId: cancelled.facilityId
  });

  return cancelled;
}
