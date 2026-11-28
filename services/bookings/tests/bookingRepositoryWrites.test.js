import assert from 'node:assert/strict';
import test from 'node:test';

import {
  countActiveBookingsForUnit,
  insertBooking,
  lockUnitForBooking
} from '../src/repositories/bookingRepository.js';

const unitId = '33333333-3333-4333-8333-333333333333';
const facilityId = '55555555-5555-4555-8555-555555555555';
const userId = '22222222-2222-4222-8222-222222222222';
const now = new Date('2026-12-01T08:00:00Z');
const startAt = new Date('2026-12-07T06:00:00Z');
const endAt = new Date('2026-12-07T07:00:00Z');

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

test('lockUnitForBooking takes the transaction-scoped advisory lock from the protocol', async () => {
  const fake = fakeDb();

  const result = await lockUnitForBooking(fake.db, unitId);

  assert.equal(result, undefined);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].text, 'SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))');
  assert.deepEqual(fake.calls[0].values, [unitId]);
  assertNoTransactionControl(fake);
});

test('countActiveBookingsForUnit counts confirmed bookings of the unit that have not ended', async () => {
  const fake = fakeDb(async () => ({ rows: [{ count: 2 }] }));

  const count = await countActiveBookingsForUnit(fake.db, unitId, now);

  assert.equal(count, 2);
  assert.equal(fake.calls.length, 1);
  assert.equal(
    squash(fake.calls[0].text),
    'SELECT count(*)::integer AS "count" FROM bookings.bookings ' +
      "WHERE unit_id = $1::uuid AND status = 'CONFIRMED' AND end_at > $2::timestamptz"
  );
  assert.deepEqual(fake.calls[0].values, [unitId, now]);
  assert.equal(/facility_id|FOR UPDATE/i.test(fake.calls[0].text), false);
  assertNoTransactionControl(fake);
});

test('insertBooking inserts one confirmed booking with the values in column order', async () => {
  const row = { id: 'b1', facilityId, userId, unitId, startAt, endAt, status: 'CONFIRMED', createdAt: now };
  const fake = fakeDb(async () => ({ rows: [row] }));

  const result = await insertBooking(fake.db, { facilityId, userId, unitId, startAt, endAt });

  assert.equal(result, row);
  assert.equal(fake.calls.length, 1);
  const sql = squash(fake.calls[0].text);
  assert.ok(sql.startsWith(
    'INSERT INTO bookings.bookings (facility_id, user_id, unit_id, start_at, end_at) ' +
      'VALUES ($1::uuid, $2::uuid, $3::uuid, $4::timestamptz, $5::timestamptz) RETURNING'
  ), sql);
  assert.deepEqual(fake.calls[0].values, [facilityId, userId, unitId, startAt, endAt]);
  assert.equal(/status\s*\)|'CANCELLED'|cancel/i.test(sql.slice(0, sql.indexOf('RETURNING'))), false);
  for (const column of ['id', '"facilityId"', '"userId"', '"unitId"', '"startAt"', '"endAt"', 'status', '"createdAt"']) {
    assert.ok(sql.includes(column), column);
  }
  assertNoTransactionControl(fake);
});

test('an overlap error from the database reaches the caller unchanged', async () => {
  const conflict = Object.assign(new Error('conflicting key value violates exclusion constraint'), {
    code: '23P01',
    constraint: 'bookings_no_overlap'
  });
  const fake = fakeDb(async () => {
    throw conflict;
  });

  await assert.rejects(
    insertBooking(fake.db, { facilityId, userId, unitId, startAt, endAt }),
    (error) => error === conflict
  );
});

test('lock and count errors reach the caller unchanged', async () => {
  const failure = Object.assign(new Error('lock timeout'), { code: '55P03' });
  const fake = fakeDb(async () => {
    throw failure;
  });

  await assert.rejects(lockUnitForBooking(fake.db, unitId), (error) => error === failure);
  await assert.rejects(countActiveBookingsForUnit(fake.db, unitId, now), (error) => error === failure);
});
