import {
  clearAdminClosure,
  confirmClosure,
  createAdminClosure,
  getClosureImpact,
  listClosures,
  previewClosure
} from '../services/closureService.js';

export async function previewClosureRecord(req, res) {
  const data = await previewClosure(req.auth.user, req.body);
  res.status(200).json({ data, requestId: req.requestId });
}

export async function confirmClosureRecord(req, res) {
  const outcome = await confirmClosure(req.auth.user, req.body, {
    callingService: req.callingService,
    idempotencyKey: req.get('Idempotency-Key'),
    requestId: req.requestId
  });
  res.status(outcome.status).json({ data: outcome.data, requestId: req.requestId });
}

export async function listClosureRecords(req, res) {
  const data = await listClosures(req.auth.user, req.query);
  res.status(200).json({ data, requestId: req.requestId });
}

export async function closureImpactRecord(req, res) {
  const data = await getClosureImpact(req.auth.user, req.query);
  res.status(200).json({ data, requestId: req.requestId });
}

export async function createClosureRecord(req, res) {
  const data = await createAdminClosure(req.auth.user, req.body, req.requestId);
  res.status(201).json({ data, requestId: req.requestId });
}

export async function clearClosureRecord(req, res) {
  const data = await clearAdminClosure(req.auth.user, req.params.id, req.body, req.requestId);
  res.status(200).json({ data, requestId: req.requestId });
}
