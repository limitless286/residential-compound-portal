// Builds the Lambda environments for the community API and billing worker.
// They contain only references and non-secret settings: credentials stay
// in Secrets Manager (see provision-secrets.mjs). The files are written to
// .deployment/ (ignored by Git).
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  NAMES,
  deploymentDirectory,
  ensureIgnored,
  pass,
  privateFile,
  requireResource
} from './lib/floci.mjs';

ensureIgnored('.deployment/community-environment.json');

// Identity is reached through the maintenance API Gateway on this Floci,
// at an address the Lambda container can resolve (not 127.0.0.1).
const apiIdPath = resolve(deploymentDirectory, 'maintenance-api-id.txt');

if (!existsSync(apiIdPath)) {
  throw new Error('Maintenance API ID not found. Run infra/maintenance/configure-gateway.mjs first.');
}

const maintenanceApiId = readFileSync(apiIdPath, 'utf8').trim();

if (!/^[a-z0-9]{6,20}$/.test(maintenanceApiId)) {
  throw new Error('Unexpected maintenance API ID.');
}

const lambdaFlociUrl = (process.env.FLOCI_LAMBDA_ENDPOINT || 'http://floci:4566').replace(/\/+$/, '');
const browserFlociUrl = (process.env.FLOCI_PUBLIC_ENDPOINT || 'http://127.0.0.1:4566').replace(/\/+$/, '');

const shared = {
  NODE_ENV: 'production',
  COMMUNITY_DATABASE_SECRET_ID: NAMES.databaseSecret,
  COMMUNITY_AWS_ENDPOINT_URL: lambdaFlociUrl,
  DOCUMENTS_BUCKET: requireResource('documentsBucket'),
  DOCUMENTS_KMS_KEY_ARN: requireResource('kmsKeyArn'),
  EVENTS_TOPIC_ARN: requireResource('eventsTopicArn')
};

// Checked here so a missing secret is caught before deployment.
requireResource('databaseSecretArn');
requireResource('identitySecretArn');

const api = {
  ...shared,
  SERVICE_NAME: 'community',
  IDENTITY_BASE_URL: `${lambdaFlociUrl}/restapis/${maintenanceApiId}/dev/_user_request_`,
  COMMUNITY_IDENTITY_SECRET_ID: NAMES.identitySecret,
  // Download links are opened by the browser, so they are signed for an
  // address the browser can reach.
  S3_PUBLIC_ENDPOINT_URL: browserFlociUrl
};

for (const [fileName, variables] of [
  ['community-environment.json', api],
  ['community-worker-environment.json', shared]
]) {
  const text = JSON.stringify({ Variables: variables }, null, 2);

  if (Buffer.byteLength(text, 'utf8') > 4096) {
    throw new Error('Lambda environment exceeds the supported size.');
  }

  if (/postgres(ql)?:\/\//i.test(text) || /[a-f0-9]{64}/.test(text)) {
    throw new Error('A credential reached the Lambda environment. Deployment stopped.');
  }

  privateFile(fileName, text);
}

pass('Lambda environments prepared (secret references only).');
console.log('Identity via maintenance API:', maintenanceApiId);
