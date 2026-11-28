import assert from 'node:assert/strict';
import test from 'node:test';

import { selectBlockingBookings } from '../src/repositories/bookingRepository.js';
import { selectActiveClosures } from '../src/repositories/closureRepository.js';

const facilityId = '55555555-5555-4555-8555-555555555555';
const fromAt = new Date('2026-12-06T22:00:00Z');
const toAt = new Date('2026-12-07T22:00:00Z');

function fakeDb(query = async () => ({ rows: [] })) {
  const fake = { calls: [] };

  fake.db = {
    async query(text, values) {
      fake.calls.push({ text, values });
      return query();
    }
  };

  return fake;
}

function squash(text) {
  return text.replace(/\s+/g, ' ').trim();
}

const reads = [
  {
    name: 'selectBlockingBookings',
    read: selectBlockingBookings,
    table: 'FROM bookings.bookings',
    status: "AND status IN ('CONFIRMED', 'COMPLETED')",
    hidden: ['user_id', 'unit_id', 'cancellation_reason', 'cancelled_by']
  },
  {
    name: 'selectActiveClosures',
    read: selectActiveClosures,
    table: 'FROM bookings.facility_closures',
    status: "AND status = 'ACTIVE'",
    hidden: ['reason', 'created_by', 'maintenance_request_id', 'cleared_by']
  }
];

for (const spec of reads) {
  test(`${spec.name} sends one read on its own table with the right filters`, async () => {
    const fake = fakeDb();

    await spec.read(fake.db, facilityId, fromAt, toAt);

    assert.equal(fake.calls.length, 1);
    const sql = squash(fake.calls[0].text);
    assert.ok(sql.startsWith('SELECT id, start_at AS "startAt", end_at AS "endAt"'), sql);
    assert.ok(sql.includes(spec.table), spec.name);
    assert.ok(sql.includes('WHERE facility_id = $1::uuid'), spec.name);
    assert.ok(sql.includes(spec.status), spec.name);
    assert.ok(sql.includes('AND start_at < $3::timestamptz AND end_at > $2::timestamptz'), spec.name);
    assert.ok(sql.endsWith('ORDER BY start_at ASC, id ASC'), spec.name);
  });

  test(`${spec.name} passes facility id, from and to in that order`, async () => {
    const fake = fakeDb();

    await spec.read(fake.db, facilityId, fromAt, toAt);

    assert.deepEqual(fake.calls[0].values, [facilityId, fromAt, toAt]);
  });

  test(`${spec.name} returns the rows unchanged`, async () => {
    const rows = [{ id: 'a', startAt: fromAt, endAt: toAt }];
    const fake = fakeDb(async () => ({ rows }));

    assert.equal(await spec.read(fake.db, facilityId, fromAt, toAt), rows);
  });

  test(`${spec.name} never selects private columns, locks or controls the transaction`, async () => {
    const fake = fakeDb();

    await spec.read(fake.db, facilityId, fromAt, toAt);

    const sql = squash(fake.calls[0].text);
    const selected = sql.slice(0, sql.indexOf(' FROM '));
    for (const column of spec.hidden) {
      assert.equal(selected.includes(column), false, `${spec.name} selects ${column}`);
    }
    assert.equal(/FOR UPDATE|BEGIN|COMMIT|ROLLBACK|pg_advisory/i.test(sql), false);
  });

  test(`${spec.name} lets database errors through unchanged`, async () => {
    const failure = new Error('database down');
    const fake = fakeDb(async () => {
      throw failure;
    });

    await assert.rejects(spec.read(fake.db, facilityId, fromAt, toAt), (error) => error === failure);
  });
}
