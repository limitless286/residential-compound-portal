import assert from 'node:assert/strict';
import test from 'node:test';

process.env.DATABASE_URL = 'postgresql://u:p@localhost/db';

const { database } = await import('../src/config/database.js');
const { createBooking } = await import('../src/services/bookingService.js');

const facilityId = '55555555-5555-4555-8555-555555555555';
const unitId = '33333333-3333-4333-8333-333333333333';
const resident = { id: '22222222-2222-4222-8222-222222222222', role: 'RESIDENT', unitId };
const admin = { id: '11111111-1111-4111-8111-111111111111', role: 'ADMIN', unitId: null };
const NOW = new Date('2026-12-01T08:00:00Z');
const START = '2026-12-07T06:00:00.000Z';
const END = '2026-12-07T07:00:00.000Z';
const validBody = { facilityId, startAt: START, endAt: END };

const policy = {
  maxFutureBookingsPerUnit: 2,
  advanceDays: 7,
  cancellationCutoffMinutes: 120,
  allowedDurationMinutes: [60, 120]
};

function facilityRow(status = 'ACTIVE') {
  return {
    id: facilityId,
    name: 'Pool',
    description: '',
    locationDescription: 'Block A',
    status,
    createdAt: new Date('2026-11-01T08:00:00Z'),
    updatedAt: new Date('2026-11-01T08:00:00Z')
  };
}

const mondayHours = [{ dayOfWeek: 1, opensAt: '08:00', closesAt: '12:00' }];

function kindOf(text) {
  const start = text.trim();
  if (start === 'BEGIN' || start === 'COMMIT' || start === 'ROLLBACK') {
    return start;
  }
  if (start.startsWith('SELECT set_config')) {
    return 'SET_CONFIG';
  }
  if (text.includes('pg_advisory_xact_lock')) {
    return 'UNIT_LOCK';
  }
  if (text.includes('FOR UPDATE')) {
    return 'FACILITY_LOCK';
  }
  if (text.includes('FROM bookings.booking_policies')) {
    return 'POLICY';
  }
  if (text.includes('count(*)')) {
    return 'COUNT';
  }
  if (text.includes('INSERT INTO bookings.bookings')) {
    return 'INSERT';
  }
  if (text.includes('FROM bookings.opening_hours')) {
    return 'HOURS';
  }
  if (text.includes('FROM bookings.facility_closures')) {
    return 'CLOSURES';
  }
  if (text.includes('FROM bookings.bookings')) {
    return 'BOOKINGS';
  }
  return 'OTHER';
}

function insertedRow(values) {
  return {
    id: '77777777-7777-4777-8777-777777777777',
    facilityId: values[0],
    userId: values[1],
    unitId: values[2],
    startAt: new Date(values[3]),
    endAt: new Date(values[4]),
    status: 'CONFIRMED',
    createdAt: NOW
  };
}

function useFakeDatabase(replies = {}) {
  const fake = { statements: [], connectCount: 0, releaseCount: 0 };
  const defaults = {
    FACILITY_LOCK: { rows: [facilityRow()] },
    POLICY: { rows: [policy] },
    COUNT: { rows: [{ count: 0 }] },
    HOURS: { rows: mondayHours },
    BOOKINGS: { rows: [] },
    CLOSURES: { rows: [] },
    ...replies
  };

  async function run(text, values) {
    const kind = kindOf(text);
    fake.statements.push({ kind, text, values });
    const reply = defaults[kind];
    if (reply instanceof Error) {
      throw reply;
    }
    if (kind === 'INSERT' && reply === undefined) {
      return { rows: [insertedRow(values)] };
    }
    return reply ?? { rows: [] };
  }

  database.query = async () => {
    throw new Error('booking creation must use the transaction client');
  };
  database.connect = async () => {
    fake.connectCount += 1;
    return {
      query: run,
      release() {
        fake.releaseCount += 1;
      }
    };
  };

  return fake;
}

function kinds(fake) {
  return fake.statements.map((statement) => statement.kind);
}

function valuesOf(fake, kind) {
  return fake.statements.find((statement) => statement.kind === kind)?.values;
}

function create(body, options = {}) {
  const actor = 'actor' in options ? options.actor : resident;
  return createBooking(actor, body, 'request-book', options.now ?? NOW);
}

async function rejectsWith(promise, status, code, name) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.status, status, name);
    assert.equal(error.code, code, name);
    return true;
  });
}

test.after(async () => {
  await database.end();
});

