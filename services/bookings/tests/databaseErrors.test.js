import assert from 'node:assert/strict';
import test from 'node:test';

import { isDatabaseUnavailable } from '../src/utils/databaseErrors.js';

function withCode(code, message = 'database failure') {
  return Object.assign(new Error(message), { code });
}

test('connection failures are recognised', () => {
  const cases = [
    ['refused', withCode('ECONNREFUSED')],
    ['reset', withCode('ECONNRESET')],
    ['timed out', withCode('ETIMEDOUT')],
    ['unknown host', withCode('ENOTFOUND')],
    ['dns retry', withCode('EAI_AGAIN')],
    ['host unreachable', withCode('EHOSTUNREACH')],
    ['network unreachable', withCode('ENETUNREACH')],
    ['broken pipe', withCode('EPIPE')],
    ['too many connections', withCode('53300')],
    ['admin shutdown', withCode('57P01')],
    ['crash shutdown', withCode('57P02')],
    ['cannot connect now', withCode('57P03')],
    ['connection exception class 08', withCode('08006')],
    ['connection does not exist', withCode('08003')],
    ['pool timeout', new Error('timeout exceeded when trying to connect')],
    ['dropped connection', new Error('Connection terminated unexpectedly')],
    ['connect timeout', new Error('Connection terminated due to connection timeout')],
    ['aggregate of refusals', Object.assign(new AggregateError([withCode('ECONNREFUSED'), withCode('ECONNREFUSED')]), {})],
    ['wrapped cause', new Error('outer', { cause: withCode('ECONNREFUSED') })]
  ];

  for (const [name, error] of cases) {
    assert.equal(isDatabaseUnavailable(error), true, name);
  }
});

test('ordinary errors are not treated as an outage', () => {
  const cases = [
    ['plain bug', new TypeError('x is not a function')],
    ['unique violation', withCode('23505')],
    ['overlap constraint', withCode('23P01')],
    ['lock timeout', withCode('55P03')],
    ['deadlock', withCode('40P01')],
    ['syntax error', withCode('42601')],
    ['permission denied', withCode('42501')],
    ['message containing the words', new Error('the timeout exceeded when trying to connect to the mail server')],
    ['null', null],
    ['undefined', undefined],
    ['string', 'ECONNREFUSED'],
    ['numeric code', withCode(8006)]
  ];

  for (const [name, error] of cases) {
    assert.equal(isDatabaseUnavailable(error), false, name);
  }
});
