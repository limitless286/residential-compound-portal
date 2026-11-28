import { httpError } from '../utils/httpError.js';

const KEY_PATTERN = /^[a-f0-9]{64}$/;
const DRAFT_PATH = '/internal/v1/announcements/drafts';
const DEFAULT_TIMEOUT_MS = 10000;

// Configuration is read per call so that secrets loaded at Lambda start-up
// are used. The key must be dedicated to calls into community.
export function communityConfig(env = process.env) {
  const key = env.COMMUNITY_SERVICE_KEY;
  const baseUrl = (env.COMMUNITY_BASE_URL || 'http://127.0.0.1:3003').replace(/\/+$/, '');
  const timeout = Number(env.COMMUNITY_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);

  const configured = KEY_PATTERN.test(key || '') &&
    ![env.BOOKINGS_AUTH_KEY, env.COMMUNITY_AUTH_KEY, env.BOOKINGS_SERVICE_KEY].includes(key) &&
    /^https?:\/\//.test(baseUrl) &&
    Number.isInteger(timeout) && timeout >= 1000 && timeout <= 30000;

  return configured ? { key, baseUrl, timeout } : null;
}

function unavailable() {
  return Object.assign(
    httpError(
      503,
      'COMMUNITY_UNAVAILABLE',
      'Community could not be reached. The draft was not confirmed; retry with the same request.'
    ),
    { retryable: true }
  );
}

// Calls community's internal draft endpoint for the initiating admin.
// The user's token is only forwarded in this request and never stored.
export async function requestAnnouncementDraft(
  { token, idempotencyKey, requestId, payload },
  { config = communityConfig(), fetchImpl = fetch } = {}
) {
  if (!config) {
    throw httpError(
      503,
      'DRAFT_INTEGRATION_NOT_CONFIGURED',
      'Announcement drafting is not configured.'
    );
  }

  let response;

  try {
    response = await fetchImpl(config.baseUrl + DRAFT_PATH, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        'X-Service-Name': 'maintenance',
        'X-Service-Key': config.key,
        'Idempotency-Key': idempotencyKey,
        'X-Request-Id': requestId
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(config.timeout)
    });
  } catch {
    // Timeout or network failure: the draft may or may not exist. A retry
    // with the same key and payload returns the recorded result.
    throw unavailable();
  }

  const result = await response.json().catch(() => null);
  const code = result?.error?.code;

  if (response.status === 201 && result?.data?.announcementId) {
    return {
      draft: result.data,
      replayed: response.headers.get('Idempotent-Replayed') === 'true'
    };
  }

  // Community rejected maintenance's own credential: a deployment problem,
  // not something the admin can fix or should retry.
  if (['SERVICE_AUTH_REQUIRED', 'SERVICE_FORBIDDEN', 'SERVICE_AUTH_UNAVAILABLE'].includes(code)) {
    throw httpError(
      503,
      'DRAFT_INTEGRATION_REJECTED',
      'Community did not accept the maintenance service credentials.'
    );
  }

  if (response.status === 401) {
    throw httpError(401, 'UNAUTHORIZED', 'A valid session is required.');
  }

  if (response.status === 403) {
    throw httpError(403, 'FORBIDDEN', 'You do not have permission to create announcement drafts.');
  }

  if (response.status === 400) {
    throw httpError(400, 'INVALID_INPUT', result?.error?.message || 'The draft is invalid.');
  }

  if (response.status === 409 && ['IDEMPOTENCY_CONFLICT', 'OPERATION_IN_PROGRESS'].includes(code)) {
    const error = httpError(409, code, result.error.message);
    error.retryable = code === 'OPERATION_IN_PROGRESS';
    throw error;
  }

  throw unavailable();
}
