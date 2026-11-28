import express from 'express';

import {
  cancelBookingRecord,
  createBookingRecord,
  listBookingRecords
} from '../controllers/bookingController.js';
import { requireAuthentication } from '../middleware/requireAuthentication.js';
import { requireRole } from '../middleware/requireRole.js';

const router = express.Router();

function noStore(req, res, next) {
  res.setHeader('Cache-Control', 'no-store');
  next();
}

router.get(
  '/bookings',
  noStore,
  requireAuthentication,
  requireRole('ADMIN', 'RESIDENT'),
  listBookingRecords
);

router.post(
  '/bookings',
  noStore,
  requireAuthentication,
  requireRole('RESIDENT'),
  createBookingRecord
);

router.patch(
  '/bookings/:id/cancel',
  noStore,
  requireAuthentication,
  requireRole('ADMIN', 'RESIDENT'),
  cancelBookingRecord
);

export default router;
