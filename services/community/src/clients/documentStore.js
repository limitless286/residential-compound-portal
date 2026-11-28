import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { httpError } from '../utils/httpError.js';
import { logAction } from '../utils/logger.js';

export const DOWNLOAD_LINK_SECONDS = 300;

function readConfig(env = process.env) {
  return {
    bucket: env.DOCUMENTS_BUCKET,
    kmsKeyArn: env.DOCUMENTS_KMS_KEY_ARN,
    region: env.AWS_REGION || 'us-east-1',
    endpoint: env.COMMUNITY_AWS_ENDPOINT_URL || undefined,
    // Presigned links are opened by the browser, so they are signed for the
    // address the browser can reach (on Floci: 127.0.0.1, not floci).
    publicEndpoint: env.S3_PUBLIC_ENDPOINT_URL || env.COMMUNITY_AWS_ENDPOINT_URL || undefined
  };
}

let clients = null;

function getClients(config) {
  if (!clients) {
    const base = { region: config.region, forcePathStyle: true, maxAttempts: 2 };
    clients = {
      store: new S3Client({ ...base, endpoint: config.endpoint }),
      signer: new S3Client({ ...base, endpoint: config.publicEndpoint })
    };
  }

  return clients;
}

function unavailable() {
  return httpError(
    503,
    'DOCUMENTS_UNAVAILABLE',
    'Documents are temporarily unavailable.'
  );
}

export function documentsConfigured(env = process.env) {
  const config = readConfig(env);
  return Boolean(config.bucket && config.kmsKeyArn);
}

export function createDocumentStore({
  config = readConfig(),
  store,
  signer,
  presign = getSignedUrl
} = {}) {
  if (!config.bucket || !config.kmsKeyArn) {
    return null;
  }

  const s3 = store && signer
    ? { store, signer }
    : getClients(config);

  async function call(operation, key, run) {
    try {
      return await run();
    } catch (error) {
      if (error?.status && error.status < 500) {
        throw error;
      }

      logAction({
        action: 'DOCUMENT_' + operation,
        outcome: 'FAILED',
        level: 'warn',
        key,
        code: error?.name || 'UNKNOWN'
      });
      throw unavailable();
    }
  }

  return {
    async exists(key) {
      return call('HEAD', key, async () => {
        try {
          await s3.store.send(
            new HeadObjectCommand({ Bucket: config.bucket, Key: key }),
            { abortSignal: AbortSignal.timeout(5000) }
          );
          return true;
        } catch (error) {
          if (error?.$metadata?.httpStatusCode === 404 || error?.name === 'NotFound') {
            return false;
          }
          throw error;
        }
      });
    },

    // Every object is encrypted with the community KMS key.
    async put(key, body, contentType) {
      return call('PUT', key, () => s3.store.send(
        new PutObjectCommand({
          Bucket: config.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          ServerSideEncryption: 'aws:kms',
          SSEKMSKeyId: config.kmsKeyArn
        }),
        { abortSignal: AbortSignal.timeout(10000) }
      ));
    },

    async downloadLink(key, fileName, now = new Date()) {
      const url = await call('SIGN', key, () => presign(
        s3.signer,
        new GetObjectCommand({
          Bucket: config.bucket,
          Key: key,
          ResponseContentDisposition: `attachment; filename="${fileName}"`
        }),
        { expiresIn: DOWNLOAD_LINK_SECONDS }
      ));

      return {
        url,
        fileName,
        expiresAt: new Date(now.getTime() + DOWNLOAD_LINK_SECONDS * 1000).toISOString()
      };
    }
  };
}

export function requireDocumentStore(store) {
  if (!store) {
    throw unavailable();
  }

  return store;
}
