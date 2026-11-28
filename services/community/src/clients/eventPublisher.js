import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { logAction } from '../utils/logger.js';

export const EVENT_TYPES = [
  'PAYMENT_RECORDED',
  'INVOICES_GENERATED',
  'ANNOUNCEMENT_PUBLISHED',
  'OVERDUE_REMINDER',
  'STATEMENT_BUILT'
];

let client = null;

function readConfig(env = process.env) {
  return {
    topicArn: env.EVENTS_TOPIC_ARN,
    region: env.AWS_REGION || 'us-east-1',
    endpoint: env.COMMUNITY_AWS_ENDPOINT_URL || undefined
  };
}

// Publishes a community event to SNS. Notifications are best-effort: the
// database change has already been committed, so a publish failure is
// logged and never turns a successful request into an error. Messages
// carry identifiers and amounts only, never names or contact details.
export async function publishEvent(
  type,
  detail,
  { requestId, config = readConfig(), sns } = {}
) {
  if (!EVENT_TYPES.includes(type)) {
    throw new Error('Unknown event type.');
  }

  if (!config.topicArn) {
    return { published: false, reason: 'NOT_CONFIGURED' };
  }

  const sender = sns || (client ??= new SNSClient({
    region: config.region,
    endpoint: config.endpoint,
    maxAttempts: 2
  }));

  try {
    const result = await sender.send(
      new PublishCommand({
        TopicArn: config.topicArn,
        Subject: 'Community ' + type.toLowerCase().replaceAll('_', ' '),
        Message: JSON.stringify({
          type,
          occurredAt: new Date().toISOString(),
          requestId,
          detail
        }),
        MessageAttributes: {
          eventType: { DataType: 'String', StringValue: type }
        }
      }),
      { abortSignal: AbortSignal.timeout(3000) }
    );

    logAction({
      requestId,
      action: 'EVENT_PUBLISH',
      outcome: 'SUCCEEDED',
      eventType: type,
      messageId: result.MessageId
    });

    return { published: true, messageId: result.MessageId };
  } catch (error) {
    logAction({
      requestId,
      action: 'EVENT_PUBLISH',
      outcome: 'FAILED',
      level: 'warn',
      eventType: type,
      code: error?.name || 'UNKNOWN'
    });

    return { published: false, reason: 'PUBLISH_FAILED' };
  }
}
