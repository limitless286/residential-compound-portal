import { randomUUID } from 'node:crypto';
import { loadRuntimeSecrets } from '../config/loadRuntimeSecrets.js';

// The worker only needs the database secret; its role cannot read the
// identity secret. Modules that read configuration on import are loaded
// after the secret is applied.
await loadRuntimeSecrets({ identity: false });

const { getDatabase } = await import('../config/database.js');
const { selectOverdueInvoices } = await import('../repositories/invoiceRepository.js');
const { buildStatement, summarizePeriod } = await import('../services/statementService.js');
const { publishEvent } = await import('../clients/eventPublisher.js');
const { logAction } = await import('../utils/logger.js');

const ACTIONS = {
  // Step Functions: totals for the closing month and whether invoices for
  // the following month exist yet.
  async summarizePeriod(event) {
    return summarizePeriod({ billingPeriod: event.input?.billingPeriod });
  },

  // Step Functions: CSV statement for the closing month in S3.
  async buildStatement(event, requestId) {
    return buildStatement({ billingPeriod: event.billingPeriod, requestId });
  },

  // EventBridge Scheduler (daily): one summary notification, no per-unit
  // details beyond identifiers.
  async overdueReminder(event, requestId) {
    const overdue = await selectOverdueInvoices(getDatabase(), { limit: 20, offset: 0 });

    if (overdue.overdueCount === 0) {
      return { overdueCount: 0, published: false };
    }

    const result = await publishEvent('OVERDUE_REMINDER', {
      overdueCount: overdue.overdueCount,
      totalRemainingMinor: overdue.totalRemainingMinor,
      oldestDueDates: overdue.invoices.slice(0, 5).map((invoice) => ({
        invoiceId: invoice.id,
        unitId: invoice.unitId,
        dueDate: invoice.dueDate,
        remainingAmountMinor: invoice.remainingAmountMinor
      }))
    }, { requestId });

    return {
      overdueCount: overdue.overdueCount,
      totalRemainingMinor: overdue.totalRemainingMinor,
      published: result.published
    };
  }
};

export async function handler(event, context) {
  context.callbackWaitsForEmptyEventLoop = false;
  const requestId = context.awsRequestId || randomUUID();
  const action = event?.action;

  if (!Object.hasOwn(ACTIONS, action)) {
    logAction({ requestId, action: 'BILLING_WORKER', outcome: 'REJECTED', level: 'warn' });
    throw new Error('Unknown worker action.');
  }

  try {
    const result = await ACTIONS[action](event, requestId);
    logAction({ requestId, action: 'BILLING_WORKER', outcome: 'SUCCEEDED', workerAction: action });
    return result;
  } catch (error) {
    // Error names and codes only; Step Functions retries and catches these.
    logAction({
      requestId,
      action: 'BILLING_WORKER',
      outcome: 'FAILED',
      level: 'warn',
      workerAction: action,
      code: error.code || error.name || 'UNKNOWN'
    });

    const failure = new Error(error.status && error.status < 500
      ? error.message
      : 'Billing worker failed.');
    failure.name = error.code || 'BillingWorkerError';
    throw failure;
  }
}
