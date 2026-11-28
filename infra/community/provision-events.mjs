// SNS topic for community events (payments, invoices, announcements,
// statements, overdue reminders). Encrypted with the community KMS key.
// The topic policy allows only the community roles to publish.
import { ACCOUNT, ARNS, NAMES, aws, pass, privateFile, requireResource, saveResources } from './lib/floci.mjs';

const kmsKeyArn = requireResource('kmsKeyArn');

const topicArn = aws([
  'sns', 'create-topic',
  '--name', NAMES.topic,
  '--attributes', `KmsMasterKeyId=${kmsKeyArn}`,
  '--tags', 'Key=service,Value=community'
]).TopicArn;

if (topicArn !== ARNS.topic()) {
  throw new Error('Unexpected topic ARN.');
}

aws(['sns', 'set-topic-attributes', '--topic-arn', topicArn,
  '--attribute-name', 'KmsMasterKeyId', '--attribute-value', kmsKeyArn], { json: false });

const policy = {
  Version: '2012-10-17',
  Statement: [{
    Sid: 'CommunityPublishersOnly',
    Effect: 'Allow',
    Principal: {
      AWS: [NAMES.apiRole, NAMES.workerRole, NAMES.workflowRole].map(ARNS.role)
    },
    Action: 'sns:Publish',
    Resource: topicArn
  }, {
    Sid: 'OwnerManagesTopic',
    Effect: 'Allow',
    Principal: { AWS: `arn:aws:iam::${ACCOUNT}:root` },
    Action: [
      'sns:GetTopicAttributes', 'sns:SetTopicAttributes', 'sns:Subscribe',
      'sns:ListSubscriptionsByTopic', 'sns:DeleteTopic'
    ],
    Resource: topicArn
  }]
};

aws(['sns', 'set-topic-attributes', '--topic-arn', topicArn,
  '--attribute-name', 'Policy',
  '--attribute-value', JSON.stringify(policy)], { json: false });

const attributes = aws(['sns', 'get-topic-attributes', '--topic-arn', topicArn]).Attributes;

if (attributes.KmsMasterKeyId !== kmsKeyArn) {
  throw new Error('The topic is not encrypted with the community key.');
}

privateFile('community-topic-policy.json', policy);
saveResources({ eventsTopicArn: topicArn });
pass(`SNS topic ${NAMES.topic} ready (KMS-encrypted, community publishers only).`);
