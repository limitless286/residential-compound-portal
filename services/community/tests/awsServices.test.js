import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRuntimeSecrets } from '../src/config/loadRuntimeSecrets.js';
import { publishEvent } from '../src/clients/eventPublisher.js';
import { createDocumentStore } from '../src/clients/documentStore.js';
import { buildTextPdf, formatMinor } from '../src/utils/receiptPdf.js';
import { getPaymentReceipt, receiptKey } from '../src/services/receiptService.js';
import {
  buildStatement,
  getStatementLink,
  resolveClosingPeriod,
  summarizePeriod,
  toCsv
} from '../src/services/statementService.js';

const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const INVOICE_ID = '11111111-1111-4111-8111-111111111111';
const PAYMENT_ID = '22222222-2222-4222-8222-222222222222';
const UNIT_ID = '33333333-3333-4333-8333-333333333333';

function secretClient(secrets) {
  const calls = [];
  return {
    calls,
    async send(command) {
      calls.push(command.input.SecretId);
      if (!(command.input.SecretId in secrets)) {
        throw Object.assign(new Error('missing'), { name: 'ResourceNotFoundException' });
      }
      return { SecretString: JSON.stringify(secrets[command.input.SecretId]) };
    }
  };
}

const DB_URL = 'postgresql://community_app:pw@db.example.test/neondb';

// ---- Secrets Manager

test('secrets: without a secret id, local .env configuration is kept', async () => {
  const env = { DATABASE_URL: 'local' };
  assert.equal(await loadRuntimeSecrets({ env, client: secretClient({}) }), false);
  assert.equal(env.DATABASE_URL, 'local');
});

test('secrets: API loads database and identity secrets', async () => {
  const env = { COMMUNITY_DATABASE_SECRET_ID: 'db', COMMUNITY_IDENTITY_SECRET_ID: 'id' };
  const client = secretClient({
    db: { DATABASE_URL: DB_URL },
    id: { AUTH_SERVICE_KEY: KEY_A, MAINTENANCE_AUTH_KEY: KEY_B }
  });

  assert.equal(await loadRuntimeSecrets({ env, client }), true);
  assert.equal(env.DATABASE_URL, DB_URL);
  assert.equal(env.AUTH_SERVICE_KEY, KEY_A);
  assert.equal(env.MAINTENANCE_AUTH_KEY, KEY_B);
});

test('secrets: the worker never requests the identity secret', async () => {
  const env = { COMMUNITY_DATABASE_SECRET_ID: 'db', COMMUNITY_IDENTITY_SECRET_ID: 'id' };
  const client = secretClient({ db: { DATABASE_URL: DB_URL } });

  await loadRuntimeSecrets({ env, client, identity: false });
  assert.deepEqual(client.calls, ['db']);
  assert.equal(env.AUTH_SERVICE_KEY, undefined);
});

test('secrets: an owner database user is rejected and nothing is applied', async () => {
  const env = { COMMUNITY_DATABASE_SECRET_ID: 'db', COMMUNITY_IDENTITY_SECRET_ID: 'id' };
  const client = secretClient({
    db: { DATABASE_URL: 'postgresql://neondb_owner:pw@db.example.test/neondb' },
    id: { AUTH_SERVICE_KEY: KEY_A }
  });

  await assert.rejects(loadRuntimeSecrets({ env, client }),
    { message: 'Community runtime secrets could not be loaded.' });
  assert.equal(env.DATABASE_URL, undefined);
});

test('secrets: invalid or duplicate service keys are rejected without details', async () => {
  for (const identity of [
    { AUTH_SERVICE_KEY: 'short' },
    { AUTH_SERVICE_KEY: KEY_A, MAINTENANCE_AUTH_KEY: KEY_A }
  ]) {
    const env = { COMMUNITY_DATABASE_SECRET_ID: 'db', COMMUNITY_IDENTITY_SECRET_ID: 'id' };
    const client = secretClient({ db: { DATABASE_URL: DB_URL }, id: identity });
    await assert.rejects(loadRuntimeSecrets({ env, client }), (error) => {
      assert.equal(error.message, 'Community runtime secrets could not be loaded.');
      assert.ok(!error.message.includes(KEY_A));
      return true;
    });
    assert.equal(env.DATABASE_URL, undefined);
  }
});

