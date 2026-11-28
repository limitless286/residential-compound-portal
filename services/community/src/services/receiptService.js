import { createDocumentStore, requireDocumentStore } from '../clients/documentStore.js';
import { getInvoice } from './invoiceQueryService.js';
import { httpError } from '../utils/httpError.js';
import { logAction } from '../utils/logger.js';
import { buildTextPdf, formatMinor } from '../utils/receiptPdf.js';
import { requireUuid } from '../utils/validation.js';

const defaultDeps = {
  getInvoice,
  documents: () => createDocumentStore()
};

export function receiptKey(invoiceId, paymentId) {
  return `receipts/${invoiceId}/${paymentId}.pdf`;
}

export function buildReceipt(invoice, payment) {
  return buildTextPdf({
    title: 'Payment receipt',
    lines: [
      'Residential Compound Portal - service fees',
      '',
      'Receipt number:   ' + payment.id,
      'Payment date:     ' + new Date(payment.paidAt).toISOString().slice(0, 10),
      'Amount paid:      ' + formatMinor(payment.amountMinor, invoice.currency),
      'Payment method:   ' + (payment.paymentMethod === 'BANK_TRANSFER' ? 'Bank transfer' : 'Cash'),
      'Reference:        ' + payment.paymentReference,
      '',
      'Invoice:          ' + invoice.id,
      'Unit:             ' + invoice.unitId,
      'Billing month:    ' + invoice.billingPeriod,
      'Invoice amount:   ' + formatMinor(invoice.amountMinor, invoice.currency),
      'Due date:         ' + invoice.dueDate
    ]
  });
}

// Returns a short-lived download link for a payment receipt. Ownership is
// checked by getInvoice: residents only reach invoices of their own unit.
// The PDF is created once in S3 (KMS-encrypted) and reused afterwards.
export async function getPaymentReceipt(
  { user, invoiceId, paymentId, requestId },
  deps = defaultDeps
) {
  const invoiceUuid = requireUuid(invoiceId, 'invoiceId');
  const paymentUuid = requireUuid(paymentId, 'paymentId');

  const invoice = await deps.getInvoice({ user, invoiceId: invoiceUuid });
  const payment = invoice.payments.find(
    (item) => item.id.toLowerCase() === paymentUuid.toLowerCase()
  );

  if (!payment) {
    throw httpError(404, 'PAYMENT_NOT_FOUND', 'Payment not found.');
  }

  const store = requireDocumentStore(deps.documents());
  const key = receiptKey(invoice.id, payment.id);
  let created = false;

  if (!(await store.exists(key))) {
    await store.put(key, buildReceipt(invoice, payment), 'application/pdf');
    created = true;
  }

  const link = await store.downloadLink(key, `receipt-${payment.id}.pdf`);

  logAction({
    requestId,
    action: 'RECEIPT_LINK',
    outcome: 'SUCCEEDED',
    userId: user.id,
    invoiceId: invoice.id,
    paymentId: payment.id,
    created
  });

  return link;
}
