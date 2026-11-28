// Every function takes db (a pg Pool or a transaction client) first and
// never begins, commits or rolls back anything.

// Active closures of a facility that overlap fromAt..toAt (half-open).
// Returns only ids and times, never the reason or who created it.
export async function selectActiveClosures(db, facilityId, fromAt, toAt) {
  const result = await db.query(
    `
  SELECT
    id,
    start_at AS "startAt",
    end_at AS "endAt"
  FROM bookings.facility_closures
  WHERE facility_id = $1::uuid
    AND status = 'ACTIVE'
    AND start_at < $3::timestamptz
    AND end_at > $2::timestamptz
  ORDER BY start_at ASC, id ASC
`,
    [facilityId, fromAt, toAt]
  );
  return result.rows;
}

const CLOSURE_COLUMNS = `
    id,
    facility_id AS "facilityId",
    maintenance_request_id AS "maintenanceRequestId",
    created_by AS "createdBy",
    start_at AS "startAt",
    end_at AS "endAt",
    reason,
    status,
    cleared_by AS "clearedBy",
    cleared_at AS "clearedAt",
    clear_reason AS "clearReason",
    created_at AS "createdAt",
    updated_at AS "updatedAt"
`;

// Creates an ACTIVE closure. Call only inside withTransaction, after the
// facility lock (b).
export async function insertClosure(
  db,
  { facilityId, maintenanceRequestId = null, createdBy, startAt, endAt, reason }
) {
  const result = await db.query(
    `
  INSERT INTO bookings.facility_closures
    (facility_id, maintenance_request_id, created_by, start_at, end_at, reason)
  VALUES ($1::uuid, $2::uuid, $3::uuid, $4::timestamptz, $5::timestamptz, $6::text)
  RETURNING${CLOSURE_COLUMNS}`,
    [facilityId, maintenanceRequestId, createdBy, startAt, endAt, reason]
  );
  return result.rows[0];
}

// Plain read of a closure's facility, without a lock: clearing takes the
// facility lock (b) first. Returns null when the closure does not exist.
export async function selectClosureFacilityId(db, closureId) {
  const result = await db.query(
    `
  SELECT facility_id AS "facilityId"
  FROM bookings.facility_closures
  WHERE id = $1::uuid
`,
    [closureId]
  );
  return result.rows[0]?.facilityId ?? null;
}

// Reads one closure. Read it after the facility lock (b) when the result
// decides a change.
export async function selectClosureById(db, closureId) {
  const result = await db.query(
    `
  SELECT${CLOSURE_COLUMNS}  FROM bookings.facility_closures
  WHERE id = $1::uuid
`,
    [closureId]
  );
  return result.rows[0] ?? null;
}

// Clears an ACTIVE closure. Returns the updated row, or null when it was
// not ACTIVE any more. Call only inside withTransaction, after lock (b).
export async function clearClosure(db, { closureId, clearedBy, reason }) {
  const result = await db.query(
    `
  UPDATE bookings.facility_closures
  SET status = 'CLEARED',
      cleared_by = $2::uuid,
      cleared_at = CURRENT_TIMESTAMP,
      clear_reason = $3::text,
      updated_at = CURRENT_TIMESTAMP
  WHERE id = $1::uuid
    AND status = 'ACTIVE'
  RETURNING${CLOSURE_COLUMNS}`,
    [closureId, clearedBy, reason]
  );
  return result.rows[0] ?? null;
}

// Lists closures, latest start first, with the facility name. A null
// filter means "any". Fetches limit + 1 rows for paging.
export async function selectClosures(db, { facilityId = null, status = null, limit, offset }) {
  const result = await db.query(
    `
  SELECT
    c.id,
    c.facility_id AS "facilityId",
    f.name AS "facilityName",
    c.maintenance_request_id AS "maintenanceRequestId",
    c.created_by AS "createdBy",
    c.start_at AS "startAt",
    c.end_at AS "endAt",
    c.reason,
    c.status,
    c.cleared_by AS "clearedBy",
    c.cleared_at AS "clearedAt",
    c.clear_reason AS "clearReason",
    c.created_at AS "createdAt"
  FROM bookings.facility_closures c
  JOIN bookings.facilities f ON f.id = c.facility_id
  WHERE ($1::uuid IS NULL OR c.facility_id = $1::uuid)
    AND ($2::text IS NULL OR c.status = $2::text)
  ORDER BY c.start_at DESC, c.id DESC
  LIMIT $3::integer OFFSET $4::integer
`,
    [facilityId, status, limit + 1, offset]
  );
  return result.rows;
}
