import express from 'express';

import { getAvailabilityRecord } from '../controllers/availabilityController.js';
import { requireAuthentication } from '../middleware/requireAuthentication.js';
import { requireRole } from '../middleware/requireRole.js';

const router = express.Router();

function noStore(req, res, next) {
  res.setHeader('Cache-Control', 'no-store');
  next();
}

router.get(
  '/facilities/:id/availability',
  noStore,
  requireAuthentication,
  requireRole('ADMIN', 'RESIDENT'),
  getAvailabilityRecord
);

export default router;