test('secrets: a missing secret fails initialization', async () => {
  const env = { COMMUNITY_DATABASE_SECRET_ID: 'db', COMMUNITY_IDENTITY_SECRET_ID: 'id' };
  await assert.rejects(loadRuntimeSecrets({ env, client: secretClient({}) }));
});

// ---- SNS

test('events: not configured means no publish and no error', async () => {
  const result = await publishEvent('PAYMENT_RECORDED', {}, { config: {} });
  assert.deepEqual(result, { published: false, reason: 'NOT_CONFIGURED' });
});

test('events: publish sends a typed message attribute', async () => {
  let sent;
  const sns = { async send(command) { sent = command.input; return { MessageId: 'm-1' }; } };
  const result = await publishEvent('PAYMENT_RECORDED', { paymentId: PAYMENT_ID },
    { config: { topicArn: 'arn:topic' }, sns, requestId: 'r-1' });

  assert.deepEqual(result, { published: true, messageId: 'm-1' });
  assert.equal(sent.TopicArn, 'arn:topic');
  assert.equal(sent.MessageAttributes.eventType.StringValue, 'PAYMENT_RECORDED');
  assert.equal(JSON.parse(sent.Message).detail.paymentId, PAYMENT_ID);
});

test('events: a publish failure is reported, never thrown', async () => {
  const sns = { async send() { throw Object.assign(new Error('x'), { name: 'AuthorizationErrorException' }); } };
  const result = await publishEvent('OVERDUE_REMINDER', {}, { config: { topicArn: 'arn:topic' }, sns });
  assert.deepEqual(result, { published: false, reason: 'PUBLISH_FAILED' });
});

test('events: unknown event types are refused', async () => {
  await assert.rejects(publishEvent('SOMETHING_ELSE', {}, { config: { topicArn: 'x' } }));
});

// ---- S3 document store

