// Network errors meaning the database host could not be reached.
const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE'
]);

// PostgreSQL SQLSTATE codes meaning the server is unavailable right now:
// too_many_connections, admin_shutdown, crash_shutdown, cannot_connect_now.
const SERVER_CODES = new Set(['53300', '57P01', '57P02', '57P03']);

// Messages pg and pg-pool use when a connection fails or is dropped.
const CONNECTION_MESSAGES = [
  'timeout exceeded when trying to connect',
  'Connection terminated unexpectedly',
  'Connection terminated due to connection timeout',
  'Connection terminated'
];

function matches(error) {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const code = typeof error.code === 'string' ? error.code : '';

  if (NETWORK_CODES.has(code) || SERVER_CODES.has(code) || code.startsWith('08')) {
    return true;
  }

  return typeof error.message === 'string' &&
    CONNECTION_MESSAGES.includes(error.message);
}

// True when an error means the database cannot be reached, so the request
// should get 503 instead of 500. Looks one level into AggregateError and
// error.cause, which Node and pg use to wrap the underlying failure.
export function isDatabaseUnavailable(error) {
  if (matches(error)) {
    return true;
  }

  if (Array.isArray(error?.errors) && error.errors.some(matches)) {
    return true;
  }

  return matches(error?.cause);
}
