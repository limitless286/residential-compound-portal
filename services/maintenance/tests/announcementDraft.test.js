import test from 'node:test';
import assert from 'node:assert/strict';

// The service imports repositories; a placeholder URL lets the pool module
// load. No test here connects to a database.
process.env.DATABASE_URL ||= 'postgresql://maintenance_app:unused@database.test/neondb';

const { communityConfig, requestAnnouncementDraft } =
  await import('../src/clients/communityClient.js');
const { createAnnouncementDraft, validateDraftInput } =
  await import('../src/services/announcementDraftService.js');
const { loadRuntimeSecrets } = await import('../src/config/loadRuntimeSecrets.js');

const REQUEST_ID = '44444444-4444-4444-8444-444444444444';
const BUILDING_ID = '22222222-2222-4222-8222-222222222222';
const KEY = '99999999-9999-4999-8999-999999999999';
const TOKEN = 'c'.repeat(64);
const ADMIN = { id: '11111111-1111-4111-8111-111111111111', role: 'ADMIN' };
const config = { key: 'd'.repeat(64), baseUrl: 'http://community.test', timeout: 1000 };

const draftBody = { title: 'Water shut-off', body: 'Water is off on Monday morning.', audienceType: 'ALL', buildingId: null };

function deps(overrides = {}) {
  const calls = [];
  return {
    calls,
    findMaintenanceRequestById: async (id) => (id === REQUEST_ID ? { id, status: 'OPEN' } : null),
    buildingExists: async (id) => id === BUILDING_ID,
    requestAnnouncementDraft: async (args) => {
      calls.push(args);
      return { draft: { announcementId: 'a', status: 'DRAFT' }, replayed: false };
    },
    ...overrides
  };
}

function run(overrides = {}, d = deps()) {
  return createAnnouncementDraft({
    user: ADMIN, token: TOKEN, requestId: REQUEST_ID, idempotencyKey: KEY,
    body: draftBody, traceId: 'trace', ...overrides
  }, d);
}

function response(status, json, headers = {}) {
  return {
    status,
    headers: { get: (name) => headers[name] ?? null },
    json: async () => json
  };
}

test('validation enforces the contract limits and rejects unknown fields', () => {
  assert.deepEqual(validateDraftInput({ ...draftBody, title: '  Water shut-off  ' }).title, 'Water shut-off');
  for (const bad of [
    { ...draftBody, title: 'ab' },
    { ...draftBody, title: 'x'.repeat(151) },
    { ...draftBody, body: 'too short' },
    { ...draftBody, body: 'x'.repeat(10001) },
    { ...draftBody, audienceType: 'UNIT' },
    { ...draftBody, buildingId: BUILDING_ID },
    { ...draftBody, audienceType: 'BUILDING', buildingId: null },
    { ...draftBody, audienceType: 'BUILDING', buildingId: 'not-a-uuid' },
    { ...draftBody, status: 'PUBLISHED' },
    { ...draftBody, createdBy: ADMIN.id },
    { ...draftBody, maintenanceRequestId: REQUEST_ID },
    null,
    []
  ]) {
    assert.throws(() => validateDraftInput(bad), { status: 400, code: 'INVALID_INPUT' });
  }
});

test('forwards the token, key, trace id and payload with the request id from the path', async () => {
  const d = deps();
  await run({}, d);
  assert.equal(d.calls.length, 1);
  assert.deepEqual(d.calls[0], {
    token: TOKEN,
    idempotencyKey: KEY,
    requestId: 'trace',
    payload: { maintenanceRequestId: REQUEST_ID, ...draftBody }
  });
});

test('rejects a missing or malformed Idempotency-Key before calling community', async () => {
  const d = deps();
  await assert.rejects(run({ idempotencyKey: undefined }, d), { status: 400, code: 'IDEMPOTENCY_KEY_REQUIRED' });
  await assert.rejects(run({ idempotencyKey: 'abc' }, d), { status: 400, code: 'INVALID_INPUT' });
  assert.equal(d.calls.length, 0);
});

test('unknown maintenance request returns 404 without calling community', async () => {
  const d = deps();
  await assert.rejects(run({ requestId: '55555555-5555-4555-8555-555555555555' }, d), { status: 404, code: 'MAINTENANCE_REQUEST_NOT_FOUND' });
  await assert.rejects(run({ requestId: 'nope' }, d), { status: 400 });
  assert.equal(d.calls.length, 0);
});

test('BUILDING audience requires an existing building', async () => {
  const d = deps();
  await assert.rejects(
    run({ body: { ...draftBody, audienceType: 'BUILDING', buildingId: '33333333-3333-4333-8333-333333333333' } }, d),
    { status: 400, code: 'INVALID_INPUT' }
  );
  await run({ body: { ...draftBody, audienceType: 'BUILDING', buildingId: BUILDING_ID.toUpperCase() } }, d);
  assert.equal(d.calls.length, 1);
  assert.equal(d.calls[0].payload.buildingId, BUILDING_ID);
});

