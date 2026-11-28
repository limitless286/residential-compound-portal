import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

process.env.DATABASE_URL = 'postgresql://u:p@localhost/db';
process.env.SERVICE_NAME = 'bookings';
process.env.AUTH_SERVICE_KEY = 'a'.repeat(64);
process.env.MAINTENANCE_AUTH_KEY = 'b'.repeat(64);
process.env.IDENTITY_BASE_URL = 'http://127.0.0.1:9';

const { database } = await import('../src/config/database.js');
const { requireAuthentication } = await import('../src/middleware/requireAuthentication.js');
const { cancelBookingRecord, createBookingRecord, listBookingRecords } = await import('../src/controllers/bookingController.js');
const { default: bookingRoutes } = await import('../src/routes/bookingRoutes.js');
const { default: app } = await import('../src/app.js');
const { addDaysToDate, localDateTimeToUtc, utcToLocalDate } = await import('../src/utils/localTime.js');

const bearer = `Bearer ${'a'.repeat(64)}`;
const facilityId = '55555555-5555-4555-8555-555555555555';
const unitId = '33333333-3333-4333-8333-333333333333';
const tomorrow = addDaysToDate(utcToLocalDate(new Date()), 1);
const startAt = localDateTimeToUtc(tomorrow, '10:00').toISOString();
const endAt = localDateTimeToUtc(tomorrow, '11:00').toISOString();
const validBody = { facilityId, startAt, endAt };

const residentUser = {
  userId: '22222222-2222-4222-8222-222222222222',
  email: 'resident@example.test',
  fullName: 'Resident User',
  role: 'RESIDENT',
  status: 'ACTIVE',
  unitId,
  buildingId: '44444444-4444-4444-8444-444444444444'
};

const adminUser = {
  userId: '11111111-1111-4111-8111-111111111111',
  email: 'admin@example.test',
  fullName: 'Admin User',
  role: 'ADMIN',
  status: 'ACTIVE',
  unitId: null,
  buildingId: null
};

const policy = {
  maxFutureBookingsPerUnit: 2,
  advanceDays: 7,
  cancellationCutoffMinutes: 120,
  allowedDurationMinutes: [60, 120]
};

const everyDay = [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({ dayOfWeek, opensAt: '08:00', closesAt: '12:00' }));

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

