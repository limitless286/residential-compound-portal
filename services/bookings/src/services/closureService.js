import { createHash } from 'node:crypto';

import { database, withTransaction } from '../config/database.js';
import {
  cancelBookingsForClosure,
  selectAffectedBookingsForUpdate
} from '../repositories/bookingRepository.js';
import {
  consumeClosurePreview,
  insertClosurePreview,
  selectClosurePreviewById
} from '../repositories/closurePreviewRepository.js';
import {
  clearClosure,
  insertClosure,
  selectActiveClosures,
  selectClosureById,
  selectClosureFacilityId,
  selectClosures
} from '../repositories/closureRepository.js';
import { selectFacilityByIdForUpdate } from '../repositories/facilityRepository.js';
import {
  insertIdempotencyRecord,
  selectIdempotencyRecord
} from '../repositories/idempotencyRepository.js';
import { insertNotificationJob } from '../repositories/notificationJobRepository.js';
import { httpError } from '../utils/httpError.js';
import { logAction } from '../utils/logger.js';
import {
  invalidInput,
  readText,
  readTimestamp,
  readUuid,
  rejectUnknownFields,
  requireJsonObject,
  validateUuid
} from '../utils/validation.js';

const PREVIEW_LIFETIME_MS = 10 * 60 * 1000;
const REASON_LIMITS = Object.freeze({ min: 3, max: 1000 });
const CONFIRM_ENDPOINT = 'POST /internal/v1/facility-closures';
const CLOSURE_STATUSES = Object.freeze(['ACTIVE', 'CLEARED']);
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const MAX_OFFSET = 10000;
const DIGITS_PATTERN = /^\d{1,5}$/;
const FOREIGN_KEY_VIOLATION = '23503';

function requireAdmin(actor) {
  if (!actor) {
    throw httpError(401, 'UNAUTHORIZED', 'Authentication is required.');
  }

  if (actor.role !== 'ADMIN') {
    throw httpError(403, 'FORBIDDEN', 'Admin permission is required.');
  }
}

function toMs(value) {
  return (value instanceof Date ? value : new Date(value)).getTime();
}

function toIso(value) {
  return new Date(toMs(value)).toISOString();
}

function sameIds(a, b) {
  if (a.length !== b.length) {
    return false;
  }

  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((id, index) => id === right[index]);
}

function readWindow(body, now) {
  const startAt = readTimestamp(body, 'startAt');
  const endAt = readTimestamp(body, 'endAt');

  if (Date.parse(endAt) <= Date.parse(startAt)) {
    throw invalidInput('endAt must be later than startAt.');
  }

  if (Date.parse(startAt) <= now.getTime()) {
    throw invalidInput('startAt must be in the future.');
  }

  return { startAt, endAt };
}

function readConfirmFlag(body) {
  const value = body.confirmAffectedBookings;

  if (value === undefined) {
    return false;
  }

  if (typeof value !== 'boolean') {
    throw invalidInput('confirmAffectedBookings must be true or false.');
  }

  return value;
}

function closureConflict() {
  return httpError(409, 'CLOSURE_CONFLICT', 'An active closure already overlaps this time.');
}

function facilityUnavailable() {
  return httpError(404, 'FACILITY_NOT_FOUND', 'Facility not found.');
}

async function queueClosureEmails(client, { cancelled, closureId, facility, reason }) {
  for (const booking of cancelled) {
    await insertNotificationJob(client, {
      bookingId: booking.id,
      closureId,
      userId: booking.userId,
      kind: 'BOOKING_CANCELLED_BY_CLOSURE',
      payload: {
        facilityId: facility.id,
        facilityName: facility.name,
        startAt: toIso(booking.startAt),
        endAt: toIso(booking.endAt),
        reason
      }
    });
  }
}

function notificationSummary(count) {
  return count > 0
    ? { state: 'PENDING', pendingCount: count }
    : { state: 'NOT_REQUIRED', pendingCount: 0 };
}

