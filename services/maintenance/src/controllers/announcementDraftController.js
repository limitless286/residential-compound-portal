import { createAnnouncementDraft } from '../services/announcementDraftService.js';

export async function createDraftFromRequest(req, res) {
  // requireAuthentication has already validated this header; the token is
  // forwarded to community for this one call and not kept.
  const token = /^Bearer ([a-f0-9]{64})$/i.exec(req.get('Authorization') || '')[1];

  const result = await createAnnouncementDraft({
    user: req.auth.user,
    token,
    requestId: req.params.id,
    idempotencyKey: req.get('Idempotency-Key'),
    body: req.body,
    traceId: req.requestId
  });

  if (result.replayed) {
    res.setHeader('Idempotent-Replayed', 'true');
  }

  res.status(201).json({
    data: { draft: result.draft, replayed: result.replayed },
    requestId: req.requestId
  });
}