test('a resident books a free slot: locks first, every read after them, one insert', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const fake = useFakeDatabase();

  const booking = await create(validBody);

  assert.equal(booking.status, 'CONFIRMED');
  assert.equal(booking.facilityId, facilityId);
  assert.deepEqual(kinds(fake), [
    'BEGIN', 'SET_CONFIG', 'UNIT_LOCK', 'FACILITY_LOCK', 'POLICY', 'COUNT',
    'HOURS', 'BOOKINGS', 'CLOSURES', 'INSERT', 'COMMIT'
  ]);
  assert.deepEqual(valuesOf(fake, 'UNIT_LOCK'), [unitId]);
  assert.deepEqual(valuesOf(fake, 'FACILITY_LOCK'), [facilityId]);
  assert.deepEqual(valuesOf(fake, 'COUNT'), [unitId, NOW]);
  assert.deepEqual(valuesOf(fake, 'INSERT'), [facilityId, resident.id, unitId, START, END]);
  assert.equal(fake.connectCount, 1);
  assert.equal(fake.releaseCount, 1);

  assert.equal(log.mock.calls.length, 1);
  const entry = JSON.parse(log.mock.calls[0].arguments[0]);
  assert.equal(entry.action, 'BOOKING_CREATE');
  assert.equal(entry.actorId, resident.id);
  assert.equal(entry.bookingId, booking.id);
  assert.equal(entry.facilityId, facilityId);
  assert.equal(entry.requestId, 'request-book');
});

test('times with a +02:00 offset are stored as the same UTC instant', async (t) => {
  t.mock.method(console, 'log', () => {});
  const fake = useFakeDatabase();

  await create({ facilityId, startAt: '2026-12-07T08:00:00+02:00', endAt: '2026-12-07T09:00:00+02:00' });

  assert.deepEqual(valuesOf(fake, 'INSERT').slice(3), [START, END]);
});

test('only residents with a unit may book, checked before the database', async () => {
  const cases = [
    ['no actor', undefined, 401, 'UNAUTHORIZED'],
    ['admin', admin, 403, 'FORBIDDEN'],
    ['resident without a unit', { ...resident, unitId: null }, 403, 'FORBIDDEN'],
    ['unknown role', { ...resident, role: 'MANAGER' }, 403, 'FORBIDDEN']
  ];

  for (const [name, actor, status, code] of cases) {
    const fake = useFakeDatabase();
    await rejectsWith(create(validBody, { actor }), status, code, name);
    assert.equal(fake.connectCount, 0, name);
  }
});

test('malformed bodies are 400 before the database', async () => {
  const cases = [
    ['not an object', null],
    ['array', [validBody]],
    ['userId in the body', { ...validBody, userId: resident.id }],
    ['unitId in the body', { ...validBody, unitId }],
    ['missing facilityId', { startAt: START, endAt: END }],
    ['bad facilityId', { ...validBody, facilityId: 'pool' }],
    ['startAt without a timezone', { ...validBody, startAt: '2026-12-07T08:00:00' }],
    ['impossible date', { ...validBody, startAt: '2026-02-30T08:00:00Z' }],
    ['end before start', { ...validBody, endAt: '2026-12-07T05:00:00Z' }],
    ['end equals start', { ...validBody, endAt: START }],
    ['part of a minute', { ...validBody, endAt: '2026-12-07T07:00:30Z' }],
    ['in the past', { ...validBody, startAt: '2026-11-30T06:00:00Z', endAt: '2026-11-30T07:00:00Z' }],
    ['starting exactly now', { ...validBody, startAt: '2026-12-01T08:00:00Z', endAt: '2026-12-01T09:00:00Z' }]
  ];

  for (const [name, body] of cases) {
    const fake = useFakeDatabase();
    await rejectsWith(create(body), 400, 'INVALID_INPUT', name);
    assert.equal(fake.connectCount, 0, name);
  }
});

test('rule violations found inside the transaction are 400 and roll back without inserting', async () => {
  const cases = [
    ['duration not allowed', { ...validBody, endAt: '2026-12-07T07:30:00Z' }, {}],
    ['more than advanceDays ahead', { ...validBody, startAt: '2026-12-09T06:00:00Z', endAt: '2026-12-09T07:00:00Z' }, {}],
    ['shorter policy window', validBody, { POLICY: { rows: [{ ...policy, advanceDays: 3 }] } }],
    ['not on the hourly grid', { ...validBody, startAt: '2026-12-07T06:30:00Z', endAt: '2026-12-07T07:30:00Z' }, {}],
    ['runs past closing time', { ...validBody, startAt: '2026-12-07T09:00:00Z', endAt: '2026-12-07T11:00:00Z' }, {}],
    ['before opening time', { ...validBody, startAt: '2026-12-07T05:00:00Z', endAt: '2026-12-07T06:00:00Z' }, {}],
    ['day without opening hours', { ...validBody, startAt: '2026-12-06T06:00:00Z', endAt: '2026-12-06T07:00:00Z' }, {}]
  ];

  for (const [name, body, replies] of cases) {
    const fake = useFakeDatabase(replies);
    await rejectsWith(create(body), 400, 'INVALID_INPUT', name);
    assert.equal(kinds(fake).includes('INSERT'), false, name);
    assert.equal(kinds(fake).at(-1), 'ROLLBACK', name);
    assert.equal(fake.releaseCount, 1, name);
  }
});

