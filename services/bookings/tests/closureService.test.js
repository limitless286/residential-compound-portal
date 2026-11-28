import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

process.env.DATABASE_URL = 'postgresql://u:p@localhost/db';

const { database } = await import('../src/config/database.js');
const {
  clearAdminClosure,
  confirmClosure,
  createAdminClosure,
  getClosureImpact,
  listClosures,
  previewClosure
} = await import('../src/services/closureService.js');

const admin = { id: '11111111-1111-4111-8111-111111111111', role: 'ADMIN', unitId: null };
const otherAdmin = { id: '99999999-9999-4999-8999-999999999999', role: 'ADMIN', unitId: null };
const resident = { id: '22222222-2222-4222-8222-222222222222', role: 'RESIDENT', unitId: '33333333-3333-4333-8333-333333333333' };
const facilityId = '55555555-5555-4555-8555-555555555555';
const requestRef = '44444444-4444-4444-8444-444444444444';
const previewId = '66666666-6666-4666-8666-666666666666';
const closureId = '77777777-7777-4777-8777-777777777777';
const key = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const b1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const b2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const NOW = new Date('2026-12-01T08:00:00Z');
const START = '2026-12-07T06:00:00.000Z';
const END = '2026-12-07T10:00:00.000Z';
const ENDPOINT = 'POST /internal/v1/facility-closures';

function facilityRow(status = 'ACTIVE') {
  return { id: facilityId, name: 'Pool', description: '', locationDescription: 'Block A', status };
}

function previewRow(overrides = {}) {
  return {
    id: previewId,
    maintenanceRequestId: requestRef,
    facilityId,
    createdBy: admin.id,
    startAt: new Date(START),
    endAt: new Date(END),
    reason: 'Pump repair',
    affectedBookingIds: [b1, b2],
    expiresAt: new Date(NOW.getTime() + 5 * 60 * 1000),
    consumedAt: null,
    closureId: null,
    createdAt: NOW,
    ...overrides
  };
}

function affectedRows(ids = [b1, b2]) {
  return ids.map((id, index) => ({
    id,
    userId: index === 0 ? resident.id : '88888888-8888-4888-8888-888888888888',
    unitId: resident.unitId,
    startAt: new Date('2026-12-07T07:00:00Z'),
    endAt: new Date('2026-12-07T08:00:00Z')
  }));
}

function kindOf(text) {
  const t = text.trim();
  if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(t)) return t;
  if (t.startsWith('SELECT set_config')) return 'SET_CONFIG';
  if (text.includes('INSERT INTO bookings.closure_previews')) return 'INSERT_PREVIEW';
  if (text.includes('UPDATE bookings.closure_previews')) return 'CONSUME';
  if (text.includes('FROM bookings.closure_previews')) return 'SELECT_PREVIEW';
  if (text.includes('INSERT INTO bookings.idempotency_records')) return 'IDEM_INSERT';
  if (text.includes('FROM bookings.idempotency_records')) return 'IDEM_SELECT';
  if (text.includes('INSERT INTO bookings.facility_closures')) return 'INSERT_CLOSURE';
  if (text.includes('UPDATE bookings.facility_closures')) return 'CLEAR';
  if (text.includes('INSERT INTO bookings.notification_jobs')) return 'NOTIFY';
  if (text.includes('UPDATE bookings.bookings')) return 'CANCEL_FOR_CLOSURE';
  if (text.includes('JOIN bookings.facilities f ON f.id = c.facility_id')) return 'LIST';
  if (text.includes('FOR UPDATE') && text.includes('FROM bookings.facilities')) return 'FACILITY_LOCK';
  if (text.includes('FOR UPDATE') && text.includes('FROM bookings.bookings')) return 'AFFECTED';
  if (text.includes('FROM bookings.facility_closures') && text.includes('AND start_at <')) return 'ACTIVE_CLOSURES';
  if (text.includes('SELECT facility_id AS "facilityId"') && text.includes('FROM bookings.facility_closures')) return 'CLOSURE_FACILITY_ID';
  if (text.includes('FROM bookings.facility_closures')) return 'CLOSURE_BY_ID';
  return 'OTHER';
}

function closureRow(values) {
  return {
    id: closureId,
    facilityId: values[0],
    maintenanceRequestId: values[1],
    createdBy: values[2],
    startAt: values[3],
    endAt: values[4],
    reason: values[5],
    status: 'ACTIVE'
  };
}

