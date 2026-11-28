// Private S3 bucket for payment receipts and monthly statements.
// Public access is blocked, every object is encrypted with the community
// KMS key, uploads without SSE-KMS are refused, and versioning keeps
// earlier statements when a month is rebuilt.
import { NAMES, ARNS, aws, pass, privateFile, requireResource, saveResources } from './lib/floci.mjs';

const kmsKeyArn = requireResource('kmsKeyArn');
const bucket = NAMES.bucket;

const exists = aws(['s3api', 'head-bucket', '--bucket', bucket], { allowMissing: true, json: false });

if (exists === null) {
  aws(['s3api', 'create-bucket', '--bucket', bucket]);
}

aws(['s3api', 'put-public-access-block', '--bucket', bucket,
  '--public-access-block-configuration',
  'BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true'],
{ json: false });

const encryption = privateFile('community-bucket-encryption.json', {
  Rules: [{
    ApplyServerSideEncryptionByDefault: {
      SSEAlgorithm: 'aws:kms',
      KMSMasterKeyID: kmsKeyArn
    },
    BucketKeyEnabled: true
  }]
});
aws(['s3api', 'put-bucket-encryption', '--bucket', bucket,
  '--server-side-encryption-configuration', encryption.uri], { json: false });

aws(['s3api', 'put-bucket-versioning', '--bucket', bucket,
  '--versioning-configuration', 'Status=Enabled'], { json: false });

const bucketPolicy = privateFile('community-bucket-policy.json', {
  Version: '2012-10-17',
  Statement: [{
    Sid: 'DenyUploadsWithoutCommunityKms',
    Effect: 'Deny',
    Principal: '*',
    Action: 's3:PutObject',
    Resource: `${ARNS.bucket()}/*`,
    Condition: {
      StringNotEquals: { 's3:x-amz-server-side-encryption': 'aws:kms' }
    }
  }]
});
aws(['s3api', 'put-bucket-policy', '--bucket', bucket, '--policy', bucketPolicy.uri],
  { json: false });

const applied = aws(['s3api', 'get-bucket-encryption', '--bucket', bucket]);
const rule = applied.ServerSideEncryptionConfiguration.Rules[0].ApplyServerSideEncryptionByDefault;

if (rule.SSEAlgorithm !== 'aws:kms') {
  throw new Error('Bucket default encryption is not SSE-KMS.');
}

saveResources({ documentsBucket: bucket });
pass(`S3 bucket ${bucket} ready (private, SSE-KMS, versioned).`);
