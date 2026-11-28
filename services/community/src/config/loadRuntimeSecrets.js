import {
  GetSecretValueCommand,
  SecretsManagerClient
} from '@aws-sdk/client-secrets-manager';

const SERVICE_KEY_PATTERN = /^[a-f0-9]{64}$/;

async function readSecret(client, secretId) {
  const result = await client.send(
    new GetSecretValueCommand({ SecretId: secretId }),
    { abortSignal: AbortSignal.timeout(10000) }
  );
  const values = JSON.parse(result.SecretString);

  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    throw new Error('Invalid secret.');
  }

  return values;
}

function validateDatabase(values) {
  const databaseUrl = new URL(values.DATABASE_URL);

  // Runtime must use the restricted community role, never an owner account.
  if (!['postgres:', 'postgresql:'].includes(databaseUrl.protocol) ||
      decodeURIComponent(databaseUrl.username) !== 'community_app' ||
      !databaseUrl.password) {
    throw new Error('Invalid database configuration.');
  }

  return { DATABASE_URL: values.DATABASE_URL };
}

function validateIdentity(values) {
  if (!SERVICE_KEY_PATTERN.test(values.AUTH_SERVICE_KEY ?? '')) {
    throw new Error('Invalid identity configuration.');
  }

  const applied = { AUTH_SERVICE_KEY: values.AUTH_SERVICE_KEY };

  // Optional until it is coordinated with maintenance. Without it the
  // internal draft endpoint fails closed with 503.
  if (values.MAINTENANCE_AUTH_KEY !== undefined) {
    if (!SERVICE_KEY_PATTERN.test(values.MAINTENANCE_AUTH_KEY) ||
        values.MAINTENANCE_AUTH_KEY === values.AUTH_SERVICE_KEY) {
      throw new Error('Invalid identity configuration.');
    }

    applied.MAINTENANCE_AUTH_KEY = values.MAINTENANCE_AUTH_KEY;
  }

  return applied;
}

// Loads the community runtime secrets from Secrets Manager into the
// environment before the application modules are imported. Each Lambda
// reads only the secrets its role allows: the API reads database and
// identity, the billing worker reads the database secret only.
// Local Express development keeps using its private .env.
export async function loadRuntimeSecrets({
  env = process.env,
  client,
  identity = true
} = {}) {
  if (!env.COMMUNITY_DATABASE_SECRET_ID) {
    return false;
  }

  const secretClient = client || new SecretsManagerClient({
    region: env.AWS_REGION,
    endpoint: env.COMMUNITY_AWS_ENDPOINT_URL || undefined,
    maxAttempts: 2
  });

  let applied;

  try {
    applied = validateDatabase(
      await readSecret(secretClient, env.COMMUNITY_DATABASE_SECRET_ID)
    );

    if (identity) {
      if (!env.COMMUNITY_IDENTITY_SECRET_ID) {
        throw new Error('Identity secret is not configured.');
      }

      Object.assign(applied, validateIdentity(
        await readSecret(secretClient, env.COMMUNITY_IDENTITY_SECRET_ID)
      ));
    }
  } catch {
    // Fail initialization without printing secret contents or SDK errors.
    throw new Error('Community runtime secrets could not be loaded.');
  }

  // Apply only after every value has been validated.
  Object.assign(env, applied);

  console.log(JSON.stringify({
    timestamp: new Date().toISOString(),
    service: 'community',
    action: 'RUNTIME_SECRET_LOAD',
    outcome: 'SUCCEEDED',
    secrets: identity ? ['database', 'identity'] : ['database']
  }));

  return true;
}
