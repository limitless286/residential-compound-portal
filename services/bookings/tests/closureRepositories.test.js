import assert from 'node:assert/strict';
import test from 'node:test';

import {
  cancelBookingsForClosure,
  selectAffectedBookingsForUpdate
} from '../src/repositories/bookingRepository.js';
import {
  clearClosure,
  insertClosure,
  selectClosureById,
  selectClosureFacilityId,
  selectClosures
} from '../src/repositories/closureRepository.js';
import {
  consumeClosurePreview,
  insertClosurePreview,
  selectClosurePreviewById
} from '../src/repositories/closurePreviewRepository.js';
import {
  insertIdempotencyRecord,
  selectIdempotencyRecord
} from '../src/repositories/idempotencyRepository.js';
import { insertNotificationJob } from '../src/repositories/notificationJobRepository.js';

const facilityId = '55555555-5555-4555-8555-555555555555';
const closureId = '66666666-6666-4666-8666-666666666666';
const previewId = '77777777-7777-4777-8777-777777777777';
const requestId = '44444444-4444-4444-8444-444444444444';
const adminId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const bookingIds = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'];
const key = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const startAt = new Date('2026-12-07T06:00:00Z');
const endAt = new Date('2026-12-07T10:00:00Z');
const expiresAt = new Date('2026-12-01T08:10:00Z');

function fakeDb(reply = async () => ({ rows: [] })) {
  const fake = { calls: [] };
  fake.db = {
    async query(text, values) {
      fake.calls.push({ text, values });
      return reply(text, values);
    }
  };
  return fake;
}

function squash(text) {
  return text.replace(/\s+/g, ' ').trim();
}

function only(fake) {
  assert.equal(fake.calls.length, 1);
  assert.equal(/^(BEGIN|COMMIT|ROLLBACK)/i.test(fake.calls[0].text.trim()), false);
  return { sql: squash(fake.calls[0].text), values: fake.calls[0].values };
}

function assertIncludes(sql, fragments) {
  for (const fragment of fragments) {
    assert.ok(sql.includes(fragment), `missing: ${fragment}\nin: ${sql}`);
  }
}

test('insertClosure inserts an ACTIVE closure with the values in column order', async () => {
  const row = { id: closureId };
  const fake = fakeDb(async () => ({ rows: [row] }));

  assert.equal(await insertClosure(fake.db, {
    facilityId, maintenanceRequestId: requestId, createdBy: adminId, startAt, endAt, reason: 'Pump repair'
  }), row);

  const { sql, values } = only(fake);
  assertIncludes(sql, [
    'INSERT INTO bookings.facility_closures (facility_id, maintenance_request_id, created_by, start_at, end_at, reason)',
    'VALUES ($1::uuid, $2::uuid, $3::uuid, $4::timestamptz, $5::timestamptz, $6::text) RETURNING'
  ]);
  assert.deepEqual(values, [facilityId, requestId, adminId, startAt, endAt, 'Pump repair']);
});

test('insertClosure defaults the maintenance request to null for admin closures', async () => {
  const fake = fakeDb(async () => ({ rows: [{}] }));
  await insertClosure(fake.db, { facilityId, createdBy: adminId, startAt, endAt, reason: 'Cleaning' });
  assert.equal(fake.calls[0].values[1], null);
});

test('selectClosureFacilityId reads without a lock', async () => {
  let fake = fakeDb(async () => ({ rows: [{ facilityId }] }));
  assert.equal(await selectClosureFacilityId(fake.db, closureId), facilityId);
  const { sql, values } = only(fake);
  assert.equal(sql, 'SELECT facility_id AS "facilityId" FROM bookings.facility_closures WHERE id = $1::uuid');
  assert.deepEqual(values, [closureId]);

  fake = fakeDb();
  assert.equal(await selectClosureFacilityId(fake.db, closureId), null);
});

test('selectClosureById returns the closure or null', async () => {
  const row = { id: closureId };
  let fake = fakeDb(async () => ({ rows: [row] }));
  assert.equal(await selectClosureById(fake.db, closureId), row);
  assert.ok(only(fake).sql.endsWith('FROM bookings.facility_closures WHERE id = $1::uuid'));

  fake = fakeDb();
  assert.equal(await selectClosureById(fake.db, closureId), null);
});

test('clearClosure clears only an ACTIVE closure and records who and why', async () => {
  const row = { id: closureId, status: 'CLEARED' };
  let fake = fakeDb(async () => ({ rows: [row] }));
  assert.equal(await clearClosure(fake.db, { closureId, clearedBy: adminId, reason: 'Repaired' }), row);

  const { sql, values } = only(fake);
  assertIncludes(sql, [
    "UPDATE bookings.facility_closures SET status = 'CLEARED'",
    'cleared_by = $2::uuid',
    'cleared_at = CURRENT_TIMESTAMP',
    'clear_reason = $3::text',
    "WHERE id = $1::uuid AND status = 'ACTIVE' RETURNING"
  ]);
  assert.deepEqual(values, [closureId, adminId, 'Repaired']);

  fake = fakeDb();
  assert.equal(await clearClosure(fake.db, { closureId, clearedBy: adminId, reason: 'x' }), null);
});

