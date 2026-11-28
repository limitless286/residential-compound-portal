import assert from 'node:assert/strict';
import test from 'node:test';

process.env.DATABASE_URL = 'postgresql://u:p@localhost/db';

const { database } = await import('../src/config/database.js');
const { cancelBookingById, listBookings } = await import('../src/services/bookingService.js');

const bookingId = '77777777-7777-4777-8777-777777777777';
const facilityId = '55555555-5555-4555-8555-555555555555';
const unitId = '33333333-3333-4333-8333-333333333333';
const resident = { id: '22222222-2222-4222-8222-222222222222', role: 'RESIDENT', unitId };
const otherResident = { id: '88888888-8888-4888-8888-888888888888', role: 'RESIDENT', unitId };
const admin = { id: '11111111-1111-4111-8111-111111111111', role: 'ADMIN', unitId: null };
const NOW = new Date('2026-12-01T08:00:00Z');
const MINUTE = 60 * 1000;

const policy = {
  maxFutureBookingsPerUnit: 2,
  advanceDays: 7,
  cancellationCutoffMinutes: 120,
  allowedDurationMinutes: [60, 120]
};

function bookingRow(overrides = {}) {
  return {
    id: bookingId,
    facilityId,
    userId: resident.id,
    unitId,
    startAt: new Date('2026-12-07T06:00:00Z'),
    endAt: new Date('2026-12-07T07:00:00Z'),
    status: 'CONFIRMED',
    cancelledBy: null,
    cancelledAt: null,
    cancellationReason: null,
    closureId: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides
  };
}

function startingIn(minutes, overrides = {}) {
  const startAt = new Date(NOW.getTime() + minutes * MINUTE);
  return bookingRow({ startAt, endAt: new Date(startAt.getTime() + 60 * MINUTE), ...overrides });
}

function kindOf(text) {
  const start = text.trim();
  if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(start)) {
    return start;
  }
  if (start.startsWith('SELECT set_config')) {
    return 'SET_CONFIG';
  }
  if (text.includes('UPDATE bookings.bookings')) {
    return 'CANCEL';
  }
  if (text.includes('JOIN bookings.facilities')) {
    return 'LIST';
  }
  if (text.includes('FOR UPDATE') && text.includes('FROM bookings.facilities')) {
    return 'FACILITY_LOCK';
  }
  if (text.includes('FOR UPDATE') && text.includes('FROM bookings.bookings')) {
    return 'BOOKING_LOCK';
  }
  if (text.includes('FROM bookings.booking_policies')) {
    return 'POLICY';
  }
  if (text.includes('SELECT facility_id AS "facilityId"')) {
    return 'FACILITY_ID';
  }
  return 'OTHER';
}

function useFakeDatabase(replies = {}) {
  const fake = { statements: [], connectCount: 0, releaseCount: 0 };
  const defaults = {
    FACILITY_ID: { rows: [{ facilityId }] },
    FACILITY_LOCK: { rows: [{ id: facilityId, status: 'ACTIVE' }] },
    BOOKING_LOCK: { rows: [bookingRow()] },
    POLICY: { rows: [policy] },
    LIST: { rows: [] },
    ...replies
  };

  async function run(text, values) {
    const kind = kindOf(text);
    fake.statements.push({ kind, values });
    const reply = defaults[kind];
    if (reply instanceof Error) {
      throw reply;
    }
    if (kind === 'CANCEL' && reply === undefined) {
      return { rows: [{ ...bookingRow(), status: 'CANCELLED', cancelledBy: values[1], cancellationReason: values[2], cancelledAt: NOW }] };
    }
    return reply ?? { rows: [] };
  }

  database.query = run;
  database.connect = async () => {
    fake.connectCount += 1;
    return { query: run, release() { fake.releaseCount += 1; } };
  };

  return fake;
}

function kinds(fake) {
  return fake.statements.map((statement) => statement.kind);
}

function valuesOf(fake, kind) {
  return fake.statements.find((statement) => statement.kind === kind)?.values;
}

async function rejectsWith(promise, status, code, name) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.status, status, name);
    assert.equal(error.code, code, name);
    return true;
  });
}

function cancel(actor, body, now = NOW, id = bookingId) {
  return cancelBookingById(actor, id, body, 'request-cancel', now);
}

test.after(async () => {
  await database.end();
});

test('residents list only their own bookings; admins list everyone', async () => {
  let fake = useFakeDatabase();
  await listBookings(resident, {});
  assert.deepEqual(valuesOf(fake, 'LIST'), [resident.id, null, null, null, null, 51, 0]);
  assert.equal(fake.connectCount, 0);

  fake = useFakeDatabase();
  await listBookings(admin, {});
  assert.deepEqual(valuesOf(fake, 'LIST'), [null, null, null, null, null, 51, 0]);
});

