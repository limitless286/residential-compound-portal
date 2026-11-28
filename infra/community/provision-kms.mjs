// Customer-managed KMS key for community data: S3 documents, the SNS
// topic and the runtime secrets. The key policy delegates to IAM (the
// standard account-root statement); each role's inline policy then grants
// only the key operations it needs.
import { ACCOUNT, NAMES, aws, pass, privateFile, saveResources } from './lib/floci.mjs';

const keyPolicy = {
  Version: '2012-10-17',
  Statement: [{
    Sid: 'EnableIamPolicies',
    Effect: 'Allow',
    Principal: { AWS: `arn:aws:iam::${ACCOUNT}:root` },
    Action: 'kms:*',
    Resource: '*'
  }]
};

const aliases = aws(['kms', 'list-aliases']).Aliases || [];
let keyId = aliases.find((alias) => alias.AliasName === NAMES.kmsAlias)?.TargetKeyId;

if (!keyId) {
  const policy = privateFile('community-kms-policy.json', keyPolicy);
  const created = aws([
    'kms', 'create-key',
    '--description', 'Community documents, events and runtime secrets',
    '--key-usage', 'ENCRYPT_DECRYPT',
    '--key-spec', 'SYMMETRIC_DEFAULT',
    '--policy', policy.uri,
    '--tags', 'TagKey=service,TagValue=community'
  ]);
  keyId = created.KeyMetadata.KeyId;
  aws(['kms', 'create-alias', '--alias-name', NAMES.kmsAlias, '--target-key-id', keyId]);
}

const metadata = aws(['kms', 'describe-key', '--key-id', keyId]).KeyMetadata;

if (metadata.KeyState !== 'Enabled' || metadata.KeyUsage !== 'ENCRYPT_DECRYPT') {
  throw new Error('The community KMS key is not an enabled encryption key.');
}

aws(['kms', 'enable-key-rotation', '--key-id', keyId], { json: false });
const rotation = aws(['kms', 'get-key-rotation-status', '--key-id', keyId]);

saveResources({ kmsKeyId: keyId, kmsKeyArn: metadata.Arn });
pass(`KMS key ${NAMES.kmsAlias} ready (rotation ${rotation.KeyRotationEnabled ? 'on' : 'off'}).`);
