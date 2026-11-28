import { createHash, timingSafeEqual } from 'node:crypto';

// Only the maintenance service may call the internal bookings endpoints
// (shared-contract.md 14.2). Its key is a separate secret for bookings.
const serviceKeys = {
  maintenance: process.env.MAINTENANCE_AUTH_KEY
};

const KEY_PATTERN = /^[a-f0-9]{64}$/;

for (const [service, key] of Object.entries(serviceKeys)) {
  if (typeof key !== 'string' || !KEY_PATTERN.test(key)) {
    throw new Error('Missing or invalid internal key for ' + service);
  }
}

function reject(status, code, message) {
  throw Object.assign(new Error(message), { status, code });
}

function hash(value) {
  return createHash('sha256').update(value).digest();
}

// Authenticates the calling service. The initiating user is authenticated
// separately by requireAuthentication: a service key alone never permits
// an operation.
export function requireInternalService(req, res, next) {
  const serviceName = req.get('X-Service-Name');
  const providedKey = req.get('X-Service-Key');

  if (!serviceName || !providedKey) {
    reject(401, 'SERVICE_AUTH_REQUIRED', 'Service authentication is required.');
  }

  if (!Object.hasOwn(serviceKeys, serviceName) || !KEY_PATTERN.test(providedKey)) {
    reject(403, 'SERVICE_FORBIDDEN', 'Service access denied.');
  }

  if (!timingSafeEqual(hash(serviceKeys[serviceName]), hash(providedKey))) {
    reject(403, 'SERVICE_FORBIDDEN', 'Service access denied.');
  }

  req.callingService = serviceName;
  next();
}
