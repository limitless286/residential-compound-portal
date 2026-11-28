// Every function takes db (a pg Pool or a transaction client) first and
// never begins, commits or rolls back anything.

// Bookings that occupy a facility between fromAt and toAt (half-open
// overlap). Same statuses as the bookings_no_overlap constraint. Returns
// only ids and times, never who booked.
export async function selectBlockingBookings(db, facilityId, fromAt, toAt) {
  const result = await db.query(
    `
  SELECT
    id,
    start_at AS "startAt",
    end_at AS "endAt"
  FROM bookings.bookings
  WHERE facility_id = $1::uuid
    AND status IN ('CONFIRMED', 'COMPLETED')
    AND start_at < $3::timestamptz
    AND end_at > $2::timestamptz
  ORDER BY start_at ASC, id ASC
`,
    [facilityId, fromAt, toAt]
  );
  return result.rows;
}

// Lock level (a) in docs/booking-locking-protocol.md: serialises booking
// creation per unit across all facilities. Released by COMMIT or ROLLBACK.
// Call only inside withTransaction, before any facility lock.
export async function lockUnitForBooking(db, unitId) {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [unitId]);
}

// Confirmed bookings of a unit that have not ended yet, across all
// facilities. Read only after lockUnitForBooking in the same transaction.
export async function countActiveBookingsForUnit(db, unitId, now) {
  const result = await db.query(
    `
  SELECT count(*)::integer AS "count"
  FROM bookings.bookings
  WHERE unit_id = $1::uuid
    AND status = 'CONFIRMED'
    AND end_at > $2::timestamptz
`,
    [unitId, now]
  );
  return result.rows[0].count;
}

// Inserts a CONFIRMED booking. A clash with bookings_no_overlap is left to
// the caller as SQLSTATE 23P01. Call only inside withTransaction.
export async function insertBooking(db, { facilityId, userId, unitId, startAt, endAt }) {
  const result = await db.query(
    `
  INSERT INTO bookings.bookings (facility_id, user_id, unit_id, start_at, end_at)
  VALUES ($1::uuid, $2::uuid, $3::uuid, $4::timestamptz, $5::timestamptz)
  RETURNING
    id,
    facility_id AS "facilityId",
    user_id AS "userId",
    unit_id AS "unitId",
    start_at AS "startAt",
    end_at AS "endAt",
    status,
    created_at AS "createdAt"
`,
    [facilityId, userId, unitId, startAt, endAt]
  );
  return result.rows[0];
}

const BOOKING_COLUMNS = `
    id,
    facility_id AS "facilityId",
    user_id AS "userId",
    unit_id AS "unitId",
    start_at AS "startAt",
    end_at AS "endAt",
    status,
    cancelled_by AS "cancelledBy",
    cancelled_at AS "cancelledAt",
    cancellation_reason AS "cancellationReason",
    closure_id AS "closureId",
    created_at AS "createdAt",
    updated_at AS "updatedAt"
`;

// Lists bookings, newest start first. A null filter means "any". userId is
// set for residents (own bookings only) and null for admins. Fetches
// limit + 1 rows so the caller can tell whether there is another page.
export async function selectBookings(
  db,
  { userId = null, facilityId = null, status = null, fromAt = null, toAt = null, limit, offset }
) {
  const result = await db.query(
    `
  SELECT
    b.id,
    b.facility_id AS "facilityId",
    f.name AS "facilityName",
    b.user_id AS "userId",
    b.unit_id AS "unitId",
    b.start_at AS "startAt",
    b.end_at AS "endAt",
    b.status,
    b.cancelled_by AS "cancelledBy",
    b.cancelled_at AS "cancelledAt",
    b.cancellation_reason AS "cancellationReason",
    b.closure_id AS "closureId",
    b.created_at AS "createdAt",
    b.updated_at AS "updatedAt"
  FROM bookings.bookings b
  JOIN bookings.facilities f ON f.id = b.facility_id
  WHERE ($1::uuid IS NULL OR b.user_id = $1::uuid)
    AND ($2::uuid IS NULL OR b.facility_id = $2::uuid)
    AND ($3::text IS NULL OR b.status = $3::text)
    AND ($4::timestamptz IS NULL OR b.end_at > $4::timestamptz)
    AND ($5::timestamptz IS NULL OR b.start_at < $5::timestamptz)
  ORDER BY b.start_at DESC, b.id DESC
  LIMIT $6::integer OFFSET $7::integer
`,
    [userId, facilityId, status, fromAt, toAt, limit + 1, offset]
  );
  return result.rows;
}