function useFakeDatabase(replies = {}) {
  const fake = { statements: [], connectCount: 0, releaseCount: 0 };
  const defaults = {
    FACILITY_LOCK: { rows: [facilityRow()] },
    ACTIVE_CLOSURES: { rows: [] },
    AFFECTED: { rows: affectedRows() },
    SELECT_PREVIEW: { rows: [previewRow()] },
    IDEM_SELECT: { rows: [] },
    CONSUME: { rows: [{ id: previewId }] },
    CLOSURE_FACILITY_ID: { rows: [{ facilityId }] },
    CLOSURE_BY_ID: { rows: [{ id: closureId, facilityId, status: 'ACTIVE' }] },
    LIST: { rows: [] },
    ...replies
  };

  async function run(text, values) {
    const kind = kindOf(text);
    fake.statements.push({ kind, values });
    const reply = defaults[kind];
    if (reply instanceof Error) throw reply;
    if (reply) return reply;
    if (kind === 'INSERT_PREVIEW') {
      return { rows: [{ id: previewId, facilityId: values[1], startAt: values[3], endAt: values[4], affectedBookingIds: values[6], expiresAt: values[7] }] };
    }
    if (kind === 'INSERT_CLOSURE') return { rows: [closureRow(values)] };
    if (kind === 'CANCEL_FOR_CLOSURE') {
      return { rows: affectedRows().filter((row) => values[0].includes(row.id)) };
    }
    if (kind === 'NOTIFY') return { rows: [{ id: `job-${values[0]}` }] };
    if (kind === 'CLEAR') return { rows: [{ id: values[0], facilityId, status: 'CLEARED', clearReason: values[2] }] };
    return { rows: [] };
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
  return fake.statements.filter((statement) => statement.kind === kind).map((statement) => statement.values);
}

async function rejectsWith(promise, status, code, name) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.status, status, `${name}: ${error.message}`);
    assert.equal(error.code, code, name);
    return true;
  });
}

const previewBody = { maintenanceRequestId: requestRef, facilityId, startAt: START, endAt: END, reason: 'Pump repair' };
const confirmContext = { callingService: 'maintenance', idempotencyKey: key, requestId: 'request-confirm' };

function confirm(body = { previewId, confirmAffectedBookings: true }, context = confirmContext, actor = admin) {
  return confirmClosure(actor, body, context, NOW);
}

test.after(async () => {
  await database.end();
});

test('preview: counts the affected bookings under the locks and stores the preview for 10 minutes', async () => {
  const fake = useFakeDatabase();

  const result = await previewClosure(admin, previewBody, NOW);

  assert.deepEqual(result, {
    previewId,
    expiresAt: '2026-12-01T08:10:00.000Z',
    facilityId,
    startAt: START,
    endAt: END,
    affectedBookingCount: 2,
    requiresCancellationConfirmation: true
  });
  assert.deepEqual(kinds(fake), ['BEGIN', 'SET_CONFIG', 'FACILITY_LOCK', 'ACTIVE_CLOSURES', 'AFFECTED', 'INSERT_PREVIEW', 'COMMIT']);
  assert.deepEqual(valuesOf(fake, 'INSERT_PREVIEW')[0], [
    requestRef, facilityId, admin.id, START, END, 'Pump repair', [b1, b2], '2026-12-01T08:10:00.000Z'
  ]);
  assert.equal(kinds(fake).some((kind) => ['INSERT_CLOSURE', 'CANCEL_FOR_CLOSURE', 'NOTIFY'].includes(kind)), false);
});

test('preview: no affected bookings means no confirmation is needed', async () => {
  useFakeDatabase({ AFFECTED: { rows: [] } });
  const result = await previewClosure(admin, previewBody, NOW);
  assert.equal(result.affectedBookingCount, 0);
  assert.equal(result.requiresCancellationConfirmation, false);
});

