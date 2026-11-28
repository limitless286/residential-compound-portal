import assert from 'node:assert/strict';
import test from 'node:test';

const maintenanceKey = 'b'.repeat(64);
process.env.MAINTENANCE_AUTH_KEY = maintenanceKey;

const { requireInternalService } = await import('../src/middleware/requireInternalService.js');

function fakeRequest(headers) {
  const lower = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  return { get: (name) => lower[name.toLowerCase()] };
}

function run(headers) {
  const req = fakeRequest(headers);
  let nextCalls = 0;
  let error = null;

  try {
    requireInternalService(req, {}, () => {
      nextCalls += 1;
    });
  } catch (caught) {
    error = caught;
  }

  return { req, nextCalls, error };
}

test('maintenance with its own key is let through and recorded as the caller', () => {
  const { req, nextCalls, error } = run({ 'X-Service-Name': 'maintenance', 'X-Service-Key': maintenanceKey });

  assert.equal(error, null);
  assert.equal(nextCalls, 1);
  assert.equal(req.callingService, 'maintenance');
});

test('missing service headers are 401 SERVICE_AUTH_REQUIRED', () => {
  const cases = [
    ['no headers', {}],
    ['no key', { 'X-Service-Name': 'maintenance' }],
    ['no name', { 'X-Service-Key': maintenanceKey }],
    ['empty key', { 'X-Service-Name': 'maintenance', 'X-Service-Key': '' }]
  ];

  for (const [name, headers] of cases) {
    const { nextCalls, error } = run(headers);
    assert.equal(error?.status, 401, name);
    assert.equal(error?.code, 'SERVICE_AUTH_REQUIRED', name);
    assert.equal(nextCalls, 0, name);
  }
});

test('other callers and wrong keys are 403 SERVICE_FORBIDDEN', () => {
  const cases = [
    ['wrong key', { 'X-Service-Name': 'maintenance', 'X-Service-Key': 'c'.repeat(64) }],
    ['key one character off', { 'X-Service-Name': 'maintenance', 'X-Service-Key': `${'b'.repeat(63)}c` }],
    ['uppercase key', { 'X-Service-Name': 'maintenance', 'X-Service-Key': 'B'.repeat(64) }],
    ['short key', { 'X-Service-Name': 'maintenance', 'X-Service-Key': 'b'.repeat(63) }],
    ['community with the maintenance key', { 'X-Service-Name': 'community', 'X-Service-Key': maintenanceKey }],
    ['bookings calling itself', { 'X-Service-Name': 'bookings', 'X-Service-Key': maintenanceKey }],
    ['uppercase service name', { 'X-Service-Name': 'Maintenance', 'X-Service-Key': maintenanceKey }],
    ['prototype name', { 'X-Service-Name': 'constructor', 'X-Service-Key': maintenanceKey }],
    ['hasOwnProperty name', { 'X-Service-Name': '__proto__', 'X-Service-Key': maintenanceKey }]
  ];

  for (const [name, headers] of cases) {
    const { req, nextCalls, error } = run(headers);
    assert.equal(error?.status, 403, name);
    assert.equal(error?.code, 'SERVICE_FORBIDDEN', name);
    assert.equal(nextCalls, 0, name);
    assert.equal(req.callingService, undefined, name);
  }
});

test('error messages never reveal which part was wrong or the expected key', () => {
  const wrongKey = run({ 'X-Service-Name': 'maintenance', 'X-Service-Key': 'c'.repeat(64) }).error;
  const wrongService = run({ 'X-Service-Name': 'community', 'X-Service-Key': maintenanceKey }).error;

  assert.equal(wrongKey.message, wrongService.message);
  assert.equal(wrongKey.message.includes(maintenanceKey), false);
});

test('the service refuses to start without a valid MAINTENANCE_AUTH_KEY', async () => {
  const original = process.env.MAINTENANCE_AUTH_KEY;

  try {
    for (const [name, value] of [['missing', undefined], ['placeholder', 'YOUR_SERVICE_KEY'], ['uppercase', 'B'.repeat(64)], ['too short', 'b'.repeat(32)]]) {
      if (value === undefined) {
        delete process.env.MAINTENANCE_AUTH_KEY;
      } else {
        process.env.MAINTENANCE_AUTH_KEY = value;
      }

      await assert.rejects(
        import(`../src/middleware/requireInternalService.js?case=${encodeURIComponent(name)}`),
        /Missing or invalid internal key for maintenance/,
        name
      );
    }
  } finally {
    process.env.MAINTENANCE_AUTH_KEY = original;
  }
});
