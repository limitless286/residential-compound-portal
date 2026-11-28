import { generateInvoices } from '../services/invoiceGenerationService.js';
import { getInvoice, listInvoices } from '../services/invoiceQueryService.js';
import { getPaymentReceipt } from '../services/receiptService.js';
import { buildStatement, getStatementLink } from '../services/statementService.js';
import { publishEvent } from '../clients/eventPublisher.js';
import { requireBody, requireIdempotencyKey } from '../utils/validation.js';

export async function createInvoiceGeneration(req, res) {
  const idempotencyKey = requireIdempotencyKey(req);

  const result = await generateInvoices({
    user: req.auth.user,
    // Forwarded to identity for this request only; never stored.
    authorization: req.get('Authorization'),
    idempotencyKey,
    body: req.body,
    requestId: req.requestId
  });

  if (result.replayed) {
    res.setHeader('Idempotent-Replayed', 'true');
  } else if (result.data.createdCount > 0) {
    await publishEvent('INVOICES_GENERATED', {
      billingPeriod: result.data.billingPeriod,
      createdCount: result.data.createdCount,
      skippedCount: result.data.skippedCount,
      dueDate: result.data.dueDate
    }, { requestId: req.requestId });
  }

  res.status(result.status).json({
    data: result.data,
    requestId: req.requestId
  });
}

export async function readPaymentReceipt(req, res) {
  const data = await getPaymentReceipt({
    user: req.auth.user,
    invoiceId: req.params.id,
    paymentId: req.params.paymentId,
    requestId: req.requestId
  });

  res.status(200).json({ data, requestId: req.requestId });
}

export async function createStatement(req, res) {
  requireBody(req.body, ['billingPeriod']);

  const data = await buildStatement({
    billingPeriod: req.body.billingPeriod,
    requestId: req.requestId
  });

  await publishEvent('STATEMENT_BUILT', {
    billingPeriod: data.billingPeriod,
    invoiceCount: data.invoiceCount,
    remainingAmountMinor: data.remainingAmountMinor
  }, { requestId: req.requestId });

  res.status(201).json({ data, requestId: req.requestId });
}

export async function readStatement(req, res) {
  const data = await getStatementLink({ billingPeriod: req.params.billingPeriod });
  res.status(200).json({ data, requestId: req.requestId });
}

export async function readInvoices(req, res) {
  const data = await listInvoices({ user: req.auth.user, query: req.query });
  res.status(200).json({ data, requestId: req.requestId });
}

export async function readInvoice(req, res) {
  const data = await getInvoice({
    user: req.auth.user,
    invoiceId: req.params.id
  });

  res.status(200).json({ data, requestId: req.requestId });
}