test('preview: only admins, and bad input is 400 before the database', async () => {
  for (const [name, actor, status, code] of [['no actor', undefined, 401, 'UNAUTHORIZED'], ['resident', resident, 403, 'FORBIDDEN']]) {
    const fake = useFakeDatabase();
    await rejectsWith(previewClosure(actor, previewBody, NOW), status, code, name);
    assert.equal(fake.connectCount, 0, name);
  }

  const cases = [
    ['unknown field', { ...previewBody, cancelBookings: true }],
    ['missing maintenance request', { ...previewBody, maintenanceRequestId: undefined }],
    ['bad facility id', { ...previewBody, facilityId: 'pool' }],
    ['start without timezone', { ...previewBody, startAt: '2026-12-07T06:00:00' }],
    ['start in the past', { ...previewBody, startAt: '2026-11-30T06:00:00Z' }],
    ['end before start', { ...previewBody, endAt: '2026-12-07T05:00:00Z' }],
    ['reason too short', { ...previewBody, reason: 'ab' }],
    ['reason only spaces', { ...previewBody, reason: '     ' }],
    ['reason too long', { ...previewBody, reason: 'x'.repeat(1001) }],
    ['not an object', null]
  ];

  for (const [name, body] of cases) {
    const fake = useFakeDatabase();
    await rejectsWith(previewClosure(admin, body, NOW), 400, 'INVALID_INPUT', name);
    assert.equal(fake.connectCount, 0, name);
  }
});

test('preview: an unknown or inactive facility is 404 and an overlapping closure is 409', async () => {
  for (const [name, rows] of [['unknown', []], ['inactive', [facilityRow('INACTIVE')]]]) {
    const fake = useFakeDatabase({ FACILITY_LOCK: { rows } });
    await rejectsWith(previewClosure(admin, previewBody, NOW), 404, 'FACILITY_NOT_FOUND', name);
    assert.equal(kinds(fake).at(-1), 'ROLLBACK', name);
  }

  const fake = useFakeDatabase({ ACTIVE_CLOSURES: { rows: [{ id: 'c1', startAt: START, endAt: END }] } });
  await rejectsWith(previewClosure(admin, previewBody, NOW), 409, 'CLOSURE_CONFLICT', 'conflict');
  assert.equal(kinds(fake).includes('INSERT_PREVIEW'), false);
});

test('confirm: closes, cancels, queues emails, consumes the preview and stores the result in one transaction', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const fake = useFakeDatabase();

  const outcome = await confirm();

  assert.equal(outcome.status, 201);
  assert.equal(outcome.replayed, false);
  assert.deepEqual(outcome.data, {
    closureId,
    maintenanceRequestId: requestRef,
    facilityId,
    status: 'ACTIVE',
    cancelledBookingCount: 2,
    notifications: { state: 'PENDING', pendingCount: 2 }
  });
  assert.deepEqual(kinds(fake), [
    'BEGIN', 'SET_CONFIG', 'SELECT_PREVIEW', 'FACILITY_LOCK', 'IDEM_SELECT', 'ACTIVE_CLOSURES', 'AFFECTED',
    'INSERT_CLOSURE', 'CANCEL_FOR_CLOSURE', 'NOTIFY', 'NOTIFY', 'CONSUME', 'IDEM_INSERT', 'COMMIT'
  ]);
  assert.equal(fake.connectCount, 1);

  assert.deepEqual(valuesOf(fake, 'IDEM_SELECT')[0], ['maintenance', admin.id, ENDPOINT, key]);
  assert.deepEqual(valuesOf(fake, 'INSERT_CLOSURE')[0].slice(0, 3), [facilityId, requestRef, admin.id]);
  assert.deepEqual(valuesOf(fake, 'CANCEL_FOR_CLOSURE')[0], [[b1, b2], closureId, admin.id, 'Pump repair']);

  const notify = valuesOf(fake, 'NOTIFY');
  assert.deepEqual(notify.map((values) => values[3]), ['BOOKING_CANCELLED_BY_CLOSURE', 'BOOKING_CANCELLED_BY_CLOSURE']);
  assert.deepEqual(notify.map((values) => values[1]), [closureId, closureId]);
  assert.equal(JSON.parse(notify[0][4]).facilityName, 'Pool');

  const idem = valuesOf(fake, 'IDEM_INSERT')[0];
  assert.deepEqual(idem.slice(0, 4), ['maintenance', admin.id, ENDPOINT, key]);
  assert.match(idem[4], /^[0-9a-f]{64}$/);
  assert.equal(idem[5], 201);
  assert.deepEqual(JSON.parse(idem[6]), outcome.data);

  const entry = JSON.parse(log.mock.calls.at(-1).arguments[0]);
  assert.equal(entry.action, 'CLOSURE_CONFIRM');
  assert.equal(entry.outcome, 'SUCCESS');
  assert.equal(entry.callingService, 'maintenance');
  assert.equal(JSON.stringify(entry).includes('Pump repair'), false);
});