test('on the last allowed day the start must be within advanceDays x 24 hours of now', async (t) => {
  t.mock.method(console, 'log', () => {});
  const shortPolicy = { POLICY: { rows: [{ ...policy, advanceDays: 3 }] } };
  const fridayHours = { HOURS: { rows: [{ dayOfWeek: 5, opensAt: '08:00', closesAt: '12:00' }] } };

  let fake = useFakeDatabase({ ...shortPolicy, ...fridayHours });
  await create({ facilityId, startAt: '2026-12-04T08:00:00Z', endAt: '2026-12-04T09:00:00Z' });
  assert.equal(kinds(fake).includes('INSERT'), true, 'exactly 3 x 24 hours ahead');

  fake = useFakeDatabase({ ...shortPolicy, ...fridayHours });
  await rejectsWith(
    create({ facilityId, startAt: '2026-12-04T09:00:00Z', endAt: '2026-12-04T10:00:00Z' }),
    400,
    'INVALID_INPUT',
    'one hour past 3 x 24 hours'
  );
  assert.equal(kinds(fake).includes('INSERT'), false);
});

test('an unknown or inactive facility is 404, decided under the facility lock', async () => {
  for (const [name, rows] of [['unknown', []], ['inactive', [facilityRow('INACTIVE')]]]) {
    const fake = useFakeDatabase({ FACILITY_LOCK: { rows } });
    await rejectsWith(create(validBody), 404, 'FACILITY_NOT_FOUND', name);
    assert.deepEqual(kinds(fake), ['BEGIN', 'SET_CONFIG', 'UNIT_LOCK', 'FACILITY_LOCK', 'ROLLBACK'], name);
  }
});

test('a unit at its limit gets 409 BOOKING_LIMIT_REACHED; below the limit it may book', async (t) => {
  t.mock.method(console, 'log', () => {});

  let fake = useFakeDatabase({ COUNT: { rows: [{ count: 2 }] } });
  await rejectsWith(create(validBody), 409, 'BOOKING_LIMIT_REACHED', 'two active');
  assert.equal(kinds(fake).includes('INSERT'), false);
  assert.equal(kinds(fake).at(-1), 'ROLLBACK');

  fake = useFakeDatabase({ COUNT: { rows: [{ count: 1 }] } });
  await create(validBody);
  assert.equal(kinds(fake).includes('INSERT'), true);

  fake = useFakeDatabase({ COUNT: { rows: [{ count: 2 }] }, POLICY: { rows: [{ ...policy, maxFutureBookingsPerUnit: 3 }] } });
  await create(validBody);
  assert.equal(kinds(fake).includes('INSERT'), true);
});

test('an overlapping booking is 409 BOOKING_CONFLICT; a touching one is fine', async (t) => {
  t.mock.method(console, 'log', () => {});

  let fake = useFakeDatabase({
    BOOKINGS: { rows: [{ id: 'b1', startAt: new Date('2026-12-07T06:30:00Z'), endAt: new Date('2026-12-07T07:30:00Z') }] }
  });
  await rejectsWith(create(validBody), 409, 'BOOKING_CONFLICT', 'overlap');
  assert.equal(kinds(fake).includes('INSERT'), false);

  fake = useFakeDatabase({
    BOOKINGS: { rows: [{ id: 'b1', startAt: new Date('2026-12-07T07:00:00Z'), endAt: new Date('2026-12-07T08:00:00Z') }] }
  });
  await create(validBody);
  assert.equal(kinds(fake).includes('INSERT'), true);
});

test('an active closure over the slot is 409 FACILITY_CLOSED', async () => {
  const fake = useFakeDatabase({
    CLOSURES: { rows: [{ id: 'c1', startAt: '2026-12-07T00:00:00Z', endAt: '2026-12-08T00:00:00Z' }] }
  });

  await rejectsWith(create(validBody), 409, 'FACILITY_CLOSED', 'closure');
  assert.equal(kinds(fake).includes('INSERT'), false);
  assert.equal(kinds(fake).at(-1), 'ROLLBACK');
});

test('the overlap constraint firing on insert becomes 409 BOOKING_CONFLICT', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const fake = useFakeDatabase({
    INSERT: Object.assign(new Error('conflicting key value violates exclusion constraint "bookings_no_overlap"'), { code: '23P01' })
  });

  await rejectsWith(create(validBody), 409, 'BOOKING_CONFLICT', 'constraint');
  assert.equal(kinds(fake).at(-1), 'ROLLBACK');
  assert.equal(log.mock.calls.length, 0);
});

test('a lock timeout is 503 SERVICE_BUSY and other database errors pass through', async () => {
  let fake = useFakeDatabase({ UNIT_LOCK: Object.assign(new Error('lock timeout'), { code: '55P03' }) });
  await rejectsWith(create(validBody), 503, 'SERVICE_BUSY', 'lock timeout');
  assert.equal(kinds(fake).at(-1), 'ROLLBACK');

  const failure = Object.assign(new Error('insert failed'), { code: '23503' });
  fake = useFakeDatabase({ INSERT: failure });
  await assert.rejects(create(validBody), (error) => error === failure);
  assert.equal(kinds(fake).at(-1), 'ROLLBACK');
});
