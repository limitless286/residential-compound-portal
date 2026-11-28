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