test('confirm: with no affected bookings nothing is cancelled and no confirmation is needed', async (t) => {
  t.mock.method(console, 'log', () => {});
  const fake = useFakeDatabase({ SELECT_PREVIEW: { rows: [previewRow({ affectedBookingIds: [] })] }, AFFECTED: { rows: [] } });

  const outcome = await confirm({ previewId });

  assert.deepEqual(outcome.data.notifications, { state: 'NOT_REQUIRED', pendingCount: 0 });
  assert.equal(outcome.data.cancelledBookingCount, 0);
  assert.equal(kinds(fake).includes('CANCEL_FOR_CLOSURE'), false);
  assert.equal(kinds(fake).includes('NOTIFY'), false);
});

test('confirm: the fingerprint is stable for the same request and differs when the request differs', async (t) => {
  t.mock.method(console, 'log', () => {});
  let fake = useFakeDatabase();
  await confirm();
  const first = valuesOf(fake, 'IDEM_INSERT')[0][4];

  fake = useFakeDatabase();
  await confirm();
  assert.equal(valuesOf(fake, 'IDEM_INSERT')[0][4], first);

  const expected = createHash('sha256').update(JSON.stringify({ previewId, confirmAffectedBookings: true })).digest('hex');
  assert.equal(first, expected);
  const other = createHash('sha256').update(JSON.stringify({ previewId, confirmAffectedBookings: false })).digest('hex');
  assert.notEqual(first, other);
});

test('confirm: an identical retry replays the stored result, even after the preview was used', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const fingerprint = createHash('sha256').update(JSON.stringify({ previewId, confirmAffectedBookings: true })).digest('hex');
  const stored = { closureId, cancelledBookingCount: 2, notifications: { state: 'PENDING', pendingCount: 2 } };
  const fake = useFakeDatabase({
    SELECT_PREVIEW: { rows: [previewRow({ consumedAt: NOW, closureId })] },
    IDEM_SELECT: { rows: [{ requestFingerprint: fingerprint, responseStatus: 201, responseBody: stored }] }
  });

  const outcome = await confirm();

  assert.deepEqual(outcome, { status: 201, data: stored, replayed: true });
  assert.deepEqual(kinds(fake), ['BEGIN', 'SET_CONFIG', 'SELECT_PREVIEW', 'FACILITY_LOCK', 'IDEM_SELECT', 'COMMIT']);
  assert.equal(JSON.parse(log.mock.calls.at(-1).arguments[0]).outcome, 'REPLAYED');
});

test('confirm: the same key with a different request is 409 IDEMPOTENCY_CONFLICT', async () => {
  const fake = useFakeDatabase({ IDEM_SELECT: { rows: [{ requestFingerprint: 'f'.repeat(64), responseStatus: 201, responseBody: {} }] } });

  await rejectsWith(confirm(), 409, 'IDEMPOTENCY_CONFLICT', 'conflict');
  assert.equal(kinds(fake).includes('INSERT_CLOSURE'), false);
  assert.equal(kinds(fake).at(-1), 'ROLLBACK');
});

test("confirm: an unknown preview or another admin's preview is 404", async () => {
  let fake = useFakeDatabase({ SELECT_PREVIEW: { rows: [] } });
  await rejectsWith(confirm(), 404, 'PREVIEW_NOT_FOUND', 'unknown');
  assert.deepEqual(kinds(fake), ['BEGIN', 'SET_CONFIG', 'SELECT_PREVIEW', 'ROLLBACK']);

  fake = useFakeDatabase();
  await rejectsWith(confirm(undefined, confirmContext, otherAdmin), 404, 'PREVIEW_NOT_FOUND', 'other admin');
  assert.equal(kinds(fake).includes('FACILITY_LOCK'), false);
});

test('confirm: an expired or used preview is 409 PREVIEW_UNAVAILABLE', async () => {
  for (const [name, row] of [
    ['used', previewRow({ consumedAt: NOW, closureId })],
    ['expired', previewRow({ expiresAt: new Date(NOW.getTime() - 1000) })],
    ['expires exactly now', previewRow({ expiresAt: NOW })]
  ]) {
    const fake = useFakeDatabase({ SELECT_PREVIEW: { rows: [row] } });
    await rejectsWith(confirm(), 409, 'PREVIEW_UNAVAILABLE', name);
    assert.equal(kinds(fake).includes('INSERT_CLOSURE'), false, name);
  }
});

