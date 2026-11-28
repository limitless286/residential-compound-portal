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
const { getAvailabilityRecord } = await import('../src/controllers/availabilityController.js');
const { default: availabilityRoutes } = await import('../src/routes/availabilityRoutes.js');
const { default: app } = await import('../src/app.js');
const { addDaysToDate, utcToLocalDate } = await import('../src/utils/localTime.js');

const validToken = 'a'.repeat(64);
const bearer = `Bearer ${validToken}`;
const facilityId = '55555555-5555-4555-8555-555555555555';
const tomorrow = addDaysToDate(utcToLocalDate(new Date()), 1);
const path = `/api/v1/facilities/${facilityId}/availability?date=${tomorrow}&durationMinutes=60`;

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
  userId: '22222222-2222-4222-8222-222222222222',
  email: 'resident@example.test',
  fullName: 'Resident User',
  role: 'RESIDENT',
  status: 'ACTIVE',
  unitId: '33333333-3333-4333-8333-333333333333',
  buildingId: '44444444-4444-4444-8444-444444444444'
};

const policy = {
  maxFutureBookingsPerUnit: 2,
  advanceDays: 7,
  cancellationCutoffMinutes: 120,
  allowedDurationMinutes: [60, 120]
};

const everyDay = [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
  dayOfWeek,
  opensAt: '08:00',
  closesAt: '12:00'
}));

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
  const replies = {
    FACILITY: { rows: [facilityRow()] },
    POLICY: { rows: [policy] },
    HOURS: { rows: everyDay },
    BOOKINGS: { rows: [] },
    CLOSURES: { rows: [] },
    ...responses
  };

  database.query = async (text, values) => {
    fake.statements.push({ text, values, kind: kindOf(text) });
    return replies[kindOf(text)] ?? { rows: [] };
  };
  database.connect = async () => {
    fake.connectCount += 1;
    throw new Error('availability must not open a transaction');
  };

  return fake;
}

function useFakeFetch(t, user, { status = 200, ok = true } = {}) {
  return t.mock.method(globalThis, 'fetch', async () => ({
    ok,
    status,
    json: async () => ({ data: user })
  }));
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

function get(baseUrl, target, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get(`${baseUrl}${target}`, { headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        text += chunk;
      });
      res.on('end', () => {
        resolve({ status: res.statusCode, headers: res.headers, body: text ? JSON.parse(text) : null });
      });
    }).on('error', reject);
  });
}

function assertResponseShape(response, status, message) {
  assert.equal(response.status, status, message);
  assert.equal(response.body.requestId, response.headers['x-request-id'], message);
  assert.equal(response.headers['cache-control'], 'no-store', message);
  assert.equal(JSON.stringify(response.body).includes('stack'), false, message);
}

function assertError(response, status, code, message) {
  assertResponseShape(response, status, message);
  assert.deepEqual(Object.keys(response.body).sort(), ['error', 'requestId'], message);
  assert.equal(response.body.error.code, code, message);
}

test.after(async () => {
  await database.end();
});

test('the availability router registers exactly one guarded route', () => {
  const routes = availabilityRoutes.stack.filter((layer) => layer.route);

  assert.equal(availabilityRoutes.stack.length, 1);
  assert.equal(routes[0].route.path, '/facilities/:id/availability');
  assert.deepEqual(Object.keys(routes[0].route.methods), ['get']);

  const handlers = routes[0].route.stack.map((layer) => layer.handle);
  assert.equal(handlers.length, 4);
  assert.equal(handlers[0].name, 'noStore');
  assert.equal(handlers[1], requireAuthentication);
  assert.equal(handlers[3], getAvailabilityRecord);
});

test('the role guard allows both roles and nothing else', () => {
  const guard = availabilityRoutes.stack[0].route.stack[2].handle;
  const cases = [
    ['ADMIN', { auth: { user: { id: 'x', role: 'ADMIN' } } }, 'allowed'],
    ['RESIDENT', { auth: { user: { id: 'x', role: 'RESIDENT' } } }, 'allowed'],
    ['MANAGER', { auth: { user: { id: 'x', role: 'MANAGER' } } }, 403],
    ['lowercase admin', { auth: { user: { id: 'x', role: 'admin' } } }, 403],
    ['empty role', { auth: { user: { id: 'x', role: '' } } }, 403],
    ['no role', { auth: { user: { id: 'x' } } }, 403],
    ['no user', { auth: {} }, 401],
    ['no auth', {}, 401]
  ];

  for (const [name, req, expected] of cases) {
    let nextCalls = 0;
    const next = () => {
      nextCalls += 1;
    };

    if (expected === 'allowed') {
      guard(req, {}, next);
      assert.equal(nextCalls, 1, name);
    } else {
      assert.throws(() => guard(req, {}, next), (error) => error.status === expected, name);
      assert.equal(nextCalls, 0, name);
    }
  }
});

