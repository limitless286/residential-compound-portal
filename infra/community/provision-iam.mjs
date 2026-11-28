// Creates or updates the four community roles. Each role trusts exactly
// one AWS service and carries exactly one inline policy rendered from its
// template in this folder; managed policies are never attached.
import { resolve } from 'node:path';
import {
  NAMES,
  aws,
  infraDirectory,
  pass,
  privateFile,
  renderTemplate,
  requireResource
} from './lib/floci.mjs';

const kmsKeyArn = requireResource('kmsKeyArn');

const ROLES = [
  { role: NAMES.apiRole, trust: 'trust-policy.json', policyName: 'compound-community-runtime', template: 'runtime-policy.json' },
  { role: NAMES.workerRole, trust: 'trust-policy.json', policyName: 'compound-community-worker', template: 'worker-policy.json' },
  { role: NAMES.workflowRole, trust: 'workflow-trust-policy.json', policyName: 'compound-community-workflow', template: 'workflow-policy.json' },
  { role: NAMES.schedulerRole, trust: 'scheduler-trust-policy.json', policyName: 'compound-community-scheduler', template: 'scheduler-policy.json' }
];

const existing = new Set((aws(['iam', 'list-roles']).Roles || []).map((role) => role.RoleName));

for (const { role, trust, policyName, template } of ROLES) {
  const trustUri = 'file://' + resolve(infraDirectory, trust);

  if (existing.has(role)) {
    aws(['iam', 'update-assume-role-policy', '--role-name', role, '--policy-document', trustUri], { json: false });
  } else {
    aws(['iam', 'create-role', '--role-name', role, '--assume-role-policy-document', trustUri]);
  }

  const policy = privateFile(`policy-${policyName}.json`,
    renderTemplate(template, { KMS_KEY_ARN: kmsKeyArn }));

  aws(['iam', 'put-role-policy', '--role-name', role,
    '--policy-name', policyName, '--policy-document', policy.uri], { json: false });

  const inline = aws(['iam', 'list-role-policies', '--role-name', role]).PolicyNames || [];
  const attached = aws(['iam', 'list-attached-role-policies', '--role-name', role]).AttachedPolicies || [];

  if (inline.length !== 1 || inline[0] !== policyName || attached.length !== 0) {
    throw new Error(`Unexpected policies on ${role}. Review before continuing.`);
  }

  pass(`role ${role} has exactly one inline policy (${policyName}).`);
}
