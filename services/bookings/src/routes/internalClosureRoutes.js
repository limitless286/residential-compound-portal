import express from 'express';

import {
  confirmClosureRecord,
  previewClosureRecord
} from '../controllers/closureController.js';
import { requireAuthentication } from '../middleware/requireAuthentication.js';
import { requireInternalService } from '../middleware/requireInternalService.js';
import { requireRole } from '../middleware/requireRole.js';

const router = express.Router();

function noStore(req, res, next) {
  res.setHeader('Cache-Control', 'no-store');
  next();
}

router.post(
  '/facility-closures/preview',
  noStore,
  requireInternalService,
  requireAuthentication,
  requireRole('ADMIN'),
  previewClosureRecord
);

router.post(
  '/facility-closures',
  noStore,
  requireInternalService,
  requireAuthentication,
  requireRole('ADMIN'),
  confirmClosureRecord
);

export default router;
