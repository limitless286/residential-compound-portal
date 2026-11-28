import assert from 'node:assert/strict';
import test from 'node:test';

process.env.DATABASE_URL = 'postgresql://u:p@localhost/db';

const { database, withTransaction } = await import('../src/config/database.js');

function useFakeClient({ rollbackError, commitError } = {}) {
  const fake = { queries: [], releaseCount: 0, releaseArgs: [] };

  const client = {
    async query(text, values) {
      fake.queries.push(values === undefined ? { text } : { text, values });
      if (text === 'ROLLBACK' && rollbackError) {
        throw rollbackError;
      }
      if (text === 'COMMIT' && commitError) {
        throw commitError;
      }
      return { rows: [] };
    },
    release(discard) {
      fake.releaseCount += 1;
      fake.releaseArgs.push(discard);
    }
  };

  database.connect = async () => client;
  return fake;
}

function queryTexts(fake) {
  return fake.queries.map((query) => query.text);
}

function failWithCode(code) {
  return async () => {
    throw Object.assign(new Error(`database error ${code}`), { code });
  };
}

test.after(async () => {
  await database.end();
});

test('success runs BEGIN, set_config and COMMIT, then releases once', async () => {
  const fake = useFakeClient();

  const result = await withTransaction(async () => 'done');

  assert.equal(result, 'done');
  assert.deepEqual(fake.queries, [
    { text: 'BEGIN' },
    { text: "SELECT set_config('lock_timeout', $1, true)", values: ['5000ms'] },
    { text: 'COMMIT' }
  ]);
  assert.equal(fake.releaseCount, 1);
  assert.deepEqual(fake.releaseArgs, [false]);
});

test('a thrown error rolls back and is rethrown unchanged', async () => {
  const fake = useFakeClient();
  const original = new Error('work failed');

  await assert.rejects(
    withTransaction(async () => {
      throw original;
    }),
    (error) => {
      assert.equal(error, original);
      return true;
    }
  );

  assert.deepEqual(queryTexts(fake), [
    'BEGIN',
    "SELECT set_config('lock_timeout', $1, true)",
    'ROLLBACK'
  ]);
  assert.equal(fake.releaseCount, 1);
  assert.deepEqual(fake.releaseArgs, [false]);
});

test('lock timeout 55P03 becomes 503 SERVICE_BUSY after ROLLBACK', async () => {
  const fake = useFakeClient();

  await assert.rejects(withTransaction(failWithCode('55P03')), (error) => {
    assert.equal(error.status, 503);
    assert.equal(error.code, 'SERVICE_BUSY');
    assert.equal(error.message, 'The service is busy. Please try again.');
    return true;
  });

  assert.equal(queryTexts(fake).at(-1), 'ROLLBACK');
  assert.equal(fake.releaseCount, 1);
  assert.deepEqual(fake.releaseArgs, [false]);
});

test('deadlock 40P01 becomes 503 SERVICE_BUSY', async () => {
  const fake = useFakeClient();

  await assert.rejects(withTransaction(failWithCode('40P01')), (error) => {
    assert.equal(error.status, 503);
    assert.equal(error.code, 'SERVICE_BUSY');
    return true;
  });

  assert.equal(queryTexts(fake).at(-1), 'ROLLBACK');
  assert.equal(fake.releaseCount, 1);
  assert.deepEqual(fake.releaseArgs, [false]);
});

test('a failing ROLLBACK does not hide the original error', async () => {
  const fake = useFakeClient({ rollbackError: new Error('rollback failed') });
  const original = new Error('work failed');

  await assert.rejects(
    withTransaction(async () => {
      throw original;
    }),
    (error) => {
      assert.equal(error, original);
      return true;
    }
  );

  assert.equal(queryTexts(fake).at(-1), 'ROLLBACK');
  assert.equal(fake.releaseCount, 1);
  assert.deepEqual(fake.releaseArgs, [true]);
});

test('a failing ROLLBACK with a 55P03 error still gives 503 SERVICE_BUSY and discards the connection', async () => {
  const fake = useFakeClient({ rollbackError: new Error('rollback failed') });

  await assert.rejects(withTransaction(failWithCode('55P03')), (error) => {
    assert.equal(error.status, 503);
    assert.equal(error.code, 'SERVICE_BUSY');
    return true;
  });

  assert.equal(queryTexts(fake).at(-1), 'ROLLBACK');
  assert.equal(fake.releaseCount, 1);
  assert.deepEqual(fake.releaseArgs, [true]);
});

test('a successful ROLLBACK after a failure returns the connection to the pool', async () => {
  const fake = useFakeClient();

  await assert.rejects(withTransaction(async () => {
    throw new Error('work failed');
  }));

  assert.equal(queryTexts(fake).at(-1), 'ROLLBACK');
  assert.equal(fake.releaseCount, 1);
  assert.deepEqual(fake.releaseArgs, [false]);
});

test('a failing COMMIT is rolled back, rethrown, and the connection is kept', async () => {
  const commitError = new Error('commit failed');
  const fake = useFakeClient({ commitError });

  await assert.rejects(withTransaction(async () => 'done'), (error) => {
    assert.equal(error, commitError);
    return true;
  });

  assert.deepEqual(queryTexts(fake).slice(-2), ['COMMIT', 'ROLLBACK']);
  assert.equal(fake.releaseCount, 1);
  assert.deepEqual(fake.releaseArgs, [false]);
});
