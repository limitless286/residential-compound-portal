// Configures the maintenance -> community announcement-draft integration on
// a local Floci. Safe to run again.
//
//   node ./infra/maintenance/configure-announcement-drafts.mjs           configure
//   node ./infra/maintenance/configure-announcement-drafts.mjs --verify  check through the gateways
//   add --rotate to replace an existing integration key
//
// Configure:
// 1. Refuses to continue unless every required resource exists.
// 2. Uses one dedicated key for both sides: maintenance COMMUNITY_SERVICE_KEY
//    and community MAINTENANCE_AUTH_KEY. It is taken from the .env files, or
//    generated if neither has one. It is never printed.
// 3. Adds the key to the maintenance runtime secret. DATABASE_URL and the
//    other values in the secret are kept as they are.
// 4. Gives community the same key, either through its identity secret or
//    through its Lambda environment, depending on how community is deployed.
// 5. Sets COMMUNITY_BASE_URL on the maintenance Lambda and keeps every other
//    variable. Both Lambdas are updated so they reload their configuration.
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const root = fileURLToPath(new URL('../../', import.meta.url));
const deployment = resolve(root, '.deployment');
const args = new Set(process.argv.slice(2));
const KEY = /^[a-f0-9]{64}$/;
const LOCAL = (process.env.FLOCI_DEPLOY_ENDPOINT || 'http://127.0.0.1:4566').replace(/\/+$/, '');
const IN_LAMBDA = (process.env.FLOCI_LAMBDA_ENDPOINT || 'http://floci:4566').replace(/\/+$/, '');
const MAINTENANCE_FN = 'compound-maintenance';
const COMMUNITY_FN = 'compound-community';
const MAINTENANCE_SECRET = 'compound/maintenance/runtime';

class Refusal extends Error {}
const refuse = (message) => { throw new Refusal(message); };
const pass = (message) => console.log('PASS: ' + message);

