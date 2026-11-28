// Deploys the billing worker Lambda, the monthly close state machine
// (Step Functions) and the two EventBridge Scheduler schedules.
// Run after deploy-lambda.ps1, which builds the package and environments.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  ARNS,
  NAMES,
  aws,
  deploymentDirectory,
  pass,
  privateFile,
  renderTemplate,
  requireResource
} from './lib/floci.mjs';

const packagePath = resolve(deploymentDirectory, 'community-linux.zip');
const environmentPath = resolve(deploymentDirectory, 'community-worker-environment.json');

for (const path of [packagePath, environmentPath]) {
  if (!existsSync(path)) {
    throw new Error('Run infra/community/deploy-lambda.ps1 first.');
  }
}

const topicArn = requireResource('eventsTopicArn');
const workerArn = ARNS.lambda(NAMES.workerFunction);

// ---- Billing worker Lambda
const current = aws(['lambda', 'get-function', '--function-name', NAMES.workerFunction],
  { allowMissing: true });
const settings = [
  '--runtime', 'nodejs24.x',
  '--handler', 'src/workers/billingWorker.handler',
  '--role', ARNS.role(NAMES.workerRole),
  '--environment', 'file://' + environmentPath,
  '--timeout', '60',
  '--memory-size', '512'
];

if (!current) {
  aws(['lambda', 'create-function', '--function-name', NAMES.workerFunction,
    ...settings, '--architectures', 'x86_64', '--zip-file', 'fileb://' + packagePath]);
  aws(['lambda', 'wait', 'function-active-v2', '--function-name', NAMES.workerFunction], { json: false });
} else {
  aws(['lambda', 'update-function-configuration', '--function-name', NAMES.workerFunction, ...settings]);
  aws(['lambda', 'wait', 'function-updated-v2', '--function-name', NAMES.workerFunction], { json: false });
  aws(['lambda', 'update-function-code', '--function-name', NAMES.workerFunction,
    '--zip-file', 'fileb://' + packagePath]);
  aws(['lambda', 'wait', 'function-updated-v2', '--function-name', NAMES.workerFunction], { json: false });
}

pass(`billing worker ${NAMES.workerFunction} deployed.`);

// ---- Step Functions state machine
const definition = privateFile('community-monthly-close.asl.json',
  renderTemplate('monthly-close.asl.json', { WORKER_ARN: workerArn, TOPIC_ARN: topicArn }));
const machines = aws(['stepfunctions', 'list-state-machines']).stateMachines || [];
const machineArn = ARNS.stateMachine();

if (machines.some((machine) => machine.stateMachineArn === machineArn)) {
  aws(['stepfunctions', 'update-state-machine', '--state-machine-arn', machineArn,
    '--definition', definition.uri, '--role-arn', ARNS.role(NAMES.workflowRole)]);
} else {
  aws(['stepfunctions', 'create-state-machine', '--name', NAMES.stateMachine,
    '--definition', definition.uri, '--role-arn', ARNS.role(NAMES.workflowRole),
    '--type', 'STANDARD']);
}

pass(`state machine ${NAMES.stateMachine} deployed.`);

// ---- EventBridge Scheduler (Africa/Cairo)
const groups = aws(['scheduler', 'list-schedule-groups']).ScheduleGroups || [];

if (!groups.some((group) => group.Name === NAMES.scheduleGroup)) {
  aws(['scheduler', 'create-schedule-group', '--name', NAMES.scheduleGroup]);
}

const schedules = [
  {
    name: NAMES.monthlySchedule,
    description: 'Monthly close on the 1st at 06:00 Cairo time',
    expression: 'cron(0 6 1 * ? *)',
    target: { Arn: machineArn, Input: JSON.stringify({ billingPeriod: 'auto' }) }
  },
  {
    name: NAMES.dailySchedule,
    description: 'Daily overdue reminder at 09:00 Cairo time',
    expression: 'cron(0 9 * * ? *)',
    target: { Arn: workerArn, Input: JSON.stringify({ action: 'overdueReminder' }) }
  }
];

for (const schedule of schedules) {
  const target = privateFile(`schedule-${schedule.name}.json`, {
    ...schedule.target,
    RoleArn: ARNS.role(NAMES.schedulerRole),
    RetryPolicy: { MaximumRetryAttempts: 2, MaximumEventAgeInSeconds: 3600 }
  });
  const exists = aws(['scheduler', 'get-schedule', '--name', schedule.name,
    '--group-name', NAMES.scheduleGroup], { allowMissing: true });

  aws(['scheduler', exists ? 'update-schedule' : 'create-schedule',
    '--name', schedule.name,
    '--group-name', NAMES.scheduleGroup,
    '--description', schedule.description,
    '--schedule-expression', schedule.expression,
    '--schedule-expression-timezone', 'Africa/Cairo',
    '--flexible-time-window', 'Mode=OFF',
    '--state', 'ENABLED',
    '--target', target.uri]);

  pass(`schedule ${schedule.name} set: ${schedule.expression} Africa/Cairo.`);
}

// ---- Smoke test: the worker can read its secret and the database.
const responsePath = resolve(deploymentDirectory, 'community-worker-response.json');
const payload = privateFile('community-worker-event.json', {
  action: 'summarizePeriod',
  input: { billingPeriod: 'auto' }
});
const metadata = aws(['lambda', 'invoke', '--function-name', NAMES.workerFunction,
  '--payload', 'fileb://' + payload.path, '--cli-read-timeout', '120', responsePath]);

if (metadata.FunctionError) {
  throw new Error('Billing worker smoke test failed. Inspect .deployment/community-worker-response.json locally.');
}

pass('billing worker smoke test succeeded.');