test('a resident gets free slots over HTTP without a transaction', async (t) => {
  silenceLogs(t);
  useFakeFetch(t, residentUser);
  const fake = useFakeDatabase();

  await withServer(async (baseUrl) => {
    const response = await get(baseUrl, path, { Authorization: bearer });

    assertResponseShape(response, 200, 'resident');
    assert.deepEqual(Object.keys(response.body).sort(), ['data', 'requestId']);
    assert.equal(response.body.data.facilityId, facilityId);
    assert.equal(response.body.data.date, tomorrow);
    assert.equal(response.body.data.durationMinutes, 60);
    assert.equal(response.body.data.timeZone, 'Africa/Cairo');
    assert.equal(response.body.data.slots.length, 4);
    for (const slot of response.body.data.slots) {
      assert.deepEqual(Object.keys(slot), ['startAt', 'endAt']);
    }
  });

  assert.equal(fake.connectCount, 0);
  assert.deepEqual(fake.statements.map((statement) => statement.kind), ['FACILITY', 'POLICY', 'HOURS', 'BOOKINGS', 'CLOSURES']);
});

test('an admin can ask too', async (t) => {
  silenceLogs(t);
  useFakeFetch(t, adminUser);
  useFakeDatabase();

  await withServer(async (baseUrl) => {
    const response = await get(baseUrl, path, { Authorization: bearer });
    assertResponseShape(response, 200, 'admin');
    assert.equal(response.body.data.slots.length, 4);
  });
});

test('without a session the request is refused before identity or the database', async (t) => {
  silenceLogs(t);
  const fetchMock = useFakeFetch(t, residentUser);
  const fake = useFakeDatabase();

  await withServer(async (baseUrl) => {
    assertError(await get(baseUrl, path), 401, 'UNAUTHORIZED', 'no header');
  });

  assert.equal(fetchMock.mock.calls.length, 0);
  assert.equal(fake.statements.length, 0);
});

test('an identity failure is 503 and the database is untouched', async (t) => {
  silenceLogs(t);
  useFakeFetch(t, adminUser, { status: 500, ok: false });
  const fake = useFakeDatabase();

  await withServer(async (baseUrl) => {
    assertError(await get(baseUrl, path, { Authorization: bearer }), 503, 'AUTH_UNAVAILABLE', 'identity 500');
  });

  assert.equal(fake.statements.length, 0);
});

test('bad requests are 400 before any database read', async (t) => {
  silenceLogs(t);
  useFakeFetch(t, residentUser);

  const cases = [
    ['bad facility id', `/api/v1/facilities/not-a-uuid/availability?date=${tomorrow}&durationMinutes=60`],
    ['missing date', `/api/v1/facilities/${facilityId}/availability?durationMinutes=60`],
    ['text duration', `/api/v1/facilities/${facilityId}/availability?date=${tomorrow}&durationMinutes=abc`],
    ['repeated duration', `/api/v1/facilities/${facilityId}/availability?date=${tomorrow}&durationMinutes=60&durationMinutes=120`],
    ['unknown parameter', `/api/v1/facilities/${facilityId}/availability?date=${tomorrow}&durationMinutes=60&unitId=x`]
  ];

  await withServer(async (baseUrl) => {
    for (const [name, target] of cases) {
      const fake = useFakeDatabase();
      assertError(await get(baseUrl, target, { Authorization: bearer }), 400, 'INVALID_INPUT', name);
      assert.equal(fake.statements.length, 0, name);
    }
  });
});

test('an unknown facility is 404, and an inactive one is 404 for residents', async (t) => {
  silenceLogs(t);
  useFakeFetch(t, residentUser);

  await withServer(async (baseUrl) => {
    useFakeDatabase({ FACILITY: { rows: [] } });
    assertError(await get(baseUrl, path, { Authorization: bearer }), 404, 'FACILITY_NOT_FOUND', 'unknown');

    useFakeDatabase({ FACILITY: { rows: [facilityRow('INACTIVE')] } });
    assertError(await get(baseUrl, path, { Authorization: bearer }), 404, 'FACILITY_NOT_FOUND', 'inactive');
  });
});

test('neighbouring unknown paths still return 404 NOT_FOUND', async (t) => {
  silenceLogs(t);
  const fetchMock = useFakeFetch(t, residentUser);
  useFakeDatabase();

  await withServer(async (baseUrl) => {
    for (const target of [
      `/api/v1/facilities/${facilityId}`,
      `/api/v1/facilities/${facilityId}/availability/extra`
    ]) {
      const response = await get(baseUrl, target, { Authorization: bearer });
      assert.equal(response.status, 404, target);
      assert.equal(response.body.error.code, 'NOT_FOUND', target);
    }
  });

  assert.equal(fetchMock.mock.calls.length, 0);
});
