// Stores the community runtime credentials in Secrets Manager, encrypted
// with the community KMS key, as two secrets so each Lambda reads only
// what it needs:
//   compound/community/database  DATABASE_URL (API and billing worker)
//   compound/community/identity  AUTH_SERVICE_KEY, optional MAINTENANCE_AUTH_KEY (API only)
// Values come from services/community/.env. They are written to a private
// temporary file for the CLI, deleted right after, and never printed.
import { readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import {
  NAMES,
  aws,
  ensureIgnored,
  pass,
  privateFile,
  projectRoot,
  requireResource,
  saveResources
} from './lib/floci.mjs';

const SERVICE_KEY = /^[a-f0-9]{64}$/;
const kmsKeyArn = requireResource('kmsKeyArn');
ensureIgnored('.deployment/community-secret-value.json');

const local = parseEnv(readFileSync(resolve(projectRoot, 'services/community/.env'), 'utf8'));
const databaseUrl = local.DATABASE_URL?.trim();
const authServiceKey = local.AUTH_SERVICE_KEY?.trim();

if (!databaseUrl || !authServiceKey) {
  throw new Error('services/community/.env needs DATABASE_URL and AUTH_SERVICE_KEY.');
}

// Runtime must use the restricted community role, never an owner account.
if (decodeURIComponent(new URL(databaseUrl).username) !== 'community_app') {
  throw new Error('DATABASE_URL must use the restricted community_app role.');
}

if (!SERVICE_KEY.test(authServiceKey)) {
  throw new Error('Invalid service key configuration: AUTH_SERVICE_KEY');
}

const identity = { AUTH_SERVICE_KEY: authServiceKey };

// Optional until the key is coordinated with maintenance. Without it the
// internal draft endpoint fails closed with 503.
const maintenanceKey = local.MAINTENANCE_AUTH_KEY?.trim();

if (maintenanceKey && !maintenanceKey.startsWith('YOUR_')) {
  if (!SERVICE_KEY.test(maintenanceKey) || maintenanceKey === authServiceKey) {
    throw new Error('Invalid service key configuration: MAINTENANCE_AUTH_KEY');
  }
  identity.MAINTENANCE_AUTH_KEY = maintenanceKey;
}

function storeSecret(name, description, value) {
  const file = privateFile('community-secret-value.json', value);

  try {
    const current = aws(['secretsmanager', 'describe-secret', '--secret-id', name],
      { allowMissing: true });

    if (!current) {
      aws(['secretsmanager', 'create-secret', '--name', name,
        '--description', description, '--kms-key-id', kmsKeyArn,
        '--secret-string', file.uri,
        '--tags', 'Key=service,Value=community']);
    } else {
      aws(['secretsmanager', 'update-secret', '--secret-id', name,
        '--description', description, '--kms-key-id', kmsKeyArn,
        '--secret-string', file.uri]);
    }
  } finally {
    rmSync(file.path, { force: true });
  }

  const described = aws(['secretsmanager', 'describe-secret', '--secret-id', name]);

  if (described.KmsKeyId !== kmsKeyArn && !kmsKeyArn.endsWith(described.KmsKeyId)) {
    throw new Error(`Secret ${name} is not encrypted with the community key.`);
  }

  return described.ARN;
}

const databaseSecretArn = storeSecret(NAMES.databaseSecret,
  'Community database connection (community_app)', { DATABASE_URL: databaseUrl });
const identitySecretArn = storeSecret(NAMES.identitySecret,
  'Community identity service keys', identity);

saveResources({ databaseSecretArn, identitySecretArn });
pass('runtime secrets stored in Secrets Manager with the community KMS key.');
console.log('Internal draft key:', identity.MAINTENANCE_AUTH_KEY ? 'configured' : 'not configured (503)');