// Internal, maintenance only (shared-contract.md 14.5). Checks the admin,
// facility and window, counts the confirmed bookings the closure would
// cancel and stores the preview for 10 minutes. Changes nothing else.
export async function previewClosure(actor, body, now = new Date()) {
  requireAdmin(actor);
  requireJsonObject(body);
  rejectUnknownFields(body, ['maintenanceRequestId', 'facilityId', 'startAt', 'endAt', 'reason']);

  const maintenanceRequestId = readUuid(body, 'maintenanceRequestId');
  const facilityId = readUuid(body, 'facilityId');
  const { startAt, endAt } = readWindow(body, now);
  const reason = readText(body, 'reason', REASON_LIMITS);

  const preview = await withTransaction(async (client) => {
    const facility = await selectFacilityByIdForUpdate(client, facilityId);

    if (!facility || facility.status !== 'ACTIVE') {
      throw facilityUnavailable();
    }

    if ((await selectActiveClosures(client, facilityId, startAt, endAt)).length > 0) {
      throw closureConflict();
    }

    const affected = await selectAffectedBookingsForUpdate(client, facilityId, startAt, endAt);

    return insertClosurePreview(client, {
      maintenanceRequestId,
      facilityId,
      createdBy: actor.id,
      startAt,
      endAt,
      reason,
      affectedBookingIds: affected.map((booking) => booking.id),
      expiresAt: new Date(now.getTime() + PREVIEW_LIFETIME_MS).toISOString()
    });
  });

  const count = preview.affectedBookingIds.length;

  return {
    previewId: preview.id,
    expiresAt: toIso(preview.expiresAt),
    facilityId: preview.facilityId,
    startAt: toIso(preview.startAt),
    endAt: toIso(preview.endAt),
    affectedBookingCount: count,
    requiresCancellationConfirmation: count > 0
  };
}

function fingerprint(values) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

// Internal, maintenance only (shared-contract.md 14.6 and 14.8). Creates
// the closure, cancels the affected bookings, queues their emails, consumes
// the preview and stores the idempotent result, all in one transaction
// under the facility lock. Returns { status, data, replayed }.
export async function confirmClosure(
  actor,
  body,
  { callingService, idempotencyKey, requestId },
  now = new Date()
) {
  requireAdmin(actor);

  if (typeof idempotencyKey !== 'string' || idempotencyKey === '') {
    throw invalidInput('The Idempotency-Key header is required.');
  }

  const key = validateUuid(idempotencyKey, 'Idempotency-Key');
  requireJsonObject(body);
  rejectUnknownFields(body, ['previewId', 'confirmAffectedBookings']);

  const previewId = readUuid(body, 'previewId');
  const confirmed = readConfirmFlag(body);
  const requestFingerprint = fingerprint({ previewId, confirmAffectedBookings: confirmed });
  const scope = { callerService: callingService, userId: actor.id, endpoint: CONFIRM_ENDPOINT, idempotencyKey: key };

  const outcome = await withTransaction(async (client) => {
    const preview = await selectClosurePreviewById(client, previewId);

    if (!preview || preview.createdBy !== actor.id) {
      throw httpError(404, 'PREVIEW_NOT_FOUND', 'Closure preview not found.');
    }

    const facility = await selectFacilityByIdForUpdate(client, preview.facilityId);
    const stored = await selectIdempotencyRecord(client, scope);

    if (stored) {
      if (stored.requestFingerprint !== requestFingerprint) {
        throw httpError(409, 'IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was already used with a different request.');
      }

      return { status: stored.responseStatus, data: stored.responseBody, replayed: true };
    }

    if (preview.consumedAt || toMs(preview.expiresAt) <= now.getTime()) {
      throw httpError(409, 'PREVIEW_UNAVAILABLE', 'This closure preview has expired or was already used.');
    }

    if (preview.affectedBookingIds.length > 0 && !confirmed) {
      throw httpError(
        409,
        'CANCELLATION_CONFIRMATION_REQUIRED',
        'This closure cancels bookings. Confirm the cancellations to continue.'
      );
    }

    if (!facility || facility.status !== 'ACTIVE' || toMs(preview.startAt) <= now.getTime()) {
      throw httpError(409, 'PREVIEW_OUTDATED', 'The facility or the time changed. Create a new preview.');
    }

    if ((await selectActiveClosures(client, preview.facilityId, preview.startAt, preview.endAt)).length > 0) {
      throw closureConflict();
    }

    const affected = await selectAffectedBookingsForUpdate(client, preview.facilityId, preview.startAt, preview.endAt);

    if (!sameIds(affected.map((booking) => booking.id), preview.affectedBookingIds)) {
      throw httpError(409, 'PREVIEW_OUTDATED', 'The affected bookings changed. Create a new preview.');
    }

    let closure;

    try {
      closure = await insertClosure(client, {
        facilityId: preview.facilityId,
        maintenanceRequestId: preview.maintenanceRequestId,
        createdBy: actor.id,
        startAt: preview.startAt,
        endAt: preview.endAt,
        reason: preview.reason
      });
    } catch (error) {
      if (error?.code === FOREIGN_KEY_VIOLATION) {
        throw invalidInput('The maintenance request does not exist.');
      }

      throw error;
    }

    const cancelled = affected.length === 0
      ? []
      : await cancelBookingsForClosure(client, {
        bookingIds: affected.map((booking) => booking.id),
        closureId: closure.id,
        cancelledBy: actor.id,
        reason: preview.reason
      });

    await queueClosureEmails(client, { cancelled, closureId: closure.id, facility, reason: preview.reason });

    if (!(await consumeClosurePreview(client, { previewId, closureId: closure.id }))) {
      throw httpError(409, 'PREVIEW_UNAVAILABLE', 'This closure preview has expired or was already used.');
    }

    const data = {
      closureId: closure.id,
      maintenanceRequestId: closure.maintenanceRequestId,
      facilityId: closure.facilityId,
      status: closure.status,
      cancelledBookingCount: cancelled.length,
      notifications: notificationSummary(cancelled.length)
    };

    await insertIdempotencyRecord(client, { ...scope, requestFingerprint, responseStatus: 201, responseBody: data });

    return { status: 201, data, replayed: false };
  });

  logAction({
    requestId,
    action: 'CLOSURE_CONFIRM',
    outcome: outcome.replayed ? 'REPLAYED' : 'SUCCESS',
    actorId: actor.id,
    callingService,
    closureId: outcome.data.closureId,
    facilityId: outcome.data.facilityId,
    cancelledBookingCount: outcome.data.cancelledBookingCount
  });

  return outcome;
}

