import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import test from 'node:test';

process.env.DATABASE_URL = 'postgresql://u:p@localhost/db';
process.env.SERVICE_NAME = 'bookings';
process.env.AUTH_SERVICE_KEY = 'a'.repeat(64);
process.env.IDENTITY_BASE_URL = 'http://127.0.0.1:9';
process.env.MAINTENANCE_AUTH_KEY = 'b'.repeat(64);

const { database } = await import('../src/config/database.js');
const { requireAuthentication } = await import('../src/middleware/requireAuthentication.js');
const { requireInternalService } = await import('../src/middleware/requireInternalService.js');
const controllers = await import('../src/controllers/closureController.js');
const { default: internalRoutes } = await import('../src/routes/internalClosureRoutes.js');
const { default: adminRoutes } = await import('../src/routes/adminClosureRoutes.js');
const { default: app } = await import('../src/app.js');

const bearer = `Bearer ${'a'.repeat(64)}`;
const serviceHeaders = { 'X-Service-Name': 'maintenance', 'X-Service-Key': 'b'.repeat(64) };
const facilityId = '55555555-5555-4555-8555-555555555555';
const requestRef = '44444444-4444-4444-8444-444444444444';
const previewId = '66666666-6666-4666-8666-666666666666';
const closureId = '77777777-7777-4777-8777-777777777777';
const key = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const START = '2030-01-07T06:00:00.000Z';
const END = '2030-01-07T10:00:00.000Z';

const adminUser = {
  userId: '11111111-1111-4111-8111-111111111111',
  email: 'admin@example.test',
  fullName: 'Admin User',
  role: 'ADMIN',
  status: 'ACTIVE',
  unitId: null,
  buildingId: null
};
const residentUser = {
  ...adminUser,
  userId: '22222222-2222-4222-8222-222222222222',
  role: 'RESIDENT',
  unitId: '33333333-3333-4333-8333-333333333333',
  buildingId: '44444444-4444-4444-8444-444444444444'
};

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

function useFakeDatabase(replies = {}) {
  const fake = { statements: [], connectCount: 0 };
  const defaults = {
    FACILITY_LOCK: { rows: [{ id: facilityId, name: 'Pool', status: 'ACTIVE' }] },
    ACTIVE_CLOSURES: { rows: [] },
    AFFECTED: { rows: [] },
    SELECT_PREVIEW: {
      rows: [{
        id: previewId,
        maintenanceRequestId: requestRef,
        facilityId,
        createdBy: adminUser.userId,
        startAt: new Date(START),
        endAt: new Date(END),
        reason: 'Pump repair',
        affectedBookingIds: [],
        expiresAt: new Date(Date.now() + 5 * 60 * 1000),
        consumedAt: null,
        closureId: null
      }]
    },
    IDEM_SELECT: { rows: [] },
    CONSUME: { rows: [{ id: previewId }] },
    CLOSURE_FACILITY_ID: { rows: [{ facilityId }] },
    CLOSURE_BY_ID: { rows: [{ id: closureId, facilityId, status: 'ACTIVE' }] },
    LIST: { rows: [{ id: closureId, facilityName: 'Pool', status: 'ACTIVE' }] },
    ...replies
  };

  async function run(text, values) {
    const kind = kindOf(text);
    fake.statements.push({ kind, values });
    if (defaults[kind]) return defaults[kind];
    if (kind === 'INSERT_PREVIEW') {
      return { rows: [{ id: previewId, facilityId: values[1], startAt: values[3], endAt: values[4], affectedBookingIds: values[6], expiresAt: values[7] }] };
    }
    if (kind === 'INSERT_CLOSURE') {
      return { rows: [{ id: closureId, facilityId: values[0], maintenanceRequestId: values[1], startAt: values[3], endAt: values[4], status: 'ACTIVE' }] };
    }
    if (kind === 'CLEAR') return { rows: [{ id: values[0], facilityId, status: 'CLEARED' }] };
    return { rows: [] };
  }

  database.query = run;
  database.connect = async () => {
    fake.connectCount += 1;
    return { query: run, release() {} };
  };
  return fake;
}

function useFakeIdentity(t, user) {
  return t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 200, json: async () => ({ data: user }) }));
}

function silenceLogs(t) {
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
}

