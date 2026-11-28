// Idempotent attempts for "Create announcement draft".
//
// An attempt (Idempotency-Key + payload) is recorded as pending before it is
// sent and is only dropped when the outcome is certain: the draft was
// created, or the server refused the request without creating anything.
// A network failure, timeout, lost response, unreadable response or server
// error is uncertain: the draft may already exist, so the attempt stays
// pending and Retry resends the same key and payload. Nothing is stored
// outside memory, and the session token is never part of an attempt.

// Responses that prove nothing was created for this attempt.
const DEFINITIVE_STATUSES = new Set([400, 401, 403, 404]);
const DEFINITIVE_CODES = new Set([
  'IDEMPOTENCY_CONFLICT',
  'DRAFT_INTEGRATION_NOT_CONFIGURED',
  'DRAFT_INTEGRATION_REJECTED'
]);

export function isOutcomeUncertain(error) {
  if (DEFINITIVE_STATUSES.has(error?.status)) return false;
  if (DEFINITIVE_CODES.has(error?.code)) return false;
  return true;
}

export function createDraftAttempts({
  apiRequest,
  newKey = () => crypto.randomUUID(),
  store = new Map()
}) {
  async function send(attemptId, requestId, attempt) {
    store.set(attemptId, attempt);

    try {
      const data = await apiRequest(
        `/maintenance-requests/${encodeURIComponent(requestId)}/announcement-drafts`,
        { method: 'POST', body: attempt.payload, headers: { 'Idempotency-Key': attempt.key } }
      );
      store.delete(attemptId);
      return data;
    } catch (error) {
      if (isOutcomeUncertain(error)) {
        error.pending = true;
      } else {
        store.delete(attemptId);
        error.pending = false;
      }
      throw error;
    }
  }

  return {
    pending: (attemptId) => store.get(attemptId) ?? null,

    // A new attempt is refused while one is pending, so a second click can
    // never produce a second key for content that may already exist.
    submit(attemptId, requestId, payload) {
      if (store.has(attemptId)) {
        return Promise.reject(Object.assign(
          new Error('A draft request is still pending. Retry or discard it first.'),
          { code: 'ATTEMPT_PENDING', pending: true }
        ));
      }
      return send(attemptId, requestId, { key: newKey(), payload: structuredClone(payload) });
    },

    retry(attemptId, requestId) {
      const attempt = store.get(attemptId);
      if (!attempt) {
        return Promise.reject(new Error('There is no pending draft request to retry.'));
      }
      return send(attemptId, requestId, attempt);
    },

    discard: (attemptId) => { store.delete(attemptId); }
  };
}
