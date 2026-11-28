import assert from 'node:assert/strict';
import test from 'node:test';

process.env.DATABASE_URL = 'postgresql://u:p@localhost/db';

const { database } = await import('../src/config/database.js');
const { getFacilityAvailability } = await import('../src/services/availabilityService.js');

const facilityId = '55555555-5555-4555-8555-555555555555';
const adminActor = { id: '11111111-1111-4111-8111-111111111111', role: 'ADMIN' };
const residentActor = { id: '22222222-2222-4222-8222-222222222222', role: 'RESIDENT' };
const NOW = new Date('2026-12-01T08:00:00Z');
const MONDAY = '2026-12-07';
const TUESDAY_NEXT_WEEK = '2026-12-08';
const TODAY = '2026-12-01';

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

const weekHours = [
  { dayOfWeek: 1, opensAt: '08:00', closesAt: '12:00' },
  { dayOfWeek: 2, opensAt: '08:00', closesAt: '12:00' }
];

function kindOf(text) {
  if (text.includes('FROM bookings.booking_policies')) {
    return 'POLICY';
  }
  if (text.includes('FROM bookings.facility_closures')) {
    return 'CLOSURES';
  }
  if (text.includes('FROM bookings.bookings')) {
    return 'BOOKINGS';
  }
  if (text.includes('FROM bookings.opening_hours')) {
    return 'HOURS';
  }
  if (text.includes('FROM bookings.facilities')) {
    return 'FACILITY';
  }
  return 'OTHER';
}

function useFakeDatabase(responses = {}) {
  const fake = { statements: [], connectCount: 0 };
  const defaults = {
    FACILITY: { rows: [facilityRow()] },
    POLICY: { rows: [policy] },
    HOURS: { rows: weekHours },
    BOOKINGS: { rows: [] },
    CLOSURES: { rows: [] },
    ...responses
  };

  database.query = async (text, values) => {
    fake.statements.push({ text, values, kind: kindOf(text) });
    const response = defaults[kindOf(text)];
    if (response instanceof Error) {
      throw response;
    }
    return response ?? { rows: [] };
  };
  database.connect = async () => {
    fake.connectCount += 1;
    throw new Error('availability must not open a transaction');
  };

  return fake;
}

function kinds(fake) {
  return fake.statements.map((statement) => statement.kind);
}

function ask(actor, query, overrides = {}) {
  return getFacilityAvailability(
    actor,
    overrides.facilityId ?? facilityId,
    query,
    overrides.now ?? NOW
  );
}