test('selectClosures filters, joins the facility name and fetches one extra row', async () => {
  const fake = fakeDb();
  await selectClosures(fake.db, { facilityId, status: 'ACTIVE', limit: 20, offset: 40 });

  const { sql, values } = only(fake);
  assertIncludes(sql, [
    'f.name AS "facilityName"',
    'FROM bookings.facility_closures c JOIN bookings.facilities f ON f.id = c.facility_id',
    'WHERE ($1::uuid IS NULL OR c.facility_id = $1::uuid)',
    'AND ($2::text IS NULL OR c.status = $2::text)',
    'ORDER BY c.start_at DESC, c.id DESC LIMIT $3::integer OFFSET $4::integer'
  ]);
  assert.deepEqual(values, [facilityId, 'ACTIVE', 21, 40]);

  const defaults = fakeDb();
  await selectClosures(defaults.db, { limit: 5, offset: 0 });
  assert.deepEqual(defaults.calls[0].values, [null, null, 6, 0]);
});

test('selectAffectedBookingsForUpdate locks overlapping confirmed bookings in id order', async () => {
  const rows = [{ id: bookingIds[0] }];
  const fake = fakeDb(async () => ({ rows }));
  assert.equal(await selectAffectedBookingsForUpdate(fake.db, facilityId, startAt, endAt), rows);

  const { sql, values } = only(fake);
  assertIncludes(sql, [
    'FROM bookings.bookings WHERE facility_id = $1::uuid',
    "AND status = 'CONFIRMED'",
    'AND start_at < $3::timestamptz AND end_at > $2::timestamptz',
    'ORDER BY id ASC FOR UPDATE'
  ]);
  assert.equal(/JOIN/i.test(sql), false);
  assert.deepEqual(values, [facilityId, startAt, endAt]);
});

test('cancelBookingsForClosure cancels only confirmed bookings and links the closure', async () => {
  const rows = [{ id: bookingIds[0] }];
  const fake = fakeDb(async () => ({ rows }));
  assert.equal(await cancelBookingsForClosure(fake.db, {
    bookingIds, closureId, cancelledBy: adminId, reason: 'Pump repair'
  }), rows);

  const { sql, values } = only(fake);
  assertIncludes(sql, [
    "UPDATE bookings.bookings SET status = 'CANCELLED'",
    'cancelled_by = $3::uuid',
    'cancelled_at = CURRENT_TIMESTAMP',
    'cancellation_reason = $4::text',
    'closure_id = $2::uuid',
    "WHERE id = ANY($1::uuid[]) AND status = 'CONFIRMED' RETURNING"
  ]);
  assert.deepEqual(values, [bookingIds, closureId, adminId, 'Pump repair']);
});

test('insertClosurePreview stores every validated field', async () => {
  const row = { id: previewId };
  const fake = fakeDb(async () => ({ rows: [row] }));
  assert.equal(await insertClosurePreview(fake.db, {
    maintenanceRequestId: requestId,
    facilityId,
    createdBy: adminId,
    startAt,
    endAt,
    reason: 'Pump repair',
    affectedBookingIds: bookingIds,
    expiresAt
  }), row);

  const { sql, values } = only(fake);
  assertIncludes(sql, [
    'INSERT INTO bookings.closure_previews (maintenance_request_id, facility_id, created_by, start_at, end_at, reason, affected_booking_ids, expires_at)',
    '$7::uuid[], $8::timestamptz) RETURNING'
  ]);
  assert.deepEqual(values, [requestId, facilityId, adminId, startAt, endAt, 'Pump repair', bookingIds, expiresAt]);
});

test('selectClosurePreviewById returns the preview or null', async () => {
  const row = { id: previewId };
  let fake = fakeDb(async () => ({ rows: [row] }));
  assert.equal(await selectClosurePreviewById(fake.db, previewId), row);
  assert.ok(only(fake).sql.endsWith('FROM bookings.closure_previews WHERE id = $1::uuid'));

  fake = fakeDb();
  assert.equal(await selectClosurePreviewById(fake.db, previewId), null);
});

