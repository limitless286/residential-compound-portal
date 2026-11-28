import test from 'node:test';
import assert from 'node:assert/strict';
import { createDraftAttempts, isOutcomeUncertain } from '../src/announcementDraftAttempts.js';

const ATTEMPT = 'admin-1:request-1';
const REQUEST = '44444444-4444-4444-8444-444444444444';
const payload = { title: 'Lift repair', body: 'The lift is off until 6 pm.', audienceType: 'ALL', buildingId: null };

// Server with the contract's idempotency rules: the same key and payload
// replay the stored draft, the same key with another payload conflicts.
function fakeServer() {
  const records = new Map();
  let drafts = 0;
  return {
    get drafts() { return drafts; },
    keys: [],
    handle(headers, body) {
      const key = headers['Idempotency-Key'];
      this.keys.push(key);
      const stored = records.get(key);
      if (stored) {
        if (JSON.stringify(stored.body) !== JSON.stringify(body)) {
          throw Object.assign(new Error('Conflict.'), { status: 409, code: 'IDEMPOTENCY_CONFLICT' });
        }
        return { draft: stored.draft, replayed: true };
      }
      drafts += 1;
      const draft = { announcementId: `draft-${drafts}`, status: 'DRAFT' };
      records.set(key, { body, draft });
      return { draft, replayed: false };
    }
  };
}

// Same failure shape as apiRequest in main.js: a network failure, timeout
// or lost response becomes a plain Error without status or code.
function client(server, failures = []) {
  return async (path, { body, headers }) => {
    const failure = failures.shift();
    if (failure === 'unreachable') throw new Error('Cannot reach the service. Please try again.');
    const result = server.handle(headers, body);
    if (failure === 'lost-response') throw new Error('Cannot reach the service. Please try again.');
    if (failure === 'unreadable') throw new Error('The service returned an unexpected response.');
    return result;
  };
}

let counter = 0;
const newKey = () => `00000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`;

test('lost response: the attempt stays pending and Retry replays the same draft', async () => {
  const server = fakeServer();
  const attempts = createDraftAttempts({ apiRequest: client(server, ['lost-response']), newKey });

  await assert.rejects(attempts.submit(ATTEMPT, REQUEST, payload), (error) => error.pending === true && error.status === undefined);
  assert.equal(server.drafts, 1, 'the first request committed on the server');
  const pending = attempts.pending(ATTEMPT);
  assert.ok(pending, 'the attempt is kept');
  assert.deepEqual(pending.payload, payload);

  const result = await attempts.retry(ATTEMPT, REQUEST);
  assert.equal(result.replayed, true);
  assert.equal(result.draft.announcementId, 'draft-1');
  assert.equal(server.drafts, 1, 'no duplicate draft');
  assert.deepEqual(new Set(server.keys).size, 1, 'Retry reused the original key');
  assert.equal(attempts.pending(ATTEMPT), null, 'settled after success');
});

test('a second submit while pending is refused instead of using a new key', async () => {
  const server = fakeServer();
  const attempts = createDraftAttempts({ apiRequest: client(server, ['lost-response']), newKey });

  await assert.rejects(attempts.submit(ATTEMPT, REQUEST, payload));
  await assert.rejects(attempts.submit(ATTEMPT, REQUEST, payload), { code: 'ATTEMPT_PENDING' });
  await assert.rejects(attempts.submit(ATTEMPT, REQUEST, { ...payload, title: 'Edited' }), { code: 'ATTEMPT_PENDING' });
  assert.equal(server.keys.length, 1, 'nothing else was sent');
  assert.equal(server.drafts, 1);
});

test('unreachable, timeout-like and unreadable outcomes all stay pending', async () => {
  for (const failure of ['unreachable', 'lost-response', 'unreadable']) {
    const server = fakeServer();
    const attempts = createDraftAttempts({ apiRequest: client(server, [failure]), newKey });
    await assert.rejects(attempts.submit(ATTEMPT, REQUEST, payload), { pending: true });
    const key = attempts.pending(ATTEMPT).key;
    await attempts.retry(ATTEMPT, REQUEST);
    assert.equal(server.drafts, 1, failure);
    assert.ok(server.keys.every((k) => k === key), failure);
  }
});

test('the attempt is pending while the first request is in flight', async () => {
  let release;
  const attempts = createDraftAttempts({
    apiRequest: () => new Promise((resolve) => { release = resolve; }),
    newKey
  });
  const sending = attempts.submit(ATTEMPT, REQUEST, payload);
  assert.ok(attempts.pending(ATTEMPT), 'recorded before the response arrives');
  release({ draft: { announcementId: 'x' }, replayed: false });
  await sending;
  assert.equal(attempts.pending(ATTEMPT), null);
});

test('later changes to the form object do not change the pending payload', async () => {
  const server = fakeServer();
  const attempts = createDraftAttempts({ apiRequest: client(server, ['lost-response']), newKey });
  const form = { ...payload };
  await assert.rejects(attempts.submit(ATTEMPT, REQUEST, form));
  form.title = 'Changed after sending';
  const result = await attempts.retry(ATTEMPT, REQUEST);
  assert.equal(result.replayed, true, 'no IDEMPOTENCY_CONFLICT');
});

test('only refusals that prove nothing was created discard the attempt', async () => {
  const definitive = [
    { status: 400, code: 'INVALID_INPUT' },
    { status: 401, code: 'UNAUTHORIZED' },
    { status: 403, code: 'FORBIDDEN' },
    { status: 404, code: 'MAINTENANCE_REQUEST_NOT_FOUND' },
    { status: 409, code: 'IDEMPOTENCY_CONFLICT' },
    { status: 503, code: 'DRAFT_INTEGRATION_NOT_CONFIGURED' },
    { status: 503, code: 'DRAFT_INTEGRATION_REJECTED' }
  ];
  const uncertain = [
    {},
    { status: 503, code: 'COMMUNITY_UNAVAILABLE' },
    { status: 409, code: 'OPERATION_IN_PROGRESS' },
    { status: 500, code: 'INTERNAL_ERROR' },
    { status: 502 },
    { status: 504 },
    { status: 429 }
  ];
  for (const shape of definitive) assert.equal(isOutcomeUncertain(shape), false, JSON.stringify(shape));
  for (const shape of uncertain) assert.equal(isOutcomeUncertain(shape), true, JSON.stringify(shape));

  const attempts = createDraftAttempts({
    apiRequest: async () => { throw Object.assign(new Error('Invalid.'), { status: 400, code: 'INVALID_INPUT' }); },
    newKey
  });
  await assert.rejects(attempts.submit(ATTEMPT, REQUEST, payload), { pending: false });
  assert.equal(attempts.pending(ATTEMPT), null, 'the admin can correct the form and send a new attempt');
});

test('discard drops the attempt so a new submit uses a new key', async () => {
  const server = fakeServer();
  const attempts = createDraftAttempts({ apiRequest: client(server, ['unreachable']), newKey });
  await assert.rejects(attempts.submit(ATTEMPT, REQUEST, payload));
  const first = attempts.pending(ATTEMPT).key;
  attempts.discard(ATTEMPT);
  await attempts.submit(ATTEMPT, REQUEST, payload);
  assert.notEqual(server.keys.at(-1), first);
});
