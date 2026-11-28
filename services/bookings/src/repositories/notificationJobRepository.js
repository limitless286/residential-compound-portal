// Every function takes db (a pg Pool or a transaction client) first and
// never begins, commits or rolls back anything.

// Queues one email for a booking. Delivery happens later, outside the
// transaction, so a failed email never undoes the booking change. The
// recipient address is looked up when the email is sent, not stored here.
export async function insertNotificationJob(db, { bookingId, closureId = null, userId, kind, payload }) {
  const result = await db.query(
    `
  INSERT INTO bookings.notification_jobs (booking_id, closure_id, user_id, kind, payload)
  VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::jsonb)
  RETURNING id
`,
    [bookingId, closureId, userId, kind, JSON.stringify(payload)]
  );
  return result.rows[0].id;
}