function kindOf(text) {
  const start = text.trim();
  if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(start)) {
    return start;
  }
  if (start.startsWith('SELECT set_config')) {
    return 'SET_CONFIG';
  }
  if (text.includes('pg_advisory_xact_lock')) {
    return 'UNIT_LOCK';
  }
  if (text.includes('FOR UPDATE') && text.includes('FROM bookings.facilities')) {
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
  if (text.includes('UPDATE bookings.bookings')) {
    return 'CANCEL';
  }
  if (text.includes('JOIN bookings.facilities')) {
    return 'LIST';
  }
  if (text.includes('FOR UPDATE') && text.includes('FROM bookings.bookings')) {
    return 'BOOKING_LOCK';
  }
  if (text.includes('SELECT facility_id AS "facilityId"')) {
    return 'FACILITY_ID';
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

function useFakeDatabase(replies = {}) {
  const fake = { statements: [], connectCount: 0, releaseCount: 0 };
  const defaults = {
    FACILITY_LOCK: { rows: [facilityRow()] },
    POLICY: { rows: [policy] },
    COUNT: { rows: [{ count: 0 }] },
    HOURS: { rows: everyDay },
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
      return {
        rows: [{
          id: values[0],
          facilityId,
          userId: residentUser.userId,
          unitId,
          status: 'CANCELLED',
          cancelledBy: values[1],
          cancellationReason: values[2]
        }]
      };
    }
    if (kind === 'INSERT' && reply === undefined) {
      return {
        rows: [{
          id: '77777777-7777-4777-8777-777777777777',
          facilityId: values[0],
          userId: values[1],
          unitId: values[2],
          startAt: new Date(values[3]),
          endAt: new Date(values[4]),
          status: 'CONFIRMED',
          createdAt: new Date()
        }]
      };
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

function useFakeIdentity(t, user, { status = 200, ok = true } = {}) {
  return t.mock.method(globalThis, 'fetch', async () => ({ ok, status, json: async () => ({ data: user }) }));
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

function post(baseUrl, target, { body, rawBody, headers = {} } = {}) {
  const payload = rawBody ?? (body === undefined ? undefined : JSON.stringify(body));
  const requestHeaders = payload === undefined
    ? headers
    : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers };

  return new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}${target}`, { method: 'POST', headers: requestHeaders }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        text += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

function assertError(response, status, code, message) {
  assert.equal(response.status, status, message);
  assert.deepEqual(Object.keys(response.body).sort(), ['error', 'requestId'], message);
  assert.equal(response.body.error.code, code, message);
  assert.equal(response.body.requestId, response.headers['x-request-id'], message);
  assert.equal(JSON.stringify(response.body).includes('stack'), false, message);
}

function kinds(fake) {
  return fake.statements.map((statement) => statement.kind);
}

test.after(async () => {
  await database.end();
});

const expectedRoutes = [
  { method: 'get', path: '/bookings', controller: () => listBookingRecords, roles: ['ADMIN', 'RESIDENT'] },
  { method: 'post', path: '/bookings', controller: () => createBookingRecord, roles: ['RESIDENT'] },
  { method: 'patch', path: '/bookings/:id/cancel', controller: () => cancelBookingRecord, roles: ['ADMIN', 'RESIDENT'] }
];

function routeLayers() {
  return bookingRoutes.stack.filter((layer) => layer.route);
}

test('the booking router registers exactly the three booking routes, each guarded', () => {
  assert.equal(bookingRoutes.stack.length, 3);
  const routes = routeLayers();

  expectedRoutes.forEach((expected, index) => {
    const route = routes[index].route;
    assert.equal(route.path, expected.path, expected.path);
    assert.deepEqual(Object.keys(route.methods), [expected.method], expected.path);

    const handlers = route.stack.map((layer) => layer.handle);
    assert.equal(handlers.length, 4, expected.path);
    assert.equal(handlers[0].name, 'noStore', expected.path);
    assert.equal(handlers[1], requireAuthentication, expected.path);
    assert.equal(handlers[3], expected.controller(), expected.path);
  });
});

test('each role guard lets through exactly its roles', () => {
  const people = [
    ['ADMIN', { auth: { user: { id: 'x', role: 'ADMIN' } } }],
    ['RESIDENT', { auth: { user: { id: 'x', role: 'RESIDENT' } } }],
    ['lowercase resident', { auth: { user: { id: 'x', role: 'resident' } } }],
    ['MANAGER', { auth: { user: { id: 'x', role: 'MANAGER' } } }],
    ['no role', { auth: { user: { id: 'x' } } }],
    ['no user', { auth: {} }],
    ['no auth', {}]
  ];

  routeLayers().forEach((layer, index) => {
    const guard = layer.route.stack[2].handle;
    const allowed = expectedRoutes[index].roles;

    for (const [name, req] of people) {
      let nextCalls = 0;
      const next = () => {
        nextCalls += 1;
      };
      const label = `${expectedRoutes[index].method} ${expectedRoutes[index].path} - ${name}`;

      if (allowed.includes(name)) {
        guard(req, {}, next);
        assert.equal(nextCalls, 1, label);
      } else {
        const expectedStatus = req.auth?.user ? 403 : 401;
        assert.throws(() => guard(req, {}, next), (error) => error.status === expectedStatus, label);
        assert.equal(nextCalls, 0, label);
      }
    }
  });
});

test('a resident creates a booking: 201 with the booking, user and unit from the session', async (t) => {
  silenceLogs(t);
  useFakeIdentity(t, residentUser);
  const fake = useFakeDatabase();

  await withServer(async (baseUrl) => {
    const response = await post(baseUrl, '/api/v1/bookings', { body: validBody, headers: { Authorization: bearer } });

    assert.equal(response.status, 201);
    assert.deepEqual(Object.keys(response.body).sort(), ['data', 'requestId']);
    assert.equal(response.body.requestId, response.headers['x-request-id']);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.body.data.status, 'CONFIRMED');
    assert.equal(response.body.data.startAt, startAt);
    assert.equal(response.body.data.endAt, endAt);
  });

  const insert = fake.statements.find((statement) => statement.kind === 'INSERT');
  assert.deepEqual(insert.values, [facilityId, residentUser.userId, unitId, startAt, endAt]);
  assert.equal(kinds(fake).at(-1), 'COMMIT');
  assert.equal(fake.releaseCount, 1);
});

test('an admin session is refused with 403 before the database', async (t) => {
  silenceLogs(t);
  useFakeIdentity(t, adminUser);
  const fake = useFakeDatabase();

  await withServer(async (baseUrl) => {
    assertError(await post(baseUrl, '/api/v1/bookings', { body: validBody, headers: { Authorization: bearer } }), 403, 'FORBIDDEN', 'admin');
  });

  assert.equal(fake.connectCount, 0);
  assert.equal(fake.statements.length, 0);
});

test('no session is 401 and an identity failure is 503, both before the database', async (t) => {
  silenceLogs(t);
  let fake = useFakeDatabase();
  const fetchMock = useFakeIdentity(t, residentUser);

  await withServer(async (baseUrl) => {
    assertError(await post(baseUrl, '/api/v1/bookings', { body: validBody }), 401, 'UNAUTHORIZED', 'no header');
  });
  assert.equal(fetchMock.mock.calls.length, 0);
  assert.equal(fake.connectCount, 0);

  fetchMock.mock.restore();
  useFakeIdentity(t, residentUser, { status: 500, ok: false });
  fake = useFakeDatabase();
  await withServer(async (baseUrl) => {
    assertError(await post(baseUrl, '/api/v1/bookings', { body: validBody, headers: { Authorization: bearer } }), 503, 'AUTH_UNAVAILABLE', 'identity 500');
  });
  assert.equal(fake.connectCount, 0);
});

test('bad bodies are 400 before the database', async (t) => {
  silenceLogs(t);
  useFakeIdentity(t, residentUser);

  const cases = [
    ['userId in the body', { body: { ...validBody, userId: adminUser.userId } }, 'INVALID_INPUT'],
    ['unitId in the body', { body: { ...validBody, unitId: '99999999-9999-4999-8999-999999999999' } }, 'INVALID_INPUT'],
    ['missing endAt', { body: { facilityId, startAt } }, 'INVALID_INPUT'],
    ['JSON array', { body: [validBody] }, 'INVALID_INPUT'],
    ['invalid JSON', { rawBody: '{"facilityId":' }, 'INVALID_JSON']
  ];

  await withServer(async (baseUrl) => {
    for (const [name, options, code] of cases) {
      const fake = useFakeDatabase();
      const response = await post(baseUrl, '/api/v1/bookings', { ...options, headers: { Authorization: bearer } });
      assert.equal(response.status, 400, name);
      assert.equal(response.body.error.code, code, name);
      assert.equal(fake.connectCount, 0, name);
    }
  });
});

test('conflicts and limits come back as 409 with their own codes', async (t) => {
  silenceLogs(t);
  useFakeIdentity(t, residentUser);

  const cases = [
    ['unit at its limit', { COUNT: { rows: [{ count: 2 }] } }, 'BOOKING_LIMIT_REACHED'],
    ['slot already booked', { BOOKINGS: { rows: [{ id: 'b1', startAt: new Date(startAt), endAt: new Date(endAt) }] } }, 'BOOKING_CONFLICT'],
    ['facility closed', { CLOSURES: { rows: [{ id: 'c1', startAt: new Date(startAt), endAt: new Date(endAt) }] } }, 'FACILITY_CLOSED'],
    ['lost the race at insert', { INSERT: Object.assign(new Error('exclusion constraint'), { code: '23P01' }) }, 'BOOKING_CONFLICT']
  ];

  await withServer(async (baseUrl) => {
    for (const [name, replies, code] of cases) {
      const fake = useFakeDatabase(replies);
      assertError(await post(baseUrl, '/api/v1/bookings', { body: validBody, headers: { Authorization: bearer } }), 409, code, name);
      assert.equal(kinds(fake).at(-1), 'ROLLBACK', name);
      assert.equal(fake.releaseCount, 1, name);
    }
  });
});

test('an unknown facility is 404 and the database error text never leaks', async (t) => {
  silenceLogs(t);
  useFakeIdentity(t, residentUser);

  await withServer(async (baseUrl) => {
    useFakeDatabase({ FACILITY_LOCK: { rows: [] } });
    assertError(await post(baseUrl, '/api/v1/bookings', { body: validBody, headers: { Authorization: bearer } }), 404, 'FACILITY_NOT_FOUND', 'unknown');

    useFakeDatabase({ INSERT: Object.assign(new Error('exclusion constraint "bookings_no_overlap"'), { code: '23P01' }) });
    const response = await post(baseUrl, '/api/v1/bookings', { body: validBody, headers: { Authorization: bearer } });
    assert.equal(JSON.stringify(response.body).includes('bookings_no_overlap'), false);
  });
});

function send(baseUrl, method, target, { body, headers = {} } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const requestHeaders = payload === undefined
    ? headers
    : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers };

  return new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}${target}`, { method, headers: requestHeaders }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        text += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

const bookingId = '77777777-7777-4777-8777-777777777777';

function storedBooking(overrides = {}) {
  return {
    id: bookingId,
    facilityId,
    userId: residentUser.userId,
    unitId,
    startAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
    endAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000),
    status: 'CONFIRMED',
    cancelledBy: null,
    cancelledAt: null,
    cancellationReason: null,
    closureId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides
  };
}

function cancelDatabase(row = storedBooking()) {
  return useFakeDatabase({
    FACILITY_ID: { rows: [{ facilityId }] },
    BOOKING_LOCK: { rows: [row] }
  });
}

test('a resident lists only their own bookings over HTTP', async (t) => {
  silenceLogs(t);
  useFakeIdentity(t, residentUser);
  const fake = useFakeDatabase({ LIST: { rows: [{ ...storedBooking(), facilityName: 'Pool' }] } });

  await withServer(async (baseUrl) => {
    const response = await send(baseUrl, 'GET', '/api/v1/bookings?status=CONFIRMED&limit=10', { headers: { Authorization: bearer } });
    assert.equal(response.status, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.body.data.bookings.length, 1);
    assert.deepEqual(response.body.data.pagination, { limit: 10, offset: 0, hasMore: false });
  });

  const list = fake.statements.find((statement) => statement.kind === 'LIST');
  assert.equal(list.values[0], residentUser.userId);
  assert.equal(list.values[2], 'CONFIRMED');
  assert.equal(fake.connectCount, 0);
});

test('an admin lists everyone and a resident cannot ask for another user', async (t) => {
  silenceLogs(t);
  useFakeIdentity(t, adminUser);
  let fake = useFakeDatabase();

  await withServer(async (baseUrl) => {
    const response = await send(baseUrl, 'GET', '/api/v1/bookings', { headers: { Authorization: bearer } });
    assert.equal(response.status, 200);
  });
  assert.equal(fake.statements.find((statement) => statement.kind === 'LIST').values[0], null);

  t.mock.restoreAll();
  silenceLogs(t);
  useFakeIdentity(t, residentUser);
  fake = useFakeDatabase();
  await withServer(async (baseUrl) => {
    assertError(
      await send(baseUrl, 'GET', `/api/v1/bookings?userId=${adminUser.userId}`, { headers: { Authorization: bearer } }),
      400,
      'INVALID_INPUT',
      'userId filter'
    );
  });
  assert.equal(fake.statements.length, 0);
});

test('a resident cancels their own booking with no body, and gets 200 with the cancelled booking', async (t) => {
  silenceLogs(t);
  useFakeIdentity(t, residentUser);
  const fake = cancelDatabase();

  await withServer(async (baseUrl) => {
    const response = await send(baseUrl, 'PATCH', `/api/v1/bookings/${bookingId}/cancel`, { headers: { Authorization: bearer } });
    assert.equal(response.status, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.body.data.status, 'CANCELLED');
  });

  const update = fake.statements.find((statement) => statement.kind === 'CANCEL');
  assert.deepEqual(update.values, [bookingId, residentUser.userId, 'Cancelled by resident.']);
  assert.equal(fake.statements.at(-1).kind, 'COMMIT');
});

test("cancelling someone else's booking is 404 and an admin without a reason is 400", async (t) => {
  silenceLogs(t);
  useFakeIdentity(t, residentUser);
  let fake = cancelDatabase(storedBooking({ userId: adminUser.userId }));

  await withServer(async (baseUrl) => {
    assertError(await send(baseUrl, 'PATCH', `/api/v1/bookings/${bookingId}/cancel`, { headers: { Authorization: bearer } }), 404, 'BOOKING_NOT_FOUND', 'not theirs');
  });
  assert.equal(fake.statements.some((statement) => statement.kind === 'CANCEL'), false);

  t.mock.restoreAll();
  silenceLogs(t);
  useFakeIdentity(t, adminUser);
  fake = cancelDatabase();
  await withServer(async (baseUrl) => {
    assertError(await send(baseUrl, 'PATCH', `/api/v1/bookings/${bookingId}/cancel`, { body: {}, headers: { Authorization: bearer } }), 400, 'INVALID_INPUT', 'admin no reason');
    const response = await send(baseUrl, 'PATCH', `/api/v1/bookings/${bookingId}/cancel`, { body: { reason: 'Pool maintenance' }, headers: { Authorization: bearer } });
    assert.equal(response.status, 200);
  });
});

test('a late resident cancellation is 409 CANCELLATION_TOO_LATE', async (t) => {
  silenceLogs(t);
  useFakeIdentity(t, residentUser);
  const soon = new Date(Date.now() + 30 * 60 * 1000);
  cancelDatabase(storedBooking({ startAt: soon, endAt: new Date(soon.getTime() + 60 * 60 * 1000) }));

  await withServer(async (baseUrl) => {
    assertError(await send(baseUrl, 'PATCH', `/api/v1/bookings/${bookingId}/cancel`, { headers: { Authorization: bearer } }), 409, 'CANCELLATION_TOO_LATE', 'late');
  });
});

test('list and cancel without a session are 401 before the database', async (t) => {
  silenceLogs(t);
  const fetchMock = useFakeIdentity(t, residentUser);
  const fake = useFakeDatabase();

  await withServer(async (baseUrl) => {
    assertError(await send(baseUrl, 'GET', '/api/v1/bookings'), 401, 'UNAUTHORIZED', 'list');
    assertError(await send(baseUrl, 'PATCH', `/api/v1/bookings/${bookingId}/cancel`), 401, 'UNAUTHORIZED', 'cancel');
  });

  assert.equal(fetchMock.mock.calls.length, 0);
  assert.equal(fake.statements.length, 0);
});
