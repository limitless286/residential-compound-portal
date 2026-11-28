// Shared helpers for the community Floci scripts. Commands run through the
// AWS CLI with the local Floci profile. Secret values are never passed on
// the command line and never printed.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

export const ACCOUNT = '000000000000';
export const REGION = 'us-east-1';
export const projectRoot = fileURLToPath(new URL('../../../', import.meta.url));
export const infraDirectory = fileURLToPath(new URL('../', import.meta.url));
export const deploymentDirectory = resolve(projectRoot, '.deployment');

export const NAMES = {
  apiFunction: 'compound-community',
  workerFunction: 'compound-community-billing-worker',
  apiRole: 'compound-community-lambda-role',
  workerRole: 'compound-community-worker-role',
  workflowRole: 'compound-community-workflow-role',
  schedulerRole: 'compound-community-scheduler-role',
  kmsAlias: 'alias/compound-community',
  bucket: 'compound-community-documents',
  topic: 'compound-community-events',
  databaseSecret: 'compound/community/database',
  identitySecret: 'compound/community/identity',
  stateMachine: 'compound-community-monthly-close',
  scheduleGroup: 'compound-community',
  monthlySchedule: 'community-monthly-close',
  dailySchedule: 'community-overdue-reminders'
};

export const ARNS = {
  role: (name) => `arn:aws:iam::${ACCOUNT}:role/${name}`,
  lambda: (name) => `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${name}`,
  topic: () => `arn:aws:sns:${REGION}:${ACCOUNT}:${NAMES.topic}`,
  bucket: () => `arn:aws:s3:::${NAMES.bucket}`,
  stateMachine: () => `arn:aws:states:${REGION}:${ACCOUNT}:stateMachine:${NAMES.stateMachine}`,
  logGroup: (fn) => `arn:aws:logs:${REGION}:${ACCOUNT}:log-group:/aws/lambda/${fn}`
};

const profile = process.env.FLOCI_DEPLOY_PROFILE || 'floci';
export const endpoint = (process.env.FLOCI_DEPLOY_ENDPOINT || 'http://127.0.0.1:4566')
  .replace(/\/+$/, '');
const executable = process.platform === 'win32' ? 'aws.exe' : 'aws';

export function aws(args, { allowMissing = false, json = true } = {}) {
  try {
    const output = execFileSync(executable, [
      ...args,
      '--profile', profile,
      '--endpoint-url', endpoint,
      '--region', REGION,
      ...(json ? ['--output', 'json'] : []),
      '--no-cli-pager'
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

    return json && output.trim() ? JSON.parse(output) : output;
  } catch (error) {
    const message = String(error.stderr || error.message || '');

    if (allowMissing &&
        /NotFound|Not Found|\(404\)|NoSuch|does not exist|ResourceNotFoundException/i.test(message)) {
      return null;
    }

    throw new Error(`${args[0]} ${args[1]} failed: ${message.trim().split('\n')[0]}`);
  }
}

// Writes a JSON document to a private file under .deployment and returns
// a file:// reference for the CLI.
export function privateFile(name, value) {
  mkdirSync(deploymentDirectory, { recursive: true });
  const path = resolve(deploymentDirectory, name);
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2),
    { encoding: 'utf8', mode: 0o600 });
  return { path, uri: 'file://' + path };
}

export function ensureIgnored(relativePath) {
  execFileSync('git', ['-C', projectRoot, 'check-ignore', '--quiet', '--', relativePath],
    { stdio: 'ignore' });
}

const resourcesPath = resolve(deploymentDirectory, 'community-resources.json');

export function readResources() {
  return existsSync(resourcesPath) ? JSON.parse(readFileSync(resourcesPath, 'utf8')) : {};
}

export function saveResources(update) {
  const next = { ...readResources(), ...update };
  mkdirSync(deploymentDirectory, { recursive: true });
  writeFileSync(resourcesPath, JSON.stringify(next, null, 2) + '\n');
  return next;
}

export function requireResource(name) {
  const value = readResources()[name];

  if (!value) {
    throw new Error(`Missing ${name}. Run the provisioning scripts in order (see infra/community/README.md).`);
  }

  return value;
}

// Replaces {{NAME}} placeholders in a JSON template from infra/community.
export function renderTemplate(fileName, values) {
  const text = readFileSync(resolve(infraDirectory, fileName), 'utf8');
  const rendered = text.replace(/\{\{([A-Z_]+)\}\}/g, (match, key) => {
    if (!(key in values)) {
      throw new Error(`Template ${fileName} needs ${key}.`);
    }
    return values[key];
  });

  return JSON.parse(rendered);
}

export function pass(message) {
  console.log('PASS: ' + message);
}
