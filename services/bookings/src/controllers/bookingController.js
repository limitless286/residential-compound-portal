import {
  cancelBookingById,
  createBooking,
  listBookings
} from '../services/bookingService.js';

export async function listBookingRecords(req, res) {
  const data = await listBookings(req.auth.user, req.query);
  res.status(200).json({ data, requestId: req.requestId });
}

export async function createBookingRecord(req, res) {
  const data = await createBooking(req.auth.user, req.body, req.requestId);
  res.status(201).json({ data, requestId: req.requestId });
}

export async function cancelBookingRecord(req, res) {
  const data = await cancelBookingById(req.auth.user, req.params.id, req.body, req.requestId);
  res.status(200).json({ data, requestId: req.requestId });
}
