import serverless from 'serverless-http';
import { loadRuntimeSecrets } from './config/loadRuntimeSecrets.js';

// Authentication and database modules read their configuration when
// imported, so secrets are loaded before the application is imported.
await loadRuntimeSecrets();

const { default: app } = await import('./app.js');
const handleRequest = serverless(app);

export async function handler(event, context) {
  context.callbackWaitsForEmptyEventLoop = false;
  return handleRequest(event, context);
}