// Plain read of a booking's facility, without a lock. Cancellation reads
// this first because the facility lock (b) must be taken before the
// booking row (c). Returns null when the booking does not exist.
export async function selectBookingFacilityId(db, bookingId) {
  const result = await db.query(
    `
  SELECT facility_id AS "facilityId"
  FROM bookings.bookings
  WHERE id = $1::uuid
`,
    [bookingId]
  );
  return result.rows[0]?.facilityId ?? null;
}

// Lock level (c): the booking row. Take only after the facility lock (b).
// Call only inside withTransaction.
export async function selectBookingByIdForUpdate(db, bookingId) {
  const result = await db.query(
    `
  SELECT${BOOKING_COLUMNS}  FROM bookings.bookings
  WHERE id = $1::uuid
  FOR UPDATE
`,
    [bookingId]
  );
  return result.rows[0] ?? null;
}

// Cancels a CONFIRMED booking. Returns the updated row, or null when the
// booking was not CONFIRMED any more. Call only inside withTransaction,
// after locking the row.
export async function cancelBooking(db, { bookingId, cancelledBy, reason }) {
  const result = await db.query(
    `
  UPDATE bookings.bookings
  SET status = 'CANCELLED',
      cancelled_by = $2::uuid,
      cancelled_at = CURRENT_TIMESTAMP,
      cancellation_reason = $3::text,
      updated_at = CURRENT_TIMESTAMP
  WHERE id = $1::uuid
    AND status = 'CONFIRMED'
  RETURNING${BOOKING_COLUMNS}`,
    [bookingId, cancelledBy, reason]
  );
  return result.rows[0] ?? null;
}

// Lock level (c): the CONFIRMED bookings of one facility that overlap
// startAt..endAt (half-open), locked in ascending id order. Take only after
// the facility lock (b). Call only inside withTransaction.
export async function selectAffectedBookingsForUpdate(db, facilityId, startAt, endAt) {
  const result = await db.query(
    `
  SELECT
    id,
    user_id AS "userId",
    unit_id AS "unitId",
    start_at AS "startAt",
    end_at AS "endAt"
  FROM bookings.bookings
  WHERE facility_id = $1::uuid
    AND status = 'CONFIRMED'
    AND start_at < $3::timestamptz
    AND end_at > $2::timestamptz
  ORDER BY id ASC
  FOR UPDATE
`,
    [facilityId, startAt, endAt]
  );
  return result.rows;
}

// Cancels the given CONFIRMED bookings for a closure, recording the closure,
// who cancelled and why. Returns the cancelled rows. Call only inside
// withTransaction, after selectAffectedBookingsForUpdate.
export async function cancelBookingsForClosure(db, { bookingIds, closureId, cancelledBy, reason }) {
  const result = await db.query(
    `
  UPDATE bookings.bookings
  SET status = 'CANCELLED',
      cancelled_by = $3::uuid,
      cancelled_at = CURRENT_TIMESTAMP,
      cancellation_reason = $4::text,
      closure_id = $2::uuid,
      updated_at = CURRENT_TIMESTAMP
  WHERE id = ANY($1::uuid[])
    AND status = 'CONFIRMED'
  RETURNING
    id,
    user_id AS "userId",
    unit_id AS "unitId",
    facility_id AS "facilityId",
    start_at AS "startAt",
    end_at AS "endAt"
`,
    [bookingIds, closureId, cancelledBy, reason]
  );
  return result.rows;
}