function aws(cliArgs, { allowMissing = false } = {}) {
  try {
    const out = execFileSync(process.platform === 'win32' ? 'aws.exe' : 'aws', [
      ...cliArgs,
      '--profile', process.env.FLOCI_DEPLOY_PROFILE || 'floci',
      '--endpoint-url', LOCAL,
      '--region', 'us-east-1',
      '--output', 'json',
      '--no-cli-pager'
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return out.trim() ? JSON.parse(out) : null;
  } catch (error) {
    if (allowMissing && /NotFound|does not exist|ResourceNotFoundException/i.test(String(error.stderr))) {
      return null;
    }
    // Only the command name is reported, never arguments or output.
    throw new Refusal(`Floci command failed: ${cliArgs[0]} ${cliArgs[1]}`);
  }
}

// Secret values pass through a private file that is always deleted.
function withPrivateFile(name, content, use) {
  mkdirSync(deployment, { recursive: true });
  const path = resolve(deployment, name);
  execFileSync('git', ['-C', root, 'check-ignore', '--quiet', '--', `.deployment/${name}`], { stdio: 'ignore' });
  writeFileSync(path, content, { encoding: 'utf8', mode: 0o600 });
  try { return use('file://' + path); } finally { unlinkSync(path); }
}

function readEnvFile(service) {
  const path = resolve(root, 'services', service, '.env');
  if (!existsSync(path)) refuse(`services/${service}/.env is missing.`);
  const text = readFileSync(path, 'utf8');
  return { path, text, values: parseEnv(text) };
}

function setEnvValue(file, name, value) {
  const newline = file.text.includes('\r\n') ? '\r\n' : '\n';
  const lines = file.text.split(/\r?\n/);
  const index = lines.findIndex((line) => line.startsWith(name + '='));
  if (index >= 0) lines[index] = `${name}=${value}`;
  else {
    while (lines.length && lines.at(-1) === '') lines.pop();
    lines.push(`${name}=${value}`, '');
  }
  writeFileSync(file.path, lines.join(newline), { encoding: 'utf8', mode: 0o600 });
}

function readId(name) {
  const path = resolve(deployment, name);
  if (!existsSync(path)) refuse(`.deployment/${name} is missing. Deploy that API Gateway first.`);
  const id = readFileSync(path, 'utf8').trim();
  if (!/^[a-z0-9]{6,20}$/.test(id)) refuse(`.deployment/${name} has an unexpected value.`);
  return id;
}

function functionEnvironment(name) {
  const fn = aws(['lambda', 'get-function-configuration', '--function-name', name], { allowMissing: true });
  if (!fn) refuse(`Lambda ${name} does not exist. Deploy it first.`);
  return fn.Environment?.Variables || {};
}

function updateFunctionEnvironment(name, variables) {
  withPrivateFile(`${name}-env-update.json`, JSON.stringify({ Variables: variables }), (uri) =>
    aws(['lambda', 'update-function-configuration', '--function-name', name, '--environment', uri, '--query', 'FunctionName']));
  aws(['lambda', 'wait', 'function-updated-v2', '--function-name', name]);
}

function readSecretJson(id) {
  const secret = aws(['secretsmanager', 'get-secret-value', '--secret-id', id], { allowMissing: true });
  if (!secret) refuse(`Secret ${id} does not exist.`);
  try {
    const value = JSON.parse(secret.SecretString);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { return refuse(`Secret ${id} is not a JSON object.`); }
}

function writeSecretJson(id, value) {
  withPrivateFile('integration-secret-update.json', JSON.stringify(value), (uri) =>
    aws(['secretsmanager', 'put-secret-value', '--secret-id', id, '--secret-string', uri, '--query', 'Name']));
}

async function configure() {
  // ---- 1. Preflight: everything must exist before anything changes.
  const maintenanceEnv = readEnvFile('maintenance');
  const communityEnv = readEnvFile('community');
  const communityApiId = readId('community-api-id.txt');
  readId('maintenance-api-id.txt');

  const maintenanceVars = functionEnvironment(MAINTENANCE_FN);
  const communityVars = functionEnvironment(COMMUNITY_FN);

  if (maintenanceVars.MAINTENANCE_SECRET_ID !== MAINTENANCE_SECRET || maintenanceVars.DATABASE_URL) {
    refuse('Maintenance Lambda does not load its credentials from Secrets Manager. Run infra/maintenance/provision-runtime-secret.mjs and infra/maintenance/deploy-lambda.ps1 first.');
  }

  const maintenanceSecret = readSecretJson(MAINTENANCE_SECRET);
  try {
    if (decodeURIComponent(new URL(maintenanceSecret.DATABASE_URL).username) !== 'maintenance_app') throw new Error();
  } catch { refuse('Maintenance runtime secret has no maintenance_app DATABASE_URL.'); }

  const communitySecretId = communityVars.COMMUNITY_IDENTITY_SECRET_ID;
  const communitySecret = communitySecretId ? readSecretJson(communitySecretId) : null;
  const communityServiceKey = communitySecret ? communitySecret.AUTH_SERVICE_KEY : communityVars.AUTH_SERVICE_KEY;
  if (!KEY.test(communityServiceKey || '')) refuse('Community deployment has no valid AUTH_SERVICE_KEY.');
  pass('required Lambdas, secrets, gateways and .env files exist.');

  // ---- 2. One dedicated key, shared by both sides.
  const forbidden = new Set([
    maintenanceSecret.BOOKINGS_AUTH_KEY,
    maintenanceSecret.COMMUNITY_AUTH_KEY,
    maintenanceEnv.values.BOOKINGS_SERVICE_KEY,
    communityServiceKey,
    communityEnv.values.AUTH_SERVICE_KEY
  ].filter(Boolean));

  const fromMaintenance = KEY.test(maintenanceEnv.values.COMMUNITY_SERVICE_KEY || '') ? maintenanceEnv.values.COMMUNITY_SERVICE_KEY : null;
  const fromCommunity = KEY.test(communityEnv.values.MAINTENANCE_AUTH_KEY || '') ? communityEnv.values.MAINTENANCE_AUTH_KEY : null;

  let key;
  let origin;
  if (args.has('--rotate') || (!fromMaintenance && !fromCommunity)) {
    key = randomBytes(32).toString('hex');
    origin = args.has('--rotate') ? 'rotated' : 'generated';
  } else if (fromMaintenance && fromCommunity && fromMaintenance !== fromCommunity) {
    refuse('The two .env files hold different integration keys. Run again with --rotate to replace both.');
  } else {
    key = fromMaintenance || fromCommunity;
    origin = 'reused from .env';
  }

  if (forbidden.has(key)) refuse('The integration key matches another service key. Run again with --rotate.');

  if (maintenanceEnv.values.COMMUNITY_SERVICE_KEY !== key) setEnvValue(maintenanceEnv, 'COMMUNITY_SERVICE_KEY', key);
  if (communityEnv.values.MAINTENANCE_AUTH_KEY !== key) setEnvValue(communityEnv, 'MAINTENANCE_AUTH_KEY', key);
  pass(`integration key ${origin}; both .env files hold it (other values unchanged).`);

  // ---- 3. Maintenance runtime secret: add the key, keep everything else.
  writeSecretJson(MAINTENANCE_SECRET, { ...maintenanceSecret, COMMUNITY_SERVICE_KEY: key });
  pass(`${MAINTENANCE_SECRET} updated (DATABASE_URL and identity keys kept).`);

  // ---- 4. Community side.
  const stamp = new Date().toISOString();
  if (communitySecret) {
    writeSecretJson(communitySecretId, { ...communitySecret, MAINTENANCE_AUTH_KEY: key });
    updateFunctionEnvironment(COMMUNITY_FN, { ...communityVars, RUNTIME_CONFIG_UPDATED_AT: stamp });
    pass('community identity secret updated; community Lambda reloaded.');
  } else {
    updateFunctionEnvironment(COMMUNITY_FN, { ...communityVars, MAINTENANCE_AUTH_KEY: key });
    pass('community Lambda environment updated (other variables kept).');
  }

  // ---- 5. Maintenance Lambda: community address, reload.
  updateFunctionEnvironment(MAINTENANCE_FN, {
    ...maintenanceVars,
    COMMUNITY_BASE_URL: `${IN_LAMBDA}/restapis/${communityApiId}/dev/_user_request_`,
    RUNTIME_CONFIG_UPDATED_AT: stamp
  });
  pass('maintenance Lambda has COMMUNITY_BASE_URL and reloaded (other variables kept).');
}

async function call(url, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(url, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(120000)
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, code: json?.error?.code, data: json?.data };
}

async function verify() {
  const communityEnv = readEnvFile('community');
  const key = communityEnv.values.MAINTENANCE_AUTH_KEY;
  if (!KEY.test(key || '')) refuse('Run without --verify first: no integration key is configured.');

  const community = `${LOCAL}/restapis/${readId('community-api-id.txt')}/dev/_user_request_`;
  const maintenance = `${LOCAL}/restapis/${readId('maintenance-api-id.txt')}/dev/_user_request_`;
  const draft = { maintenanceRequestId: '00000000-0000-4000-8000-000000000000', title: 'Check', body: 'Configuration check.', audienceType: 'ALL', buildingId: null };
  const internal = (headers) => call(`${community}/internal/v1/announcements/drafts`, {
    method: 'POST', body: draft, headers: { 'Idempotency-Key': '00000000-0000-4000-8000-000000000001', ...headers }
  });
  let failures = 0;
  const check = (ok, name, detail) => { if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}: ${name} (${detail})`); };

  const mHealth = await call(`${maintenance}/api/v1/health`);
  check(mHealth.status === 200, 'maintenance health', mHealth.status);
  const cHealth = await call(`${community}/api/v1/health`);
  check(cHealth.status === 200, 'community health', cHealth.status);

  let r = await internal({});
  check(r.status === 401 && r.code === 'SERVICE_AUTH_REQUIRED', 'community refuses calls without service credentials', `${r.status} ${r.code}`);
  r = await internal({ 'X-Service-Name': 'maintenance', 'X-Service-Key': randomBytes(32).toString('hex') });
  check(r.status === 403 && r.code === 'SERVICE_FORBIDDEN', 'community refuses a wrong service key', `${r.status} ${r.code}`);
  r = await internal({ 'X-Service-Name': 'maintenance', 'X-Service-Key': key });
  check(r.status === 401 && r.code === 'UNAUTHORIZED', 'community accepts the configured key and then requires an admin session', `${r.status} ${r.code}`);
  r = await call(`${maintenance}/api/v1/maintenance-requests/${draft.maintenanceRequestId}/announcement-drafts`, { method: 'POST', body: {} });
  check(r.status === 401, 'maintenance draft endpoint requires a session', `${r.status} ${r.code}`);

  if (failures) refuse(`${failures} verification check(s) failed.`);
  pass('integration verified through both API Gateways.');
}

try {
  await (args.has('--verify') ? verify() : configure());
} catch (error) {
  console.error('STOPPED: ' + (error instanceof Refusal ? error.message : 'unexpected failure; nothing secret was printed.'));
  process.exit(1);
}
