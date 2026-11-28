import { getDatabase } from '../config/database.js';
import { createDocumentStore, requireDocumentStore } from '../clients/documentStore.js';
import {
  selectInvoices,
  summarizeBillingPeriod
} from '../repositories/invoiceRepository.js';
import { httpError } from '../utils/httpError.js';
import { logAction } from '../utils/logger.js';
import { parseBillingPeriod } from '../utils/validation.js';
import { addMonths, cairoBillingPeriod } from './invoiceGenerationService.js';

const PAGE_SIZE = 100;
const MAX_INVOICES = 20000;

const defaultDeps = {
  selectInvoices: (filters) => selectInvoices(getDatabase(), filters),
  summarizeBillingPeriod: (periodStart) =>
    summarizeBillingPeriod(getDatabase(), periodStart),
  documents: () => createDocumentStore()
};

export function statementKey(billingPeriod) {
  return `statements/${billingPeriod}.csv`;
}

// Scheduled runs close the previous month (Africa/Cairo); manual runs may
// pass an explicit period.
export function resolveClosingPeriod(value, now = new Date()) {
  if (value === undefined || value === null || value === 'auto') {
    return addMonths(cairoBillingPeriod(now), -1);
  }

  return parseBillingPeriod(value).billingPeriod;
}

// Every value is an identifier, number, date or fixed status. Cells are
// still guarded so a spreadsheet never evaluates one as a formula.
function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  const guarded = /^[=+\-@\t\r]/.test(text) ? "'" + text : text;
  return /[",\n]/.test(guarded) ? `"${guarded.replace(/"/g, '""')}"` : guarded;
}

export function toCsv(rows) {
  return rows.map((row) => row.map(csvCell).join(',')).join('\n') + '\n';
}

export async function summarizePeriod({ billingPeriod, now = new Date() }, deps = defaultDeps) {
  const period = resolveClosingPeriod(billingPeriod, now);
  const nextPeriod = addMonths(period, 1);

  const summary = await deps.summarizeBillingPeriod(
    parseBillingPeriod(period).periodStart
  );
  const next = await deps.summarizeBillingPeriod(
    parseBillingPeriod(nextPeriod).periodStart
  );

  return {
    billingPeriod: period,
    ...summary,
    nextBillingPeriod: nextPeriod,
    nextPeriodInvoiceCount: next.invoiceCount
  };
}

// Writes a CSV statement for one billing period to S3, encrypted with the
// community KMS key. Rebuilding replaces the current object; the bucket
// keeps earlier versions.
export async function buildStatement({ billingPeriod, requestId }, deps = defaultDeps) {
  const { billingPeriod: period, periodStart } = parseBillingPeriod(billingPeriod);
  const store = requireDocumentStore(deps.documents());

  const rows = [[
    'invoiceId', 'unitId', 'billingPeriod', 'currency', 'amountMinor',
    'paidAmountMinor', 'remainingAmountMinor', 'dueDate', 'status', 'isOverdue'
  ]];
  let offset = 0;
  let totals = { amount: 0, paid: 0, remaining: 0 };

  for (;;) {
    const { invoices, hasMore } = await deps.selectInvoices({
      periodStart,
      limit: PAGE_SIZE,
      offset
    });

    for (const invoice of invoices) {
      rows.push([
        invoice.id, invoice.unitId, invoice.billingPeriod, invoice.currency,
        invoice.amountMinor, invoice.paidAmountMinor, invoice.remainingAmountMinor,
        invoice.dueDate, invoice.status, invoice.isOverdue
      ]);
      totals.amount += invoice.amountMinor;
      totals.paid += invoice.paidAmountMinor;
      totals.remaining += invoice.remainingAmountMinor;
    }

    if (!hasMore) {
      break;
    }

    offset += PAGE_SIZE;

    if (offset >= MAX_INVOICES) {
      throw httpError(409, 'STATEMENT_TOO_LARGE', 'Too many invoices for one statement.');
    }
  }

  rows.push(['TOTAL', '', period, '', totals.amount, totals.paid, totals.remaining, '', '', '']);

  const key = statementKey(period);
  await store.put(key, Buffer.from(toCsv(rows), 'utf8'), 'text/csv; charset=utf-8');

  const result = {
    billingPeriod: period,
    invoiceCount: rows.length - 2,
    amountMinor: totals.amount,
    paidAmountMinor: totals.paid,
    remainingAmountMinor: totals.remaining,
    key
  };

  logAction({
    requestId,
    action: 'STATEMENT_BUILD',
    outcome: 'SUCCEEDED',
    billingPeriod: period,
    invoiceCount: result.invoiceCount
  });

  return result;
}

export async function getStatementLink({ billingPeriod }, deps = defaultDeps) {
  const { billingPeriod: period } = parseBillingPeriod(billingPeriod);
  const store = requireDocumentStore(deps.documents());
  const key = statementKey(period);

  if (!(await store.exists(key))) {
    throw httpError(
      404,
      'STATEMENT_NOT_FOUND',
      'No statement has been built for this month yet.'
    );
  }

  return store.downloadLink(key, `statement-${period}.csv`);
}