test('list filters are validated and passed through', async () => {
  const fake = useFakeDatabase();

  await listBookings(admin, {
    status: 'CANCELLED',
    facilityId: facilityId.toUpperCase(),
    from: '2026-12-01T00:00:00+02:00',
    to: '2026-12-08T00:00:00Z',
    limit: '10',
    offset: '20'
  });

  assert.deepEqual(valuesOf(fake, 'LIST'), [
    null, facilityId, 'CANCELLED', '2026-11-30T22:00:00.000Z', '2026-12-08T00:00:00.000Z', 11, 20
  ]);
});

test('list pages: one extra row means there is more', async () => {
  const rows = Array.from({ length: 3 }, (_, index) => bookingRow({ id: `b${index}` }));

  useFakeDatabase({ LIST: { rows } });
  let result = await listBookings(resident, { limit: '2' });
  assert.deepEqual(result.bookings.map((row) => row.id), ['b0', 'b1']);
  assert.deepEqual(result.pagination, { limit: 2, offset: 0, hasMore: true });

  useFakeDatabase({ LIST: { rows: rows.slice(0, 2) } });
  result = await listBookings(resident, { limit: '2' });
  assert.equal(result.bookings.length, 2);
  assert.equal(result.pagination.hasMore, false);
});

test('bad list queries are 400 before the database; a resident cannot ask for another user', async () => {
  const cases = [
    ['userId filter', { userId: otherResident.id }],
    ['lowercase status', { status: 'cancelled' }],
    ['unknown status', { status: 'PENDING' }],
    ['bad facilityId', { facilityId: 'pool' }],
    ['from without timezone', { from: '2026-12-01T00:00:00' }],
    ['to not after from', { from: '2026-12-02T00:00:00Z', to: '2026-12-01T00:00:00Z' }],
    ['limit 0', { limit: '0' }],
    ['limit 101', { limit: '101' }],
    ['decimal limit', { limit: '1.5' }],
    ['text offset', { offset: 'abc' }],
    ['offset too big', { offset: '10001' }],
    ['repeated status', { status: ['CONFIRMED', 'CANCELLED'] }]
  ];

  for (const [name, query] of cases) {
    const fake = useFakeDatabase();
    await rejectsWith(listBookings(resident, query), 400, 'INVALID_INPUT', name);
    assert.equal(fake.statements.length, 0, name);
  }
});

test('listing needs a known role', async () => {
  await rejectsWith(listBookings(undefined, {}), 401, 'UNAUTHORIZED', 'no actor');
  await rejectsWith(listBookings({ id: 'x', role: 'MANAGER' }, {}), 403, 'FORBIDDEN', 'unknown role');
});

test('a resident cancels their own booking: protocol lock order, default reason, logged', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const fake = useFakeDatabase();

  const result = await cancel(resident, undefined);

  assert.equal(result.status, 'CANCELLED');
  assert.deepEqual(kinds(fake), [
    'BEGIN', 'SET_CONFIG', 'FACILITY_ID', 'FACILITY_LOCK', 'BOOKING_LOCK', 'POLICY', 'CANCEL', 'COMMIT'
  ]);
  assert.deepEqual(valuesOf(fake, 'FACILITY_LOCK'), [facilityId]);
  assert.deepEqual(valuesOf(fake, 'BOOKING_LOCK'), [bookingId]);
  assert.deepEqual(valuesOf(fake, 'CANCEL'), [bookingId, resident.id, 'Cancelled by resident.']);
  assert.equal(fake.releaseCount, 1);

  const entry = JSON.parse(log.mock.calls[0].arguments[0]);
  assert.equal(entry.action, 'BOOKING_CANCEL');
  assert.equal(entry.actorId, resident.id);
  assert.equal(entry.actorRole, 'RESIDENT');
  assert.equal(entry.bookingId, bookingId);
  assert.equal(JSON.stringify(entry).includes('Cancelled by resident'), false);
});

test('a resident may give a reason, which is trimmed', async (t) => {
  t.mock.method(console, 'log', () => {});
  const fake = useFakeDatabase();

  await cancel(resident, { reason: '  Plans changed  ' });

  assert.equal(valuesOf(fake, 'CANCEL')[2], 'Plans changed');
});

test("another resident's booking and an unknown booking both look like 404", async () => {
  let fake = useFakeDatabase();
  await rejectsWith(cancel(otherResident, {}), 404, 'BOOKING_NOT_FOUND', 'not theirs');
  assert.equal(kinds(fake).includes('CANCEL'), false);
  assert.equal(kinds(fake).at(-1), 'ROLLBACK');

  fake = useFakeDatabase({ FACILITY_ID: { rows: [] } });
  await rejectsWith(cancel(resident, {}), 404, 'BOOKING_NOT_FOUND', 'unknown');
  assert.deepEqual(kinds(fake), ['BEGIN', 'SET_CONFIG', 'FACILITY_ID', 'ROLLBACK']);
});