test('confirm: cancelling bookings needs explicit confirmation', async () => {
  for (const [name, body] of [['missing', { previewId }], ['false', { previewId, confirmAffectedBookings: false }]]) {
    const fake = useFakeDatabase();
    await rejectsWith(confirm(body), 409, 'CANCELLATION_CONFIRMATION_REQUIRED', name);
    assert.equal(kinds(fake).includes('INSERT_CLOSURE'), false, name);
  }
});

test('confirm: a changed facility, time or set of bookings is 409 PREVIEW_OUTDATED', async () => {
  const cases = [
    ['an extra booking', { AFFECTED: { rows: affectedRows([b1, b2, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd']) } }],
    ['a booking was cancelled meanwhile', { AFFECTED: { rows: affectedRows([b1]) } }],
    ['a different booking', { AFFECTED: { rows: affectedRows([b1, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd']) } }],
    ['facility deactivated', { FACILITY_LOCK: { rows: [facilityRow('INACTIVE')] } }],
    ['facility gone', { FACILITY_LOCK: { rows: [] } }],
    ['window started', { SELECT_PREVIEW: { rows: [previewRow({ startAt: new Date(NOW.getTime() - 60000) })] } }]
  ];

  for (const [name, replies] of cases) {
    const fake = useFakeDatabase(replies);
    await rejectsWith(confirm(), 409, 'PREVIEW_OUTDATED', name);
    assert.equal(kinds(fake).includes('INSERT_CLOSURE'), false, name);
    assert.equal(kinds(fake).at(-1), 'ROLLBACK', name);
  }
});

test('confirm: the same bookings in a different order are not a change', async (t) => {
  t.mock.method(console, 'log', () => {});
  useFakeDatabase({ AFFECTED: { rows: affectedRows([b2, b1]) } });
  assert.equal((await confirm()).status, 201);
});

test('confirm: a closure created meanwhile is 409 CLOSURE_CONFLICT', async () => {
  const fake = useFakeDatabase({ ACTIVE_CLOSURES: { rows: [{ id: 'c1', startAt: START, endAt: END }] } });
  await rejectsWith(confirm(), 409, 'CLOSURE_CONFLICT', 'conflict');
  assert.equal(kinds(fake).includes('INSERT_CLOSURE'), false);
});

test('confirm: any failure after the first write rolls everything back', async () => {
  const cases = [
    ['preview consumed by a parallel request', { CONSUME: { rows: [] } }, 409, 'PREVIEW_UNAVAILABLE'],
    ['unknown maintenance request', { INSERT_CLOSURE: Object.assign(new Error('fk'), { code: '23503' }) }, 400, 'INVALID_INPUT'],
    ['email job fails', { NOTIFY: Object.assign(new Error('check'), { code: '23514' }) }, undefined, undefined],
    ['storing the result fails', { IDEM_INSERT: Object.assign(new Error('dup'), { code: '23505' }) }, undefined, undefined]
  ];

  for (const [name, replies, status, code] of cases) {
    const fake = useFakeDatabase(replies);
    if (status) {
      await rejectsWith(confirm(), status, code, name);
    } else {
      await assert.rejects(confirm(), name);
    }
    assert.equal(kinds(fake).at(-1), 'ROLLBACK', name);
    assert.equal(kinds(fake).includes('COMMIT'), false, name);
  }
});

test('confirm: bad requests are refused before the database', async () => {
  const cases = [
    ['no actor', undefined, { previewId, confirmAffectedBookings: true }, confirmContext, 401, 'UNAUTHORIZED'],
    ['resident', resident, { previewId, confirmAffectedBookings: true }, confirmContext, 403, 'FORBIDDEN'],
    ['missing key', admin, { previewId, confirmAffectedBookings: true }, { ...confirmContext, idempotencyKey: undefined }, 400, 'INVALID_INPUT'],
    ['key not a UUID', admin, { previewId, confirmAffectedBookings: true }, { ...confirmContext, idempotencyKey: 'retry-1' }, 400, 'INVALID_INPUT'],
    ['unknown field', admin, { previewId, confirmAffectedBookings: true, force: true }, confirmContext, 400, 'INVALID_INPUT'],
    ['confirm as text', admin, { previewId, confirmAffectedBookings: 'true' }, confirmContext, 400, 'INVALID_INPUT'],
    ['bad preview id', admin, { previewId: 'p1', confirmAffectedBookings: true }, confirmContext, 400, 'INVALID_INPUT']
  ];

  for (const [name, actor, body, context, status, code] of cases) {
    const fake = useFakeDatabase();
    await rejectsWith(confirmClosure(actor, body, context, NOW), status, code, name);
    assert.equal(fake.connectCount, 0, name);
  }
});

test('confirm: a lock timeout is 503 SERVICE_BUSY', async () => {
  useFakeDatabase({ FACILITY_LOCK: Object.assign(new Error('lock timeout'), { code: '55P03' }) });
  await rejectsWith(confirm(), 503, 'SERVICE_BUSY', 'busy');
});

const adminBody = { facilityId, startAt: START, endAt: END, reason: 'Deep cleaning' };

test('admin closure: confirms the exact number of bookings it cancels', async (t) => {
  const log = t.mock.method(console, 'log', () => {});

  let fake = useFakeDatabase();
  await rejectsWith(createAdminClosure(admin, adminBody, 'r1', NOW), 409, 'CANCELLATION_CONFIRMATION_REQUIRED', 'no count');
  assert.equal(kinds(fake).includes('INSERT_CLOSURE'), false);

  fake = useFakeDatabase();
  await assert.rejects(createAdminClosure(admin, { ...adminBody, confirmAffectedBookingCount: 1 }, 'r1', NOW), (error) => {
    assert.equal(error.code, 'CANCELLATION_CONFIRMATION_REQUIRED');
    assert.match(error.message, /would cancel 2 bookings/);
    return true;
  });

  fake = useFakeDatabase();
  const result = await createAdminClosure(admin, { ...adminBody, confirmAffectedBookingCount: 2 }, 'r1', NOW);
  assert.equal(result.cancelledBookingCount, 2);
  assert.deepEqual(result.notifications, { state: 'PENDING', pendingCount: 2 });
  assert.deepEqual(kinds(fake), [
    'BEGIN', 'SET_CONFIG', 'FACILITY_LOCK', 'ACTIVE_CLOSURES', 'AFFECTED',
    'INSERT_CLOSURE', 'CANCEL_FOR_CLOSURE', 'NOTIFY', 'NOTIFY', 'COMMIT'
  ]);
  assert.equal(valuesOf(fake, 'INSERT_CLOSURE')[0][1], null);
  assert.deepEqual(valuesOf(fake, 'CANCEL_FOR_CLOSURE')[0], [[b1, b2], closureId, admin.id, 'Deep cleaning']);
  assert.equal(JSON.parse(log.mock.calls.at(-1).arguments[0]).action, 'CLOSURE_CREATE');
});

test('admin closure: without affected bookings no confirmation is needed', async (t) => {
  t.mock.method(console, 'log', () => {});
  const fake = useFakeDatabase({ AFFECTED: { rows: [] } });
  const result = await createAdminClosure(admin, adminBody, 'r1', NOW);
  assert.equal(result.cancelledBookingCount, 0);
  assert.equal(kinds(fake).includes('CANCEL_FOR_CLOSURE'), false);
});

test('admin closure: residents, bad counts, inactive facilities and overlaps are refused', async () => {
  let fake = useFakeDatabase();
  await rejectsWith(createAdminClosure(resident, adminBody, 'r1', NOW), 403, 'FORBIDDEN', 'resident');
  assert.equal(fake.connectCount, 0);

  for (const count of [-1, 1.5, '2']) {
    fake = useFakeDatabase();
    await rejectsWith(createAdminClosure(admin, { ...adminBody, confirmAffectedBookingCount: count }, 'r1', NOW), 400, 'INVALID_INPUT', String(count));
    assert.equal(fake.connectCount, 0);
  }

  useFakeDatabase({ FACILITY_LOCK: { rows: [facilityRow('INACTIVE')] } });
  await rejectsWith(createAdminClosure(admin, adminBody, 'r1', NOW), 404, 'FACILITY_NOT_FOUND', 'inactive');

  useFakeDatabase({ ACTIVE_CLOSURES: { rows: [{ id: 'c1' }] } });
  await rejectsWith(createAdminClosure(admin, adminBody, 'r1', NOW), 409, 'CLOSURE_CONFLICT', 'overlap');
});

test('impact: reports the count and any conflict without writing', async () => {
  const fake = useFakeDatabase({ ACTIVE_CLOSURES: { rows: [{ id: 'c1' }] } });
  const result = await getClosureImpact(admin, { facilityId, startAt: START, endAt: END }, NOW);

  assert.deepEqual(result, { facilityId, startAt: START, endAt: END, affectedBookingCount: 2, conflictsWithActiveClosure: true });
  assert.equal(kinds(fake).some((kind) => kind.startsWith('INSERT') || kind.startsWith('CANCEL') || kind === 'CLEAR'), false);

  await rejectsWith(getClosureImpact(resident, { facilityId, startAt: START, endAt: END }, NOW), 403, 'FORBIDDEN', 'resident');
  useFakeDatabase({ FACILITY_LOCK: { rows: [] } });
  await rejectsWith(getClosureImpact(admin, { facilityId, startAt: START, endAt: END }, NOW), 404, 'FACILITY_NOT_FOUND', 'unknown');
});

test('clear: locks the facility first, then clears an active closure once', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  let fake = useFakeDatabase();

  const cleared = await clearAdminClosure(admin, closureId, { reason: 'Pump fixed early' }, 'r1');

  assert.equal(cleared.status, 'CLEARED');
  assert.deepEqual(kinds(fake), ['BEGIN', 'SET_CONFIG', 'CLOSURE_FACILITY_ID', 'FACILITY_LOCK', 'CLOSURE_BY_ID', 'CLEAR', 'COMMIT']);
  assert.deepEqual(valuesOf(fake, 'CLEAR')[0], [closureId, admin.id, 'Pump fixed early']);
  assert.equal(JSON.parse(log.mock.calls.at(-1).arguments[0]).action, 'CLOSURE_CLEAR');

  fake = useFakeDatabase({ CLOSURE_FACILITY_ID: { rows: [] } });
  await rejectsWith(clearAdminClosure(admin, closureId, { reason: 'abc' }, 'r1'), 404, 'CLOSURE_NOT_FOUND', 'unknown');

  fake = useFakeDatabase({ CLOSURE_BY_ID: { rows: [{ id: closureId, facilityId, status: 'CLEARED' }] } });
  await rejectsWith(clearAdminClosure(admin, closureId, { reason: 'abc' }, 'r1'), 409, 'CLOSURE_NOT_ACTIVE', 'already cleared');
  assert.equal(kinds(fake).includes('CLEAR'), false);

  fake = useFakeDatabase({ CLEAR: { rows: [] } });
  await rejectsWith(clearAdminClosure(admin, closureId, { reason: 'abc' }, 'r1'), 409, 'CLOSURE_NOT_ACTIVE', 'cleared meanwhile');

  for (const [name, actor, body, id, status, code] of [
    ['resident', resident, { reason: 'abc' }, closureId, 403, 'FORBIDDEN'],
    ['no reason', admin, {}, closureId, 400, 'INVALID_INPUT'],
    ['short reason', admin, { reason: 'ok' }, closureId, 400, 'INVALID_INPUT'],
    ['bad id', admin, { reason: 'abc' }, 'c-1', 400, 'INVALID_INPUT']
  ]) {
    fake = useFakeDatabase();
    await rejectsWith(clearAdminClosure(actor, id, body, 'r1'), status, code, name);
    assert.equal(fake.connectCount, 0, name);
  }
});

test('list: admins only, filters validated, one page at a time', async () => {
  const rows = [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }];
  let fake = useFakeDatabase({ LIST: { rows } });

  const result = await listClosures(admin, { status: 'ACTIVE', facilityId, limit: '2' });

  assert.deepEqual(result.closures.map((row) => row.id), ['c1', 'c2']);
  assert.deepEqual(result.pagination, { limit: 2, offset: 0, hasMore: true });
  assert.deepEqual(valuesOf(fake, 'LIST')[0], [facilityId, 'ACTIVE', 3, 0]);

  await rejectsWith(listClosures(resident, {}), 403, 'FORBIDDEN', 'resident');
  for (const query of [{ status: 'OPEN' }, { limit: '0' }, { facilityId: 'x' }, { userId: admin.id }]) {
    fake = useFakeDatabase();
    await rejectsWith(listClosures(admin, query), 400, 'INVALID_INPUT', JSON.stringify(query));
    assert.equal(fake.statements.length, 0);
  }
});
