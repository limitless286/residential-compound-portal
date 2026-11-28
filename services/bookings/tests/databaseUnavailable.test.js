import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

process.env.DATABASE_URL = 'postgresql://u:p@localhost/db';
process.env.SERVICE_NAME = 'bookings';
process.env.AUTH_SERVICE_KEY = 'a'.repeat(64);
process.env.MAINTENANCE_AUTH_KEY = 'b'.repeat(64);
process.env.IDENTITY_BASE_URL = 'http://127.0.0.1:9';

const { database } = await import('../src/config/database.js');
const { default: app } = await import('../src/app.js');
const { addDaysToDate, localDateTimeToUtc, utcToLocalDate } = await import('../src/utils/localTime.js');

const bearer = `Bearer ${'a'.repeat(64)}`;
const facilityId = '55555555-5555-4555-8555-555555555555';
const tomorrow = addDaysToDate(utcToLocalDate(new Date()), 1);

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

const LEAK_PATTERNS = [/ECONNREFUSED/, /5432/, /localhost/, /timeout exceeded/, /57P03/, /postgres/i, /stack/];

function refused() {
  return Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {
    code: 'ECONNREFUSED',
    address: '127.0.0.1',
    port: 5432
  });
}

function failDatabase(error) {
  const fake = { attempts: 0 };
  database.query = async () => {
    fake.attempts += 1;
    throw error;
  };
  database.connect = async () => {
    fake.attempts += 1;
    throw error;
  };
  return fake;
}

function useFakeIdentity(t, user) {
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 200, json: async () => ({ data: user }) }));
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

function send(baseUrl, method, target, body) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const headers = { Authorization: bearer };
  if (payload !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(payload);
  }

  return new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}${target}`, { method, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        text += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

function assertSafe503(response, logs, label) {
  assert.equal(response.status, 503, label);
  assert.deepEqual(response.body, {
    error: { code: 'SERVICE_UNAVAILABLE', message: 'The service is temporarily unavailable. Please try again.' },
    requestId: response.headers['x-request-id']
  }, label);
  for (const pattern of LEAK_PATTERNS) {
    assert.equal(pattern.test(response.text), false, `${label}: response leaks ${pattern}`);
  }

  const line = logs.mock.calls.at(-1).arguments.join(' ');
  const entry = JSON.parse(line);
  assert.equal(entry.status, 503, label);
  assert.equal(entry.code, 'SERVICE_UNAVAILABLE', label);
  for (const pattern of LEAK_PATTERNS) {
    assert.equal(pattern.test(line), false, `${label}: log leaks ${pattern}`);
  }
}

test.after(async () => {
  await database.end();
});

test('a refused database connection gives a safe 503 on reads', async (t) => {
  const logs = t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
  useFakeIdentity(t, adminUser);
  const fake = failDatabase(refused());

  await withServer(async (baseUrl) => {
    assertSafe503(await send(baseUrl, 'GET', '/api/v1/admin/booking-policies'), logs, 'policy read');
    assertSafe503(await send(baseUrl, 'GET', '/api/v1/facilities'), logs, 'facility list');
    assertSafe503(await send(baseUrl, 'GET', '/api/v1/bookings'), logs, 'booking list');
    assertSafe503(
      await send(baseUrl, 'GET', `/api/v1/facilities/${facilityId}/availability?date=${tomorrow}&durationMinutes=60`),
      logs,
      'availability'
    );
  });

  assert.ok(fake.attempts >= 4);
});

test('a pool timeout gives a safe 503 on writes that open a transaction', async (t) => {
  const logs = t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
  useFakeIdentity(t, adminUser);
  failDatabase(new Error('timeout exceeded when trying to connect'));

  await withServer(async (baseUrl) => {
    assertSafe503(await send(baseUrl, 'PUT', '/api/v1/admin/booking-policies', {
      maxFutureBookingsPerUnit: 2,
      advanceDays: 7,
      cancellationCutoffMinutes: 120,
      allowedDurationMinutes: [60, 120]
    }), logs, 'policy update');
    assertSafe503(await send(baseUrl, 'POST', '/api/v1/admin/facilities', {
      name: 'Gym',
      locationDescription: 'Block B'
    }), logs, 'facility create');
  });
});

test('a database that is shutting down gives a safe 503 for booking creation', async (t) => {
  const logs = t.mock.method(console, 'error', () => {});
  useFakeIdentity(t, residentUser);
  failDatabase(Object.assign(new Error('the database system is shutting down'), { code: '57P03' }));

  const startAt = localDateTimeToUtc(tomorrow, '10:00').toISOString();
  const endAt = localDateTimeToUtc(tomorrow, '11:00').toISOString();

  await withServer(async (baseUrl) => {
    assertSafe503(await send(baseUrl, 'POST', '/api/v1/bookings', { facilityId, startAt, endAt }), logs, 'booking');
  });
});

test('an ordinary bug is still a generic 500, and a lock timeout is still SERVICE_BUSY', async (t) => {
  t.mock.method(console, 'error', () => {});
  useFakeIdentity(t, adminUser);

  failDatabase(new TypeError('cannot read properties of undefined'));
  await withServer(async (baseUrl) => {
    const response = await send(baseUrl, 'GET', '/api/v1/admin/booking-policies');
    assert.equal(response.status, 500);
    assert.equal(response.body.error.code, 'INTERNAL_ERROR');
    assert.equal(response.text.includes('cannot read'), false);
  });

  database.connect = async () => ({
    async query(text) {
      const start = text.trim();
      if (start === 'BEGIN' || start === 'ROLLBACK' || start.startsWith('SELECT set_config')) {
        return { rows: [] };
      }
      throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
    },
    release() {}
  });
  await withServer(async (baseUrl) => {
    const response = await send(baseUrl, 'PUT', '/api/v1/admin/booking-policies', {
      maxFutureBookingsPerUnit: 2,
      advanceDays: 7,
      cancellationCutoffMinutes: 120,
      allowedDurationMinutes: [60, 120]
    });
    assert.equal(response.status, 503);
    assert.equal(response.body.error.code, 'SERVICE_BUSY');
  });
});