async function withServer(run) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function send(baseUrl, method, target, { body, headers = {} } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const all = payload === undefined
    ? headers
    : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers };

  return new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}${target}`, { method, headers: all }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        text += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function assertError(response, status, code, label) {
  assert.equal(response.status, status, label);
  assert.equal(response.body.error.code, code, label);
  assert.equal(response.body.requestId, response.headers['x-request-id'], label);
  assert.equal(response.headers['cache-control'], 'no-store', label);
}

const previewBody = { maintenanceRequestId: requestRef, facilityId, startAt: START, endAt: END, reason: 'Pump repair' };

test.after(async () => {
  await database.end();
});

test('internal router: two routes, service check first, then the user session, then ADMIN', () => {
  const routes = internalRoutes.stack.filter((layer) => layer.route).map((layer) => layer.route);
  assert.equal(internalRoutes.stack.length, 2);
  assert.deepEqual(routes.map((route) => [Object.keys(route.methods)[0], route.path]), [
    ['post', '/facility-closures/preview'],
    ['post', '/facility-closures']
  ]);

  for (const [route, controller] of [[routes[0], controllers.previewClosureRecord], [routes[1], controllers.confirmClosureRecord]]) {
    const handlers = route.stack.map((layer) => layer.handle);
    assert.equal(handlers.length, 5, route.path);
    assert.equal(handlers[0].name, 'noStore');
    assert.equal(handlers[1], requireInternalService);
    assert.equal(handlers[2], requireAuthentication);
    assert.equal(handlers[4], controller);
    assert.throws(() => handlers[3]({ auth: { user: { id: 'x', role: 'RESIDENT' } } }, {}, () => {}), (error) => error.status === 403);
  }
});

test('admin router: four ADMIN-only routes', () => {
  const routes = adminRoutes.stack.filter((layer) => layer.route).map((layer) => layer.route);
  assert.equal(adminRoutes.stack.length, 4);
  assert.deepEqual(routes.map((route) => [Object.keys(route.methods)[0], route.path]), [
    ['get', '/admin/facility-closures'],
    ['get', '/admin/facility-closures/impact'],
    ['post', '/admin/facility-closures'],
    ['patch', '/admin/facility-closures/:id/clear']
  ]);

  const expected = [controllers.listClosureRecords, controllers.closureImpactRecord, controllers.createClosureRecord, controllers.clearClosureRecord];
  routes.forEach((route, index) => {
    const handlers = route.stack.map((layer) => layer.handle);
    assert.equal(handlers.length, 4, route.path);
    assert.equal(handlers[1], requireAuthentication, route.path);
    assert.equal(handlers[3], expected[index], route.path);
    assert.throws(() => handlers[2]({ auth: { user: { id: 'x', role: 'RESIDENT' } } }, {}, () => {}), (error) => error.status === 403);
  });
});

test('internal endpoints refuse callers without the maintenance service key, before identity or the database', async (t) => {
  silenceLogs(t);
  const fetchMock = useFakeIdentity(t, adminUser);
  const fake = useFakeDatabase();

  const cases = [
    ['admin session but no service headers', { Authorization: bearer }, 401, 'SERVICE_AUTH_REQUIRED'],
    ['wrong service key', { ...serviceHeaders, 'X-Service-Key': 'c'.repeat(64), Authorization: bearer }, 403, 'SERVICE_FORBIDDEN'],
    ['community as caller', { ...serviceHeaders, 'X-Service-Name': 'community', Authorization: bearer }, 403, 'SERVICE_FORBIDDEN'],
    ['bookings as caller', { ...serviceHeaders, 'X-Service-Name': 'bookings', Authorization: bearer }, 403, 'SERVICE_FORBIDDEN']
  ];

  await withServer(async (baseUrl) => {
    for (const [name, headers, status, code] of cases) {
      for (const target of ['/internal/v1/facility-closures/preview', '/internal/v1/facility-closures']) {
        assertError(await send(baseUrl, 'POST', target, { body: previewBody, headers }), status, code, `${name} ${target}`);
      }
    }
  });

  assert.equal(fetchMock.mock.calls.length, 0);
  assert.equal(fake.statements.length, 0);
});

test('a valid service key alone is not enough: the user session and the ADMIN role are still required', async (t) => {
  silenceLogs(t);
  let fetchMock = useFakeIdentity(t, residentUser);
  const fake = useFakeDatabase();

  await withServer(async (baseUrl) => {
    assertError(await send(baseUrl, 'POST', '/internal/v1/facility-closures/preview', { body: previewBody, headers: serviceHeaders }), 401, 'UNAUTHORIZED', 'no session');
    assert.equal(fetchMock.mock.calls.length, 0);

    assertError(
      await send(baseUrl, 'POST', '/internal/v1/facility-closures/preview', { body: previewBody, headers: { ...serviceHeaders, Authorization: bearer } }),
      403,
      'FORBIDDEN',
      'resident session'
    );
  });

  assert.equal(fake.statements.length, 0);
});

test('maintenance previews for an admin: 200 with the preview', async (t) => {
  silenceLogs(t);
  useFakeIdentity(t, adminUser);
  const fake = useFakeDatabase();

  await withServer(async (baseUrl) => {
    const response = await send(baseUrl, 'POST', '/internal/v1/facility-closures/preview', { body: previewBody, headers: { ...serviceHeaders, Authorization: bearer } });
    assert.equal(response.status, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.body.data.previewId, previewId);
    assert.equal(response.body.data.affectedBookingCount, 0);
    assert.equal(response.body.data.requiresCancellationConfirmation, false);
  });

  assert.ok(fake.statements.some((statement) => statement.kind === 'INSERT_PREVIEW'));
});

test('maintenance confirms with an Idempotency-Key: 201, and an identical retry replays the result', async (t) => {
  silenceLogs(t);
  useFakeIdentity(t, adminUser);
  const headers = { ...serviceHeaders, Authorization: bearer, 'Idempotency-Key': key };
  const body = { previewId, confirmAffectedBookings: true };

  await withServer(async (baseUrl) => {
    let fake = useFakeDatabase();
    const first = await send(baseUrl, 'POST', '/internal/v1/facility-closures', { body, headers });
    assert.equal(first.status, 201);
    assert.equal(first.body.data.closureId, closureId);
    assert.deepEqual(first.body.data.notifications, { state: 'NOT_REQUIRED', pendingCount: 0 });
    const stored = fake.statements.find((statement) => statement.kind === 'IDEM_INSERT');
    assert.equal(stored.values[0], 'maintenance');
    assert.equal(stored.values[3], key);

    const fingerprint = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    fake = useFakeDatabase({
      IDEM_SELECT: { rows: [{ requestFingerprint: fingerprint, responseStatus: 201, responseBody: first.body.data }] }
    });
    const retry = await send(baseUrl, 'POST', '/internal/v1/facility-closures', { body, headers });
    assert.equal(retry.status, 201);
    assert.deepEqual(retry.body.data, first.body.data);
    assert.equal(fake.statements.some((statement) => statement.kind === 'INSERT_CLOSURE'), false);

    fake = useFakeDatabase();
    assertError(
      await send(baseUrl, 'POST', '/internal/v1/facility-closures', { body, headers: { ...serviceHeaders, Authorization: bearer } }),
      400,
      'INVALID_INPUT',
      'missing key'
    );
    assert.equal(fake.connectCount, 0);
  });
});

test('admin closure routes refuse residents and anonymous callers', async (t) => {
  silenceLogs(t);
  const targets = [
    ['GET', '/api/v1/admin/facility-closures'],
    ['GET', `/api/v1/admin/facility-closures/impact?facilityId=${facilityId}&startAt=${START}&endAt=${END}`],
    ['POST', '/api/v1/admin/facility-closures'],
    ['PATCH', `/api/v1/admin/facility-closures/${closureId}/clear`]
  ];

  useFakeIdentity(t, residentUser);
  const fake = useFakeDatabase();

  await withServer(async (baseUrl) => {
    for (const [method, target] of targets) {
      assertError(await send(baseUrl, method, target, { headers: { Authorization: bearer } }), 403, 'FORBIDDEN', `resident ${method} ${target}`);
      assertError(await send(baseUrl, method, target, { headers: serviceHeaders }), 401, 'UNAUTHORIZED', `service key only ${method} ${target}`);
    }
  });

  assert.equal(fake.statements.length, 0);
});

test('an admin lists, checks impact, creates and clears closures', async (t) => {
  silenceLogs(t);
  useFakeIdentity(t, adminUser);
  const headers = { Authorization: bearer };

  await withServer(async (baseUrl) => {
    useFakeDatabase();
    const list = await send(baseUrl, 'GET', '/api/v1/admin/facility-closures?status=ACTIVE', { headers });
    assert.equal(list.status, 200);
    assert.equal(list.body.data.closures.length, 1);

    useFakeDatabase();
    const impact = await send(baseUrl, 'GET', `/api/v1/admin/facility-closures/impact?facilityId=${facilityId}&startAt=${START}&endAt=${END}`, { headers });
    assert.equal(impact.status, 200);
    assert.equal(impact.body.data.affectedBookingCount, 0);

    useFakeDatabase();
    const created = await send(baseUrl, 'POST', '/api/v1/admin/facility-closures', {
      body: { facilityId, startAt: START, endAt: END, reason: 'Deep cleaning' },
      headers
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.data.id, closureId);

    useFakeDatabase();
    const cleared = await send(baseUrl, 'PATCH', `/api/v1/admin/facility-closures/${closureId}/clear`, {
      body: { reason: 'Cleaning finished early' },
      headers
    });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.data.status, 'CLEARED');
  });
});

test('unknown internal paths are 404 without any check', async (t) => {
  silenceLogs(t);
  const fetchMock = useFakeIdentity(t, adminUser);

  await withServer(async (baseUrl) => {
    const response = await send(baseUrl, 'GET', '/internal/v1/facility-closures');
    assert.equal(response.status, 404);
    assert.equal(response.body.error.code, 'NOT_FOUND');
  });

  assert.equal(fetchMock.mock.calls.length, 0);
});
