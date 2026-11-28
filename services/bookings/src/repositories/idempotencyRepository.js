// Every function takes db (a pg Pool or a transaction client) first and
// never begins, commits or rolls back anything.

// Finds the stored result of an earlier request with the same caller,
// user, endpoint and idempotency key. Returns null when there is none.
export async function selectIdempotencyRecord(db, { callerService, userId, endpoint, idempotencyKey }) {
  const result = await db.query(
    `
  SELECT
    request_fingerprint AS "requestFingerprint",
    response_status AS "responseStatus",
    response_body AS "responseBody"
  FROM bookings.idempotency_records
  WHERE caller_service = $1::text
    AND user_id = $2::uuid
    AND endpoint = $3::text
    AND idempotency_key = $4::uuid
`,
    [callerService, userId, endpoint, idempotencyKey]
  );
  return result.rows[0] ?? null;
}

// Stores a completed 2xx result in the same transaction as the operation,
// so a lost response can be replayed. Call only inside withTransaction.
export async function insertIdempotencyRecord(
  db,
  { callerService, userId, endpoint, idempotencyKey, requestFingerprint, responseStatus, responseBody }
) {
  await db.query(
    `
  INSERT INTO bookings.idempotency_records
    (caller_service, user_id, endpoint, idempotency_key, request_fingerprint, response_status, response_body)
  VALUES ($1::text, $2::uuid, $3::text, $4::uuid, $5::char(64), $6::smallint, $7::jsonb)
`,
    [callerService, userId, endpoint, idempotencyKey, requestFingerprint, responseStatus, JSON.stringify(responseBody)]
  );
}
