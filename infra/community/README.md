# Community service on local Floci

Deploys the community service on a local Floci. The service covers fees,
payments and announcements. It runs as its own Lambda behind its own API
Gateway, with the same structure as `infra/maintenance`, and uses 10 AWS
services.

## Architecture

```
browser ──► API Gateway ──► Lambda compound-community ──► Neon (community_app)
                                   │  │  │
            Secrets Manager ◄──────┘  │  └──► SNS compound-community-events
            (KMS-encrypted)           ▼
                              S3 compound-community-documents (SSE-KMS)

EventBridge Scheduler ──► Step Functions compound-community-monthly-close
        │                      │ ├─► Lambda billing worker (summary, statement → S3)
        │                      │ └─► SNS (reminder, summary, failure)
        └──────────────────────────► Lambda billing worker (daily overdue reminder → SNS)
```

| # | Service | Resource | Purpose |
| --- | --- | --- | --- |
| 1 | Lambda | `compound-community` (API), `compound-community-billing-worker` | API; scheduled billing jobs |
| 2 | API Gateway | `compound-community-api`, stage `dev` | public entry point (`{proxy+}` → Lambda proxy) |
| 3 | IAM | 4 roles, one inline policy each | least privilege per component (see below) |
| 4 | CloudWatch Logs | `/aws/lambda/compound-community`, `/aws/lambda/compound-community-billing-worker` (14 days) | function logs |
| 5 | KMS | `alias/compound-community` (rotation on) | encrypts S3 objects, the SNS topic and the secrets |
| 6 | Secrets Manager | `compound/community/database`, `compound/community/identity` | runtime credentials; nothing secret is in the Lambda environment |
| 7 | S3 | `compound-community-documents` (private, SSE-KMS, versioned) | payment receipts (`receipts/`) and monthly statements (`statements/`) |
| 8 | SNS | `compound-community-events` (KMS-encrypted) | events: payments, invoices, announcements, statements, overdue reminders |
| 9 | Step Functions | `compound-community-monthly-close` | monthly close with retries and failure notification |
| 10 | EventBridge Scheduler | group `compound-community` | monthly close (1st, 06:00 Cairo) and daily overdue reminder (09:00 Cairo) |

### API features using these services

- `GET /api/v1/invoices/:id/payments/:paymentId/receipt` (ADMIN, or the RESIDENT
  of that unit) creates the receipt PDF in S3 once and returns a download link
  that is valid for 5 minutes.
- `POST /api/v1/admin/statements` `{ "billingPeriod": "YYYY-MM" }` (ADMIN)
  writes the CSV statement for that month to S3.
- `GET /api/v1/admin/statements/:billingPeriod` (ADMIN) returns a 5-minute
  download link, or `404 STATEMENT_NOT_FOUND`.
- These requests publish an SNS event before they respond:
  - recording a payment;
  - generating invoices that create new rows;
  - approving an announcement;
  - building a statement.

  Events carry identifiers and amounts only. Publishing is best-effort: the
  database change is already committed, so a failure is logged and never fails
  the request.

### Monthly close (Step Functions)

1. **`SummarizePeriod`** totals the closing month. On a schedule that is the
   previous Cairo month; a manual run can pass `{"billingPeriod":"YYYY-MM"}`.
   It also checks whether the next month's invoices exist.
2. **`BuildStatement`** writes `statements/<month>.csv`.
3. If the next month has no invoices, an `INVOICES_NOT_GENERATED` reminder is
   published.
4. **`PublishSummary`** sends `MONTHLY_CLOSE` to SNS.

Each Lambda step retries twice with backoff. Any failure is caught and published as
`MONTHLY_CLOSE_FAILED` before the execution fails.

The workflow does **not** generate invoices: the identity contract only lists
active units for an ADMIN session, so invoice generation stays an admin action.

### Least privilege

| Role | Trusted by | Allowed |
| --- | --- | --- |
| `compound-community-lambda-role` | `lambda.amazonaws.com` | own logs; read both secrets; KMS `Decrypt`/`GenerateDataKey` on the community key; S3 `Get`/`Put` on `receipts/*` and `statements/*`, `ListBucket` (to tell missing objects apart); `sns:Publish` on the topic |
| `compound-community-worker-role` | `lambda.amazonaws.com` | own logs; read the **database** secret only; KMS as above; S3 `PutObject` on `statements/*` only; `sns:Publish` |
| `compound-community-workflow-role` | `states.amazonaws.com` | invoke the billing worker; `sns:Publish`; KMS for the encrypted topic |
| `compound-community-scheduler-role` | `scheduler.amazonaws.com` (own account only) | start the monthly close; invoke the billing worker |