// Admin, read only: how many confirmed bookings a closure of this facility
// and window would cancel, and whether it conflicts with an active closure.
export async function getClosureImpact(actor, query, now = new Date()) {
  requireAdmin(actor);

  const values = query && typeof query === 'object' && !Array.isArray(query) ? query : {};
  rejectUnknownFields(values, ['facilityId', 'startAt', 'endAt']);

  const facilityId = readUuid(values, 'facilityId');
  const { startAt, endAt } = readWindow(values, now);

  return withTransaction(async (client) => {
    const facility = await selectFacilityByIdForUpdate(client, facilityId);

    if (!facility) {
      throw facilityUnavailable();
    }

    const conflicts = await selectActiveClosures(client, facilityId, startAt, endAt);
    const affected = await selectAffectedBookingsForUpdate(client, facilityId, startAt, endAt);

    return {
      facilityId,
      startAt,
      endAt,
      affectedBookingCount: affected.length,
      conflictsWithActiveClosure: conflicts.length > 0
    };
  });
}

// Admin closure that does not come from maintenance. If bookings would be
// cancelled, confirmAffectedBookingCount must equal their number, so the
// admin confirms exactly what they saw. One transaction under the facility
// lock, like closure confirmation.
export async function createAdminClosure(actor, body, requestId, now = new Date()) {
  requireAdmin(actor);
  requireJsonObject(body);
  rejectUnknownFields(body, ['facilityId', 'startAt', 'endAt', 'reason', 'confirmAffectedBookingCount']);

  const facilityId = readUuid(body, 'facilityId');
  const { startAt, endAt } = readWindow(body, now);
  const reason = readText(body, 'reason', REASON_LIMITS);
  const expected = body.confirmAffectedBookingCount;

  if (expected !== undefined && (!Number.isInteger(expected) || expected < 0)) {
    throw invalidInput('confirmAffectedBookingCount must be a whole number.');
  }

  const result = await withTransaction(async (client) => {
    const facility = await selectFacilityByIdForUpdate(client, facilityId);

    if (!facility || facility.status !== 'ACTIVE') {
      throw facilityUnavailable();
    }

    if ((await selectActiveClosures(client, facilityId, startAt, endAt)).length > 0) {
      throw closureConflict();
    }

    const affected = await selectAffectedBookingsForUpdate(client, facilityId, startAt, endAt);

    if (affected.length > 0 && expected !== affected.length) {
      throw httpError(
        409,
        'CANCELLATION_CONFIRMATION_REQUIRED',
        `This closure would cancel ${affected.length} booking${affected.length === 1 ? '' : 's'}. Confirm that number to continue.`
      );
    }

    const closure = await insertClosure(client, { facilityId, createdBy: actor.id, startAt, endAt, reason });
    const cancelled = affected.length === 0
      ? []
      : await cancelBookingsForClosure(client, {
        bookingIds: affected.map((booking) => booking.id),
        closureId: closure.id,
        cancelledBy: actor.id,
        reason
      });

    await queueClosureEmails(client, { cancelled, closureId: closure.id, facility, reason });

    return {
      ...closure,
      startAt: toIso(closure.startAt),
      endAt: toIso(closure.endAt),
      cancelledBookingCount: cancelled.length,
      notifications: notificationSummary(cancelled.length)
    };
  });

  logAction({
    requestId,
    action: 'CLOSURE_CREATE',
    outcome: 'SUCCESS',
    actorId: actor.id,
    closureId: result.id,
    facilityId,
    cancelledBookingCount: result.cancelledBookingCount
  });

  return result;
}