test('consumeClosurePreview consumes a preview only once', async () => {
  let fake = fakeDb(async () => ({ rows: [{ id: previewId }] }));
  assert.equal(await consumeClosurePreview(fake.db, { previewId, closureId }), true);
  const { sql, values } = only(fake);
  assertIncludes(sql, [
    'UPDATE bookings.closure_previews SET consumed_at = CURRENT_TIMESTAMP, closure_id = $2::uuid',
    'WHERE id = $1::uuid AND consumed_at IS NULL RETURNING id'
  ]);
  assert.deepEqual(values, [previewId, closureId]);

  fake = fakeDb();
  assert.equal(await consumeClosurePreview(fake.db, { previewId, closureId }), false);
});

test('selectIdempotencyRecord is scoped by caller, user, endpoint and key', async () => {
  const row = { requestFingerprint: 'f'.repeat(64), responseStatus: 201, responseBody: { closureId } };
  let fake = fakeDb(async () => ({ rows: [row] }));
  const scope = { callerService: 'maintenance', userId: adminId, endpoint: 'POST /internal/v1/facility-closures', idempotencyKey: key };

  assert.equal(await selectIdempotencyRecord(fake.db, scope), row);
  const { sql, values } = only(fake);
  assertIncludes(sql, [
    'FROM bookings.idempotency_records',
    'WHERE caller_service = $1::text AND user_id = $2::uuid AND endpoint = $3::text AND idempotency_key = $4::uuid'
  ]);
  assert.deepEqual(values, ['maintenance', adminId, 'POST /internal/v1/facility-closures', key]);

  fake = fakeDb();
  assert.equal(await selectIdempotencyRecord(fake.db, scope), null);
});

test('insertIdempotencyRecord stores the fingerprint and the JSON result', async () => {
  const fake = fakeDb();
  const body = { closureId, cancelledBookingCount: 2 };

  assert.equal(await insertIdempotencyRecord(fake.db, {
    callerService: 'maintenance',
    userId: adminId,
    endpoint: 'POST /internal/v1/facility-closures',
    idempotencyKey: key,
    requestFingerprint: 'a'.repeat(64),
    responseStatus: 201,
    responseBody: body
  }), undefined);

  const { sql, values } = only(fake);
  assertIncludes(sql, [
    'INSERT INTO bookings.idempotency_records (caller_service, user_id, endpoint, idempotency_key, request_fingerprint, response_status, response_body)',
    '$7::jsonb)'
  ]);
  assert.deepEqual(values, ['maintenance', adminId, 'POST /internal/v1/facility-closures', key, 'a'.repeat(64), 201, JSON.stringify(body)]);
});

test('insertNotificationJob queues a job without storing an email address', async () => {
  const fake = fakeDb(async () => ({ rows: [{ id: 'job-1' }] }));
  const payload = { facilityName: 'Pool', startAt: startAt.toISOString() };

  assert.equal(await insertNotificationJob(fake.db, {
    bookingId: bookingIds[0], closureId, userId, kind: 'BOOKING_CANCELLED_BY_CLOSURE', payload
  }), 'job-1');

  const { sql, values } = only(fake);
  assert.ok(sql.startsWith('INSERT INTO bookings.notification_jobs (booking_id, closure_id, user_id, kind, payload)'), sql);
  assert.equal(/recipient_email|recipient_name/.test(sql), false);
  assert.deepEqual(values, [bookingIds[0], closureId, userId, 'BOOKING_CANCELLED_BY_CLOSURE', JSON.stringify(payload)]);

  const plain = fakeDb(async () => ({ rows: [{ id: 'job-2' }] }));
  await insertNotificationJob(plain.db, { bookingId: bookingIds[0], userId, kind: 'BOOKING_CANCELLED', payload: {} });
  assert.equal(plain.calls[0].values[1], null);
});

test('database errors reach the caller unchanged', async () => {
  const failure = new Error('database down');
  const fake = fakeDb(async () => {
    throw failure;
  });
  const isFailure = (error) => error === failure;

  await assert.rejects(insertClosure(fake.db, { facilityId, createdBy: adminId, startAt, endAt, reason: 'x' }), isFailure);
  await assert.rejects(clearClosure(fake.db, { closureId, clearedBy: adminId, reason: 'x' }), isFailure);
  await assert.rejects(selectAffectedBookingsForUpdate(fake.db, facilityId, startAt, endAt), isFailure);
  await assert.rejects(cancelBookingsForClosure(fake.db, { bookingIds, closureId, cancelledBy: adminId, reason: 'x' }), isFailure);
  await assert.rejects(consumeClosurePreview(fake.db, { previewId, closureId }), isFailure);
  await assert.rejects(insertIdempotencyRecord(fake.db, { callerService: 'm', userId, endpoint: 'e', idempotencyKey: key, requestFingerprint: 'a'.repeat(64), responseStatus: 201, responseBody: {} }), isFailure);
  await assert.rejects(insertNotificationJob(fake.db, { bookingId: bookingIds[0], userId, kind: 'BOOKING_CANCELLED', payload: {} }), isFailure);
});