Other protections:
- The bucket policy refuses uploads that do not use SSE-KMS, and public
  access is blocked.
- The topic policy lists the community roles as the only publishers.
- No role has DynamoDB access, and community never reads the identity session
  tables.

## Prerequisites

- **Floci:** running on `http://127.0.0.1:4566`, joined to `compound-network`
  under the hostname `floci`, with an AWS CLI profile `floci`.
- **Maintenance:** deployed with `infra/maintenance`, so that
  `.deployment/maintenance-api-id.txt` exists.
- **`services/community/.env`:** provides the values that are copied into
  Secrets Manager:
  - `DATABASE_URL`, connecting as `community_app`;
  - `AUTH_SERVICE_KEY`;
  - optionally `MAINTENANCE_AUTH_KEY`. Without it, the internal drafts endpoint
    answers 503.

## Commands (PowerShell, from the repository root, in this order)

```powershell
node ./infra/community/provision-kms.mjs        # KMS key + alias, rotation
node ./infra/community/provision-documents.mjs  # S3 bucket: private, SSE-KMS, versioning, bucket policy
node ./infra/community/provision-events.mjs     # SNS topic, KMS-encrypted, publisher policy
./infra/community/provision-foundation.ps1      # 4 IAM roles + inline policies, log groups
node ./infra/community/provision-secrets.mjs    # Secrets Manager (from services/community/.env)
./infra/community/deploy-lambda.ps1             # environments, package, API Lambda, health
node ./infra/community/configure-gateway.mjs    # API Gateway, invoke permission, deploy, health
node ./infra/community/deploy-workflow.mjs      # billing worker, Step Functions, Scheduler, smoke test
./infra/community/update.ps1                    # later: code-only redeploy of both Lambdas
```

Every script can be run again safely. Resource ids are kept in
`.deployment/community-resources.json`.

- **Secret values:** they are written to a private temporary file only while
  the CLI runs, then deleted. They are never printed.
- **Lambda environments:** they hold secret references only.
  `prepare-environment.mjs` stops the deployment if a connection string or
  service key would reach them.
- **Identity URL:** inside Lambda, `IDENTITY_BASE_URL` is
  `http://floci:4566/restapis/<maintenance-api-id>/dev/_user_request_`.
- **Download links:** they are signed for `http://127.0.0.1:4566` so the
  browser can open them. Set `FLOCI_LAMBDA_ENDPOINT` or `FLOCI_PUBLIC_ENDPOINT`
  to change these addresses.

`.deployment/` is git-ignored.

## Frontend through the gateways

`frontend/vite.config.js` reads these optional variables from the git-ignored
`frontend/.env`:

```
MAINTENANCE_PROXY_TARGET=http://127.0.0.1:4566
MAINTENANCE_PROXY_PREFIX=/restapis/<maintenance-api-id>/dev/_user_request_/api/v1
COMMUNITY_PROXY_TARGET=http://127.0.0.1:4566
COMMUNITY_PROXY_PREFIX=/restapis/<community-api-id>/dev/_user_request_/api/v1
```

Without them, the proxies use the local Express services on ports 3001 and
3003. Locally, without AWS settings, receipts and statements answer
`503 DOCUMENTS_UNAVAILABLE` and events are skipped.

## Known Floci behaviour

These were observed on Floci 2.5.0 with IAM enforcement on.

- **Log writes are not verified.** `logs:PutLogEvents` is evaluated against
  `resource=*`, so a role scoped to its own log group is denied, and the
  maintenance role is denied too. Lambda stdout is not forwarded to
  CloudWatch Logs either. The policies keep the scoped ARNs that are correct
  on AWS.
- **EventBridge Scheduler fires on time but does not check the target role.**
  A schedule whose role lacks `states:StartExecution` still started the state
  machine. On Floci, the scheduler role is therefore documentation only.
- **Step Functions does use the state machine role.** A machine whose role
  lacks `sns:Publish` failed with `States.Permissions`.
- **S3 does not authenticate unsigned requests.** The public access block is
  on and the policy status is "not public", yet an anonymous request can list
  buckets and read objects. A presigned link also still works after its
  `X-Amz-Expires` value is changed. On Floci, the 5-minute link lifetime and
  the privacy of the bucket are therefore not enforced; on AWS both requests
  are refused. Signed requests are checked: roles are limited to their
  prefixes, and uploads without SSE-KMS are refused.