function slotPairs(result) {
  return result.slots.map((slot) => `${slot.startAt}/${slot.endAt}`);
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

test('a resident gets the free slots of an active facility', async () => {
  const fake = useFakeDatabase({
    BOOKINGS: { rows: [{ id: 'b1', startAt: new Date('2026-12-07T07:00:00Z'), endAt: new Date('2026-12-07T08:00:00Z') }] },
    CLOSURES: { rows: [{ id: 'c1', startAt: new Date('2026-12-07T09:00:00Z'), endAt: new Date('2026-12-07T10:00:00Z') }] }
  });

  const result = await ask(residentActor, { date: MONDAY, durationMinutes: '60' });

  assert.deepEqual(result, {
    facilityId,
    date: MONDAY,
    durationMinutes: 60,
    timeZone: 'Africa/Cairo',
    slots: [
      { startAt: '2026-12-07T06:00:00.000Z', endAt: '2026-12-07T07:00:00.000Z' },
      { startAt: '2026-12-07T08:00:00.000Z', endAt: '2026-12-07T09:00:00.000Z' }
    ]
  });
  assert.deepEqual(kinds(fake), ['FACILITY', 'POLICY', 'HOURS', 'BOOKINGS', 'CLOSURES']);
  assert.equal(fake.connectCount, 0);
});

test('the reads get the facility id and a window around the Cairo day', async () => {
  const fake = useFakeDatabase();

  await ask(residentActor, { date: MONDAY, durationMinutes: '60' });

  const byKind = Object.fromEntries(fake.statements.map((statement) => [statement.kind, statement.values]));
  const window = [facilityId, new Date('2026-12-06T12:00:00Z'), new Date('2026-12-08T12:00:00Z')];
  assert.deepEqual(byKind.FACILITY, [facilityId]);
  assert.deepEqual(byKind.HOURS, [facilityId]);
  assert.deepEqual(byKind.BOOKINGS, window);
  assert.deepEqual(byKind.CLOSURES, window);
  assert.equal(fake.statements.some((statement) => /FOR UPDATE|BEGIN|pg_advisory/i.test(statement.text)), false);
});

test('the facility id is normalised to lower case', async () => {
  const fake = useFakeDatabase();

  const result = await ask(residentActor, { date: MONDAY, durationMinutes: '60' }, { facilityId: facilityId.toUpperCase() });

  assert.equal(result.facilityId, facilityId);
  assert.deepEqual(fake.statements[0].values, [facilityId]);
});

test('today only shows slots that start after now', async () => {
  useFakeDatabase();

  const result = await ask(residentActor, { date: TODAY, durationMinutes: '60' });

  assert.deepEqual(slotPairs(result), ['2026-12-01T09:00:00.000Z/2026-12-01T10:00:00.000Z']);
});

test('the last day only shows slots that start within advanceDays of now', async () => {
  useFakeDatabase();

  const result = await ask(residentActor, { date: TUESDAY_NEXT_WEEK, durationMinutes: '60' });

  assert.deepEqual(slotPairs(result), [
    '2026-12-08T06:00:00.000Z/2026-12-08T07:00:00.000Z',
    '2026-12-08T07:00:00.000Z/2026-12-08T08:00:00.000Z',
    '2026-12-08T08:00:00.000Z/2026-12-08T09:00:00.000Z'
  ]);
});

test('dates outside today..today+advanceDays are refused before the slot reads', async () => {
  const cases = [
    ['yesterday', '2026-11-30', policy],
    ['eight days ahead', '2026-12-09', policy],
    ['beyond a shorter policy window', MONDAY, { ...policy, advanceDays: 3 }]
  ];

  for (const [name, date, currentPolicy] of cases) {
    const fake = useFakeDatabase({ POLICY: { rows: [currentPolicy] } });
    await rejectsWith(ask(residentActor, { date, durationMinutes: '60' }), 400, 'INVALID_INPUT', name);
    assert.deepEqual(kinds(fake), ['FACILITY', 'POLICY'], name);
  }
});

test('today is the Cairo date, not the UTC date', async () => {
  const justAfterCairoMidnight = new Date('2026-11-30T23:00:00Z');

  let fake = useFakeDatabase();
  await rejectsWith(
    ask(residentActor, { date: '2026-11-30', durationMinutes: '60' }, { now: justAfterCairoMidnight }),
    400,
    'INVALID_INPUT',
    'the UTC date is already yesterday in Cairo'
  );
  assert.deepEqual(kinds(fake), ['FACILITY', 'POLICY']);

  fake = useFakeDatabase();
  const result = await ask(residentActor, { date: TODAY, durationMinutes: '60' }, { now: justAfterCairoMidnight });
  assert.equal(result.slots.length, 4);
});

test('a duration outside the policy is refused before the slot reads', async () => {
  const fake = useFakeDatabase();

  await rejectsWith(ask(residentActor, { date: MONDAY, durationMinutes: '90' }), 400, 'INVALID_INPUT', '90');
  assert.deepEqual(kinds(fake), ['FACILITY', 'POLICY']);
});

test('malformed queries are refused with 400 before any database read', async () => {
  const cases = [
    ['missing date', { durationMinutes: '60' }],
    ['bad date', { date: '2026-02-30', durationMinutes: '60' }],
    ['date as array', { date: [MONDAY, MONDAY], durationMinutes: '60' }],
    ['missing duration', { date: MONDAY }],
    ['decimal duration', { date: MONDAY, durationMinutes: '60.5' }],
    ['text duration', { date: MONDAY, durationMinutes: 'abc' }],
    ['negative duration', { date: MONDAY, durationMinutes: '-60' }],
    ['duration as array', { date: MONDAY, durationMinutes: ['60', '120'] }],
    ['unknown field', { date: MONDAY, durationMinutes: '60', userId: 'x' }],
    ['no query at all', undefined]
  ];

  for (const [name, query] of cases) {
    const fake = useFakeDatabase();
    await rejectsWith(ask(residentActor, query), 400, 'INVALID_INPUT', name);
    assert.equal(fake.statements.length, 0, name);
  }

  const fake = useFakeDatabase();
  await rejectsWith(ask(residentActor, { date: MONDAY, durationMinutes: '60' }, { facilityId: 'not-a-uuid' }), 400, 'INVALID_INPUT', 'bad id');
  assert.equal(fake.statements.length, 0);
});

test('a missing actor or unknown role is refused before any database read', async () => {
  for (const [name, actor, status, code] of [
    ['no actor', undefined, 401, 'UNAUTHORIZED'],
    ['unknown role', { id: 'x', role: 'MANAGER' }, 403, 'FORBIDDEN']
  ]) {
    const fake = useFakeDatabase();
    await rejectsWith(ask(actor, { date: MONDAY, durationMinutes: '60' }), status, code, name);
    assert.equal(fake.statements.length, 0, name);
  }
});

test('an unknown facility is 404 for everyone', async () => {
  for (const actor of [residentActor, adminActor]) {
    const fake = useFakeDatabase({ FACILITY: { rows: [] } });
    await rejectsWith(ask(actor, { date: MONDAY, durationMinutes: '60' }), 404, 'FACILITY_NOT_FOUND', actor.role);
    assert.deepEqual(kinds(fake), ['FACILITY']);
  }
});

test('an inactive facility is 404 for residents and has no slots for admins', async () => {
  let fake = useFakeDatabase({ FACILITY: { rows: [facilityRow('INACTIVE')] } });
  await rejectsWith(ask(residentActor, { date: MONDAY, durationMinutes: '60' }), 404, 'FACILITY_NOT_FOUND', 'resident');
  assert.deepEqual(kinds(fake), ['FACILITY']);

  fake = useFakeDatabase({ FACILITY: { rows: [facilityRow('INACTIVE')] } });
  const result = await ask(adminActor, { date: MONDAY, durationMinutes: '60' });
  assert.deepEqual(result.slots, []);
  assert.deepEqual(kinds(fake), ['FACILITY', 'POLICY']);
});

test('slots never reveal who booked', async () => {
  useFakeDatabase();

  const result = await ask(residentActor, { date: MONDAY, durationMinutes: '120' });

  assert.ok(result.slots.length > 0);
  for (const slot of result.slots) {
    assert.deepEqual(Object.keys(slot), ['startAt', 'endAt']);
  }
});

test('a database error propagates unchanged', async () => {
  const failure = new Error('database down');
  useFakeDatabase({ BOOKINGS: failure });

  await assert.rejects(ask(residentActor, { date: MONDAY, durationMinutes: '60' }), (error) => error === failure);
});
