// Every function takes db (a pg Pool or a transaction client) first and
// never begins, commits or rolls back anything.

const PREVIEW_COLUMNS = `
    id,
    maintenance_request_id AS "maintenanceRequestId",
    facility_id AS "facilityId",
    created_by AS "createdBy",
    start_at AS "startAt",
    end_at AS "endAt",
    reason,
    affected_booking_ids AS "affectedBookingIds",
    expires_at AS "expiresAt",
    consumed_at AS "consumedAt",
    closure_id AS "closureId",
    created_at AS "createdAt"
`;

// Stores a closure preview so it survives across Lambda invocations.
export async function insertClosurePreview(
  db,
  { maintenanceRequestId, facilityId, createdBy, startAt, endAt, reason, affectedBookingIds, expiresAt }
) {
  const result = await db.query(
    `
  INSERT INTO bookings.closure_previews
    (maintenance_request_id, facility_id, created_by, start_at, end_at, reason, affected_booking_ids, expires_at)
  VALUES ($1::uuid, $2::uuid, $3::uuid, $4::timestamptz, $5::timestamptz, $6::text, $7::uuid[], $8::timestamptz)
  RETURNING${PREVIEW_COLUMNS}`,
    [maintenanceRequestId, facilityId, createdBy, startAt, endAt, reason, affectedBookingIds, expiresAt]
  );
  return result.rows[0];
}

// Reads one preview. Returns null when it does not exist.
export async function selectClosurePreviewById(db, previewId) {
  const result = await db.query(
    `
  SELECT${PREVIEW_COLUMNS}  FROM bookings.closure_previews
  WHERE id = $1::uuid
`,
    [previewId]
  );
  return result.rows[0] ?? null;
}

// Marks a preview as used by a closure. Returns false when it was already
// consumed. Call only inside withTransaction, after the facility lock (b).
export async function consumeClosurePreview(db, { previewId, closureId }) {
  const result = await db.query(
    `
  UPDATE bookings.closure_previews
  SET consumed_at = CURRENT_TIMESTAMP,
      closure_id = $2::uuid
  WHERE id = $1::uuid
    AND consumed_at IS NULL
  RETURNING id
`,
    [previewId, closureId]
  );
  return result.rows.length === 1;
}