test('client sends service credentials and maps a 201 and a replay', async () => {
  let sent;
  const fetchImpl = async (url, init) => {
    sent = { url, init };
    return response(201, { data: { announcementId: 'x', status: 'DRAFT' } }, { 'Idempotent-Replayed': 'true' });
  };
  const result = await requestAnnouncementDraft(
    { token: TOKEN, idempotencyKey: KEY, requestId: 'trace', payload: { a: 1 } },
    { config, fetchImpl }
  );
  assert.equal(sent.url, 'http://community.test/internal/v1/announcements/drafts');
  assert.equal(sent.init.headers['X-Service-Name'], 'maintenance');
  assert.equal(sent.init.headers['X-Service-Key'], config.key);
  assert.equal(sent.init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(sent.init.headers['Idempotency-Key'], KEY);
  assert.equal(sent.init.headers['X-Request-Id'], 'trace');
  assert.deepEqual(result, { draft: { announcementId: 'x', status: 'DRAFT' }, replayed: true });
});

test('client maps community failures to safe maintenance errors', async () => {
  const cases = [
    [() => { throw new Error('ECONNREFUSED'); }, 503, 'COMMUNITY_UNAVAILABLE'],
    [() => response(503, { error: { code: 'SERVICE_UNAVAILABLE' } }), 503, 'COMMUNITY_UNAVAILABLE'],
    [() => response(500, null), 503, 'COMMUNITY_UNAVAILABLE'],
    [() => response(403, { error: { code: 'SERVICE_FORBIDDEN' } }), 503, 'DRAFT_INTEGRATION_REJECTED'],
    [() => response(401, { error: { code: 'SERVICE_AUTH_REQUIRED' } }), 503, 'DRAFT_INTEGRATION_REJECTED'],
    [() => response(503, { error: { code: 'SERVICE_AUTH_UNAVAILABLE' } }), 503, 'DRAFT_INTEGRATION_REJECTED'],
    [() => response(401, { error: { code: 'UNAUTHORIZED' } }), 401, 'UNAUTHORIZED'],
    [() => response(403, { error: { code: 'FORBIDDEN' } }), 403, 'FORBIDDEN'],
    [() => response(400, { error: { code: 'INVALID_INPUT', message: 'Unknown building.' } }), 400, 'INVALID_INPUT'],
    [() => response(409, { error: { code: 'IDEMPOTENCY_CONFLICT', message: 'Conflict.' } }), 409, 'IDEMPOTENCY_CONFLICT'],
    [() => response(409, { error: { code: 'OPERATION_IN_PROGRESS', message: 'Busy.' } }), 409, 'OPERATION_IN_PROGRESS']
  ];
  for (const [impl, status, code] of cases) {
    await assert.rejects(
      requestAnnouncementDraft({ token: TOKEN, idempotencyKey: KEY, requestId: 't', payload: {} }, { config, fetchImpl: async () => impl() }),
      (error) => error.status === status && error.code === code && !String(error.message).includes(config.key)
    );
  }
});

test('missing or reused service key fails closed without a network call', async () => {
  let called = false;
  const fetchImpl = async () => { called = true; };
  const base = { BOOKINGS_AUTH_KEY: 'a'.repeat(64), COMMUNITY_AUTH_KEY: 'b'.repeat(64) };
  for (const env of [
    { ...base },
    { ...base, COMMUNITY_SERVICE_KEY: 'short' },
    { ...base, COMMUNITY_SERVICE_KEY: 'a'.repeat(64) },
    { ...base, COMMUNITY_SERVICE_KEY: 'b'.repeat(64) },
    { ...base, COMMUNITY_SERVICE_KEY: 'd'.repeat(64), COMMUNITY_BASE_URL: 'ftp://x' }
  ]) {
    assert.equal(communityConfig(env), null);
    await assert.rejects(
      requestAnnouncementDraft({ token: TOKEN, idempotencyKey: KEY, requestId: 't', payload: {} }, { config: communityConfig(env), fetchImpl }),
      { status: 503, code: 'DRAFT_INTEGRATION_NOT_CONFIGURED' }
    );
  }
  assert.equal(called, false);
  assert.ok(communityConfig({ ...base, COMMUNITY_SERVICE_KEY: 'd'.repeat(64) }));
});

test('runtime secret loader applies an optional distinct community key', async () => {
  const secret = {
    DATABASE_URL: 'postgresql://maintenance_app:pw@database.test/neondb',
    BOOKINGS_AUTH_KEY: 'a'.repeat(64),
    COMMUNITY_AUTH_KEY: 'b'.repeat(64)
  };
  const load = (values) => {
    const env = { MAINTENANCE_SECRET_ID: 'id', AWS_REGION: 'us-east-1' };
    return loadRuntimeSecrets({ env, client: { send: async () => ({ SecretString: JSON.stringify(values) }) } }).then(() => env);
  };
  assert.equal((await load(secret)).COMMUNITY_SERVICE_KEY, undefined);
  assert.equal((await load({ ...secret, COMMUNITY_SERVICE_KEY: 'd'.repeat(64) })).COMMUNITY_SERVICE_KEY, 'd'.repeat(64));
  await assert.rejects(load({ ...secret, COMMUNITY_SERVICE_KEY: 'a'.repeat(64) }), /could not be loaded/);
  await assert.rejects(load({ ...secret, COMMUNITY_SERVICE_KEY: 'xyz' }), /could not be loaded/);
});