function fakeS3({ headStatus = 200, failPut = false } = {}) {
  const puts = [];
  return {
    puts,
    store: {
      async send(command) {
        const name = command.constructor.name;
        if (name === 'HeadObjectCommand') {
          if (headStatus === 200) return {};
          throw Object.assign(new Error('head'), {
            name: headStatus === 404 ? 'NotFound' : 'InternalError',
            $metadata: { httpStatusCode: headStatus }
          });
        }
        if (name === 'PutObjectCommand') {
          if (failPut) throw Object.assign(new Error('put'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
          puts.push(command.input);
          return {};
        }
        throw new Error('unexpected ' + name);
      }
    },
    signer: {}
  };
}

const storeConfig = { bucket: 'docs', kmsKeyArn: 'arn:aws:kms:us-east-1:000000000000:key/k' };

test('documents: not configured returns no store', () => {
  assert.equal(createDocumentStore({ config: { bucket: 'docs' } }), null);
});

test('documents: uploads always request SSE-KMS with the community key', async () => {
  const s3 = fakeS3();
  const store = createDocumentStore({ config: storeConfig, ...s3, presign: async () => 'u' });
  await store.put('receipts/a.pdf', Buffer.from('x'), 'application/pdf');
  assert.equal(s3.puts[0].ServerSideEncryption, 'aws:kms');
  assert.equal(s3.puts[0].SSEKMSKeyId, storeConfig.kmsKeyArn);
});

test('documents: 404 means missing, other failures become 503 DOCUMENTS_UNAVAILABLE', async () => {
  const missing = createDocumentStore({ config: storeConfig, ...fakeS3({ headStatus: 404 }) });
  assert.equal(await missing.exists('k'), false);

  const broken = createDocumentStore({ config: storeConfig, ...fakeS3({ headStatus: 500 }) });
  await assert.rejects(broken.exists('k'), { status: 503, code: 'DOCUMENTS_UNAVAILABLE' });

  const denied = createDocumentStore({ config: storeConfig, ...fakeS3({ failPut: true }) });
  await assert.rejects(denied.put('k', 'x', 'text/csv'), { status: 503 });
});

test('documents: download links expire after five minutes', async () => {
  let options;
  const store = createDocumentStore({
    config: storeConfig,
    ...fakeS3(),
    presign: async (client, command, opts) => { options = { command: command.input, ...opts }; return 'https://signed'; }
  });
  const now = new Date('2026-11-28T10:00:00Z');
  const link = await store.downloadLink('statements/2026-11.csv', 'statement-2026-11.csv', now);

  assert.equal(options.expiresIn, 300);
  assert.match(options.command.ResponseContentDisposition, /statement-2026-11\.csv/);
  assert.equal(link.expiresAt, '2026-11-28T10:05:00.000Z');
});

// ---- Receipts

test('pdf: output is a valid single-page PDF with a correct xref offset', () => {
  const pdf = buildTextPdf({ title: 'Receipt (test)', lines: ['Amount: 1 EGP', 'Arabic م is replaced'] }).toString('latin1');
  assert.ok(pdf.startsWith('%PDF-1.4'));
  const startxref = Number(pdf.match(/startxref\n(\d+)/)[1]);
  assert.equal(pdf.slice(startxref, startxref + 4), 'xref');
  assert.ok(pdf.includes('Receipt \\(test\\)'));
  assert.ok(!/[^\x00-\x7f]/.test(pdf));
  assert.equal(formatMinor(150000, 'EGP'), '1,500.00 EGP');
});

function receiptDeps({ exists = false, store = true, invoiceError } = {}) {
  const calls = { put: 0 };
  return {
    calls,
    getInvoice: async () => {
      if (invoiceError) throw invoiceError;
      return {
        id: INVOICE_ID, unitId: UNIT_ID, billingPeriod: '2026-11', currency: 'EGP',
        amountMinor: 150000, dueDate: '2026-11-10',
        payments: [{ id: PAYMENT_ID, amountMinor: 25000, paymentMethod: 'CASH', paymentReference: 'R-1', paidAt: '2026-11-20T10:00:00Z' }]
      };
    },
    documents: () => store ? {
      exists: async () => exists,
      put: async (key, body, type) => { calls.put += 1; calls.key = key; calls.type = type; calls.body = body; },
      downloadLink: async (key, fileName) => ({ url: 'https://signed/' + key, fileName, expiresAt: 'x' })
    } : null
  };
}

const resident = { id: 'u-1', role: 'RESIDENT', unitId: UNIT_ID };

test('receipts: created once in S3, then reused', async () => {
  const deps = receiptDeps();
  const link = await getPaymentReceipt({ user: resident, invoiceId: INVOICE_ID, paymentId: PAYMENT_ID }, deps);
  assert.equal(deps.calls.put, 1);
  assert.equal(deps.calls.key, receiptKey(INVOICE_ID, PAYMENT_ID));
  assert.equal(deps.calls.type, 'application/pdf');
  assert.ok(deps.calls.body.toString('latin1').includes('R-1'));
  assert.equal(link.fileName, `receipt-${PAYMENT_ID}.pdf`);

  const again = receiptDeps({ exists: true });
  await getPaymentReceipt({ user: resident, invoiceId: INVOICE_ID, paymentId: PAYMENT_ID }, again);
  assert.equal(again.calls.put, 0);
});

test('receipts: another unit is refused before S3 is touched', async () => {
  const forbidden = Object.assign(new Error('no'), { status: 403, code: 'FORBIDDEN' });
  const deps = receiptDeps({ invoiceError: forbidden });
  await assert.rejects(
    getPaymentReceipt({ user: resident, invoiceId: INVOICE_ID, paymentId: PAYMENT_ID }, deps),
    { status: 403 }
  );
  assert.equal(deps.calls.put, 0);
});

test('receipts: unknown payment is 404, bad ids are 400, no store is 503', async () => {
  await assert.rejects(
    getPaymentReceipt({ user: resident, invoiceId: INVOICE_ID, paymentId: UNIT_ID }, receiptDeps()),
    { status: 404, code: 'PAYMENT_NOT_FOUND' });
  await assert.rejects(
    getPaymentReceipt({ user: resident, invoiceId: 'nope', paymentId: PAYMENT_ID }, receiptDeps()),
    { status: 400 });
  await assert.rejects(
    getPaymentReceipt({ user: resident, invoiceId: INVOICE_ID, paymentId: PAYMENT_ID }, receiptDeps({ store: false })),
    { status: 503, code: 'DOCUMENTS_UNAVAILABLE' });
});

// ---- Statements

test('statements: scheduled runs close the previous Cairo month', () => {
  assert.equal(resolveClosingPeriod('auto', new Date('2026-12-01T04:00:00Z')), '2026-11');
  assert.equal(resolveClosingPeriod(undefined, new Date('2026-01-15T10:00:00Z')), '2025-12');
  assert.equal(resolveClosingPeriod('2026-10'), '2026-10');
  assert.throws(() => resolveClosingPeriod('2026-13'), { status: 400 });
});

test('statements: CSV cells cannot become spreadsheet formulas', () => {
  assert.equal(toCsv([['=1+1', '-5', 'a,b', 'ok']]), "'=1+1,'-5,\"a,b\",ok\n");
});

test('statements: all pages are written with totals, encrypted object key per month', async () => {
  const pages = [
    { invoices: [{ id: 'i1', unitId: 'u1', billingPeriod: '2026-11', currency: 'EGP', amountMinor: 100, paidAmountMinor: 40, remainingAmountMinor: 60, dueDate: '2026-11-10', status: 'PARTIALLY_PAID', isOverdue: true }], hasMore: true },
    { invoices: [{ id: 'i2', unitId: 'u2', billingPeriod: '2026-11', currency: 'EGP', amountMinor: 100, paidAmountMinor: 100, remainingAmountMinor: 0, dueDate: '2026-11-10', status: 'PAID', isOverdue: false }], hasMore: false }
  ];
  const offsets = [];
  let written;
  const result = await buildStatement({ billingPeriod: '2026-11' }, {
    selectInvoices: async ({ offset }) => { offsets.push(offset); return pages.shift(); },
    documents: () => ({ put: async (key, body, type) => { written = { key, body: body.toString(), type }; } })
  });

  assert.deepEqual(offsets, [0, 100]);
  assert.equal(written.key, 'statements/2026-11.csv');
  assert.match(written.type, /text\/csv/);
  assert.equal(written.body.trim().split('\n').length, 4);
  assert.match(written.body, /TOTAL,,2026-11,,200,140,60/);
  assert.deepEqual(
    { count: result.invoiceCount, remaining: result.remainingAmountMinor },
    { count: 2, remaining: 60 }
  );
});

test('statements: a link for a month without a statement is 404', async () => {
  await assert.rejects(
    getStatementLink({ billingPeriod: '2026-11' }, { documents: () => ({ exists: async () => false }) }),
    { status: 404, code: 'STATEMENT_NOT_FOUND' }
  );
});

test('statements: the summary reports whether next month was generated', async () => {
  const seen = [];
  const summary = await summarizePeriod(
    { billingPeriod: 'auto', now: new Date('2026-12-01T05:00:00Z') },
    { summarizeBillingPeriod: async (periodStart) => { seen.push(periodStart); return { invoiceCount: seen.length === 1 ? 7 : 0 }; } }
  );

  assert.deepEqual(seen, ['2026-11-01', '2026-12-01']);
  assert.equal(summary.billingPeriod, '2026-11');
  assert.equal(summary.invoiceCount, 7);
  assert.equal(summary.nextBillingPeriod, '2026-12');
  assert.equal(summary.nextPeriodInvoiceCount, 0);
});
