import { requestAnnouncementDraft } from '../clients/communityClient.js';
import { buildingExists } from '../repositories/buildingRepository.js';
import { findMaintenanceRequestById } from '../repositories/maintenanceRepository.js';
import { httpError } from '../utils/httpError.js';
import { validateRequestId } from './maintenanceValidation.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FIELDS = new Set(['title', 'body', 'audienceType', 'buildingId']);

const defaultDeps = {
  findMaintenanceRequestById,
  buildingExists,
  requestAnnouncementDraft
};

function invalid(message) {
  return httpError(400, 'INVALID_INPUT', message);
}

function text(value, field, min, max) {
  if (typeof value !== 'string') {
    throw invalid(`${field} must be a string.`);
  }

  const trimmed = value.trim();
  const length = Array.from(trimmed).length;

  if (length < min || length > max) {
    throw invalid(`${field} must contain between ${min} and ${max} characters.`);
  }

  if (trimmed.includes('\u0000')) {
    throw invalid(`${field} contains an invalid character.`);
  }

  return trimmed;
}

export function validateIdempotencyKey(value) {
  if (value === undefined || value === '') {
    throw httpError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'An Idempotency-Key header is required.');
  }

  if (typeof value !== 'string' || !UUID.test(value)) {
    throw invalid('Idempotency-Key must be a UUID.');
  }

  return value.toLowerCase();
}

// Same limits as the shared contract (section 14.7). Status, schedule and
// author fields are not accepted.
export function validateDraftInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw invalid('Request body must be a JSON object.');
  }

  for (const field of Object.keys(body)) {
    if (!FIELDS.has(field)) {
      throw invalid(`Unknown field: ${field}.`);
    }
  }

  const audienceType = body.audienceType;

  if (!['ALL', 'BUILDING'].includes(audienceType)) {
    throw invalid('audienceType must be ALL or BUILDING.');
  }

  let buildingId = null;

  if (audienceType === 'ALL') {
    if (body.buildingId !== undefined && body.buildingId !== null) {
      throw invalid('buildingId must be null when audienceType is ALL.');
    }
  } else {
    if (typeof body.buildingId !== 'string' || !UUID.test(body.buildingId)) {
      throw invalid('buildingId must be a valid UUID when audienceType is BUILDING.');
    }

    buildingId = body.buildingId.toLowerCase();
  }

  return {
    title: text(body.title, 'title', 3, 150),
    body: text(body.body, 'body', 10, 10000),
    audienceType,
    buildingId
  };
}

// Asks community for a DRAFT announcement linked to a maintenance request.
// The maintenance request itself is not changed.
export async function createAnnouncementDraft(
  { user, token, requestId: maintenanceRequestId, idempotencyKey, body, traceId },
  deps = defaultDeps
) {
  const id = validateRequestId(maintenanceRequestId);
  const key = validateIdempotencyKey(idempotencyKey);
  const input = validateDraftInput(body);

  const request = await deps.findMaintenanceRequestById(id);

  if (!request) {
    throw httpError(404, 'MAINTENANCE_REQUEST_NOT_FOUND', 'Maintenance request not found.');
  }

  if (input.audienceType === 'BUILDING' && !(await deps.buildingExists(input.buildingId))) {
    throw invalid('buildingId does not match a building.');
  }

  const payload = { maintenanceRequestId: id, ...input };
  const log = {
    service: 'maintenance',
    action: 'ANNOUNCEMENT_DRAFT_REQUEST',
    userId: user.id,
    maintenanceRequestId: id,
    requestId: traceId
  };

  try {
    const result = await deps.requestAnnouncementDraft({
      token,
      idempotencyKey: key,
      requestId: traceId,
      payload
    });

    console.log(JSON.stringify({
      timestamp: new Date().toISOString(),
      ...log,
      outcome: result.replayed ? 'REPLAYED' : 'SUCCESS',
      announcementId: result.draft.announcementId
    }));

    return result;
  } catch (error) {
    console.error(JSON.stringify({
      timestamp: new Date().toISOString(),
      ...log,
      outcome: 'FAILED',
      code: error.code || 'UNKNOWN'
    }));

    throw error;
  }
}
