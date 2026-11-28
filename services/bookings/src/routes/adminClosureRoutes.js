import express from 'express';

import {
  clearClosureRecord,
  closureImpactRecord,
  createClosureRecord,
  listClosureRecords
} from '../controllers/closureController.js';
import { requireAuthentication } from '../middleware/requireAuthentication.js';
import { requireRole } from '../middleware/requireRole.js';

const router = express.Router();

function noStore(req, res, next) {
  res.setHeader('Cache-Control', 'no-store');
  next();
}

router.get(
  '/admin/facility-closures',
  noStore,
  requireAuthentication,
  requireRole('ADMIN'),
  listClosureRecords
);

router.get(
  '/admin/facility-closures/impact',
  noStore,
  requireAuthentication,
  requireRole('ADMIN'),
  closureImpactRecord
);

router.post(
  '/admin/facility-closures',
  noStore,
  requireAuthentication,
  requireRole('ADMIN'),
  createClosureRecord
);

router.patch(
  '/admin/facility-closures/:id/clear',
  noStore,
  requireAuthentication,
  requireRole('ADMIN'),
  clearClosureRecord
);

export default router;
