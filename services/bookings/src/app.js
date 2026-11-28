import express from 'express';
import { randomUUID } from 'node:crypto';
import { requireAuthentication } from './middleware/requireAuthentication.js';
import { isDatabaseUnavailable } from './utils/databaseErrors.js';
import facilityRoutes from './routes/facilityRoutes.js';
import bookingPolicyRoutes from './routes/bookingPolicyRoutes.js';
import availabilityRoutes from './routes/availabilityRoutes.js';
import bookingRoutes from './routes/bookingRoutes.js';
import adminClosureRoutes from './routes/adminClosureRoutes.js';
import internalClosureRoutes from './routes/internalClosureRoutes.js';

const app = express();
app.disable('x-powered-by');

app.use((req, res, next) => {
  req.requestId = randomUUID();
  res.setHeader('X-Request-Id', req.requestId);
  next();
});

app.use(express.json({ limit: '16kb' }));

app.get('/api/v1/health', (req, res) => {
  res.status(200).json({
    data: { service: 'bookings', status: 'ok' },
    requestId: req.requestId
  });
});

app.get('/api/v1/auth/me', requireAuthentication, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    data: req.auth.user,
    requestId: req.requestId
  });
});
app.use('/api/v1', facilityRoutes);
app.use('/api/v1', bookingPolicyRoutes);
app.use('/api/v1', availabilityRoutes);
app.use('/api/v1', bookingRoutes);
app.use('/api/v1', adminClosureRoutes);
app.use('/internal/v1', internalClosureRoutes);

app.use((req, res) => {
  res.status(404).json({
    error: { code: 'NOT_FOUND', message: 'Endpoint not found.' },
    requestId: req.requestId
  });
});

app.use((error, req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }

  let status;
  let code;
  let message;

  if (error.type === 'entity.parse.failed') {
    status = 400;
    code = 'INVALID_JSON';
    message = 'Request body must contain valid JSON.';
  } else if (error.type === 'entity.too.large') {
    status = 413;
    code = 'PAYLOAD_TOO_LARGE';
    message = 'Request body is too large.';
  } else if ([400, 401, 403, 404, 409, 429, 503].includes(error.status)) {
    status = error.status;
    code = error.code;
    message = error.message;
  } else if (isDatabaseUnavailable(error)) {
    status = 503;
    code = 'SERVICE_UNAVAILABLE';
    message = 'The service is temporarily unavailable. Please try again.';
  } else {
    status = 500;
    code = 'INTERNAL_ERROR';
    message = 'An unexpected error occurred.';
  }

  console.error(JSON.stringify({
    timestamp: new Date().toISOString(),
    service: 'bookings',
    action: 'REQUEST',
    outcome: 'FAILED',
    status,
    code,
    // Unexpected failures keep the error class and driver code (never the
    // message, which can echo request data) so they can be diagnosed.
    ...(status === 500 && {
      errorName: error?.name,
      errorCode: typeof error?.code === 'string' ? error.code : undefined
    }),
    requestId: req.requestId
  }));

  res.status(status).json({
    error: { code, message },
    requestId: req.requestId
  });
});

export default app;
