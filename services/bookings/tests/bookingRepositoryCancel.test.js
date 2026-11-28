import assert from 'node:assert/strict';
import test from 'node:test';

import {
  cancelBooking,
  selectBookingByIdForUpdate,
  selectBookingFacilityId,
  selectBookings
} from '../src/repositories/bookingRepository.js';

const bookingId = '77777777-7777-4777-8777-777777777777';
const facilityId = '55555555-5555-4555-8555-555555555555';
const userId = '22222222-2222-4222-8222-222222222222';
const adminId = '11111111-1111-4111-8111-111111111111';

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

function assertNoTransactionControl(fake) {
  for (const call of fake.calls) {
    assert.equal(/^(BEGIN|COMMIT|ROLLBACK)/i.test(call.text.trim()), false);
  }
}

test('selectBookings filters with nullable parameters and fetches one extra row', async () => {
  const rows = [{ id: bookingId }];
  const fake = fakeDb(async () => ({ rows }));
  const fromAt = new Date('2026-11-01T00:00:00Z');
  const toAt = new Date('2026-12-01T00:00:00Z');

  const result = await selectBookings(fake.db, { userId, facilityId, status: 'CONFIRMED', fromAt, toAt, limit: 50, offset: 100 });

  assert.equal(result, rows);
  assert.equal(fake.calls.length, 1);
  assert.deepEqual(fake.calls[0].values, [userId, facilityId, 'CONFIRMED', fromAt, toAt, 51, 100]);

  const sql = squash(fake.calls[0].text);
  for (const fragment of [
    'FROM bookings.bookings b JOIN bookings.facilities f ON f.id = b.facility_id',
    'WHERE ($1::uuid IS NULL OR b.user_id = $1::uuid)',
    'AND ($2::uuid IS NULL OR b.facility_id = $2::uuid)',
    'AND ($3::text IS NULL OR b.status = $3::text)',
    'AND ($4::timestamptz IS NULL OR b.end_at > $4::timestamptz)',
    'AND ($5::timestamptz IS NULL OR b.start_at < $5::timestamptz)',
    'ORDER BY b.start_at DESC, b.id DESC LIMIT $6::integer OFFSET $7::integer',
    'f.name AS "facilityName"'
  ]) {
    assert.ok(sql.includes(fragment), fragment);
  }
  assert.equal(/FOR UPDATE/i.test(sql), false);
  assertNoTransactionControl(fake);
});

test('selectBookings passes null for filters that are not given', async () => {
  const fake = fakeDb();

  await selectBookings(fake.db, { limit: 20, offset: 0 });

  assert.deepEqual(fake.calls[0].values, [null, null, null, null, null, 21, 0]);
});

test('selectBookingFacilityId reads without a lock and returns null when missing', async () => {
  let fake = fakeDb(async () => ({ rows: [{ facilityId }] }));
  assert.equal(await selectBookingFacilityId(fake.db, bookingId), facilityId);
  assert.equal(
    squash(fake.calls[0].text),
    'SELECT facility_id AS "facilityId" FROM bookings.bookings WHERE id = $1::uuid'
  );
  assert.deepEqual(fake.calls[0].values, [bookingId]);

  fake = fakeDb();
  assert.equal(await selectBookingFacilityId(fake.db, bookingId), null);
});

test('selectBookingByIdForUpdate locks exactly the booking row', async () => {
  const row = { id: bookingId, status: 'CONFIRMED' };
  let fake = fakeDb(async () => ({ rows: [row] }));

  assert.equal(await selectBookingByIdForUpdate(fake.db, bookingId), row);
  const sql = squash(fake.calls[0].text);
  assert.ok(sql.includes('FROM bookings.bookings WHERE id = $1::uuid FOR UPDATE'), sql);
  assert.equal(/JOIN/i.test(sql), false);
  assert.deepEqual(fake.calls[0].values, [bookingId]);

  fake = fakeDb();
  assert.equal(await selectBookingByIdForUpdate(fake.db, bookingId), null);
});

test('cancelBooking updates only a CONFIRMED booking and records who, when and why', async () => {
  const row = { id: bookingId, status: 'CANCELLED' };
  let fake = fakeDb(async () => ({ rows: [row] }));

  assert.equal(await cancelBooking(fake.db, { bookingId, cancelledBy: adminId, reason: 'Pool maintenance' }), row);
  const sql = squash(fake.calls[0].text);
  for (const fragment of [
    "UPDATE bookings.bookings SET status = 'CANCELLED'",
    'cancelled_by = $2::uuid',
    'cancelled_at = CURRENT_TIMESTAMP',
    'cancellation_reason = $3::text',
    'updated_at = CURRENT_TIMESTAMP',
    "WHERE id = $1::uuid AND status = 'CONFIRMED' RETURNING"
  ]) {
    assert.ok(sql.includes(fragment), fragment);
  }
  assert.deepEqual(fake.calls[0].values, [bookingId, adminId, 'Pool maintenance']);
  assertNoTransactionControl(fake);

  fake = fakeDb();
  assert.equal(await cancelBooking(fake.db, { bookingId, cancelledBy: adminId, reason: 'x' }), null);
});

test('database errors reach the caller unchanged', async () => {
  const failure = new Error('database down');
  const fake = fakeDb(async () => {
    throw failure;
  });

  await assert.rejects(selectBookings(fake.db, { limit: 1, offset: 0 }), (error) => error === failure);
  await assert.rejects(selectBookingFacilityId(fake.db, bookingId), (error) => error === failure);
  await assert.rejects(selectBookingByIdForUpdate(fake.db, bookingId), (error) => error === failure);
  await assert.rejects(cancelBooking(fake.db, { bookingId, cancelledBy: adminId, reason: 'x' }), (error) => error === failure);
});