test('residents must cancel at least cancellationCutoffMinutes before the start', async (t) => {
  t.mock.method(console, 'log', () => {});

  let fake = useFakeDatabase({ BOOKING_LOCK: { rows: [startingIn(120)] } });
  await cancel(resident, {});
  assert.equal(kinds(fake).includes('CANCEL'), true, 'exactly at the cutoff');

  fake = useFakeDatabase({ BOOKING_LOCK: { rows: [startingIn(119)] } });
  await rejectsWith(cancel(resident, {}), 409, 'CANCELLATION_TOO_LATE', 'one minute late');
  assert.equal(kinds(fake).includes('CANCEL'), false);
  assert.equal(kinds(fake).at(-1), 'ROLLBACK');

  fake = useFakeDatabase({ BOOKING_LOCK: { rows: [startingIn(1)] }, POLICY: { rows: [{ ...policy, cancellationCutoffMinutes: 0 }] } });
  await cancel(resident, {});
  assert.equal(kinds(fake).includes('CANCEL'), true, 'cutoff 0');
});

test('admins must give a reason, checked before the database', async () => {
  for (const [name, body] of [['no body', undefined], ['no reason', {}], ['empty', { reason: '' }], ['spaces', { reason: '   ' }], ['not text', { reason: 5 }]]) {
    const fake = useFakeDatabase();
    await rejectsWith(cancel(admin, body), 400, 'INVALID_INPUT', name);
    assert.equal(fake.connectCount, 0, name);
  }
});

test('admins can cancel any booking that has not ended, even inside the cutoff, without reading the policy', async (t) => {
  t.mock.method(console, 'log', () => {});

  for (const [name, row] of [
    ['inside the cutoff', startingIn(30, { userId: otherResident.id })],
    ['already started', startingIn(-30)]
  ]) {
    const fake = useFakeDatabase({ BOOKING_LOCK: { rows: [row] } });
    const result = await cancel(admin, { reason: 'Pool maintenance' });
    assert.equal(result.status, 'CANCELLED', name);
    assert.deepEqual(valuesOf(fake, 'CANCEL'), [bookingId, admin.id, 'Pool maintenance'], name);
    assert.equal(kinds(fake).includes('POLICY'), false, name);
  }
});

test('bookings that ended or are not confirmed cannot be cancelled', async () => {
  const cases = [
    ['ended', admin, startingIn(-60)],
    ['ended for a resident', resident, startingIn(-60)],
    ['already cancelled', resident, bookingRow({ status: 'CANCELLED' })],
    ['completed', admin, bookingRow({ status: 'COMPLETED' })]
  ];

  for (const [name, actor, row] of cases) {
    const fake = useFakeDatabase({ BOOKING_LOCK: { rows: [row] } });
    await rejectsWith(cancel(actor, { reason: 'x' }), 409, 'BOOKING_NOT_CANCELLABLE', name);
    assert.equal(kinds(fake).includes('CANCEL'), false, name);
    assert.equal(kinds(fake).at(-1), 'ROLLBACK', name);
  }
});

test('a booking cancelled by someone else meanwhile is 409, not a second cancellation', async () => {
  const fake = useFakeDatabase({ CANCEL: { rows: [] } });

  await rejectsWith(cancel(resident, {}), 409, 'BOOKING_NOT_CANCELLABLE', 'race');
  assert.equal(kinds(fake).at(-1), 'ROLLBACK');
});

test('bad cancel requests are refused before the database', async () => {
  const cases = [
    ['no actor', undefined, {}, bookingId, 401, 'UNAUTHORIZED'],
    ['unknown role', { id: 'x', role: 'MANAGER' }, {}, bookingId, 403, 'FORBIDDEN'],
    ['bad id', resident, {}, 'not-a-uuid', 400, 'INVALID_INPUT'],
    ['unknown field', resident, { reason: 'x', status: 'CANCELLED' }, bookingId, 400, 'INVALID_INPUT'],
    ['array body', resident, ['x'], bookingId, 400, 'INVALID_INPUT'],
    ['reason too long', admin, { reason: 'x'.repeat(501) }, bookingId, 400, 'INVALID_INPUT']
  ];

  for (const [name, actor, body, id, status, code] of cases) {
    const fake = useFakeDatabase();
    await rejectsWith(cancel(actor, body, NOW, id), status, code, name);
    assert.equal(fake.connectCount, 0, name);
  }
});

test('a lock timeout during cancellation is 503 SERVICE_BUSY', async () => {
  const fake = useFakeDatabase({ FACILITY_LOCK: Object.assign(new Error('lock timeout'), { code: '55P03' }) });

  await rejectsWith(cancel(resident, {}), 503, 'SERVICE_BUSY', 'timeout');
  assert.equal(kinds(fake).at(-1), 'ROLLBACK');
});
