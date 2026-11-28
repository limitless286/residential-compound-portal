import { recordPayment } from '../services/paymentService.js';
import { listOverdueInvoices } from '../services/invoiceQueryService.js';
import { publishEvent } from '../clients/eventPublisher.js';
import { requireIdempotencyKey } from '../utils/validation.js';

export async function createPayment(req, res) {
  const idempotencyKey = requireIdempotencyKey(req);

  const result = await recordPayment({
    user: req.auth.user,
    idempotencyKey,
    body: req.body,
    requestId: req.requestId
  });

  if (result.replayed) {
    res.setHeader('Idempotent-Replayed', 'true');
  } else {
    const { payment, invoice } = result.data;

    // Awaited before responding: no work continues after the response.
    await publishEvent('PAYMENT_RECORDED', {
      paymentId: payment.id,
      invoiceId: invoice.id,
      unitId: invoice.unitId,
      billingPeriod: invoice.billingPeriod,
      amountMinor: payment.amountMinor,
      remainingAmountMinor: invoice.remainingAmountMinor,
      invoiceStatus: invoice.status
    }, { requestId: req.requestId });
  }

  res.status(result.status).json({
    data: result.data,
    requestId: req.requestId
  });
}

export async function readOverdueInvoices(req, res) {
  const data = await listOverdueInvoices({ query: req.query });
  res.status(200).json({ data, requestId: req.requestId });
}