// Admin: ends an ACTIVE closure early. Cancelled bookings stay cancelled.
// Locks: plain read of the facility id, then (b), then the closure is read.
export async function clearAdminClosure(actor, closureId, body, requestId) {
  requireAdmin(actor);

  const id = validateUuid(closureId, 'closureId');
  requireJsonObject(body);
  rejectUnknownFields(body, ['reason']);
  const reason = readText(body, 'reason', REASON_LIMITS);

  const cleared = await withTransaction(async (client) => {
    const facilityId = await selectClosureFacilityId(client, id);

    if (!facilityId) {
      throw httpError(404, 'CLOSURE_NOT_FOUND', 'Closure not found.');
    }

    await selectFacilityByIdForUpdate(client, facilityId);
    const closure = await selectClosureById(client, id);

    if (!closure) {
      throw httpError(404, 'CLOSURE_NOT_FOUND', 'Closure not found.');
    }

    const updated = closure.status === 'ACTIVE'
      ? await clearClosure(client, { closureId: id, clearedBy: actor.id, reason })
      : null;

    if (!updated) {
      throw httpError(409, 'CLOSURE_NOT_ACTIVE', 'Only an active closure can be cleared.');
    }

    return updated;
  });

  logAction({
    requestId,
    action: 'CLOSURE_CLEAR',
    outcome: 'SUCCESS',
    actorId: actor.id,
    closureId: cleared.id,
    facilityId: cleared.facilityId
  });

  return cleared;
}

function readCount(values, field, { fallback, min, max }) {
  const value = values[field];

  if (value === undefined) {
    return fallback;
  }

  if (typeof value !== 'string' || !DIGITS_PATTERN.test(value) || Number(value) < min || Number(value) > max) {
    throw invalidInput(`${field} must be a whole number between ${min} and ${max}.`);
  }

  return Number(value);
}

// Admin: lists closures, latest start first.
export async function listClosures(actor, query) {
  requireAdmin(actor);

  const values = query && typeof query === 'object' && !Array.isArray(query) ? query : {};
  rejectUnknownFields(values, ['facilityId', 'status', 'limit', 'offset']);

  let status = null;
  if (values.status !== undefined) {
    if (typeof values.status !== 'string' || !CLOSURE_STATUSES.includes(values.status)) {
      throw invalidInput(`status must be one of ${CLOSURE_STATUSES.join(', ')}.`);
    }
    status = values.status;
  }

  const facilityId = values.facilityId === undefined ? null : readUuid(values, 'facilityId');
  const limit = readCount(values, 'limit', { fallback: DEFAULT_PAGE_SIZE, min: 1, max: MAX_PAGE_SIZE });
  const offset = readCount(values, 'offset', { fallback: 0, min: 0, max: MAX_OFFSET });
  const rows = await selectClosures(database, { facilityId, status, limit, offset });

  return {
    closures: rows.slice(0, limit),
    pagination: { limit, offset, hasMore: rows.length > limit }
  };
}
