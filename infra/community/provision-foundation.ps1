param(
    [string]$Profile = "floci",
    [string]$Endpoint = "http://127.0.0.1:4566"
)

# Roles and log groups for community. Run after provision-kms.mjs, because
# the role policies are rendered with the community KMS key ARN.
# Community needs no DynamoDB tables: it reaches identity only through the
# maintenance API (introspection), never the session tables directly.
$ErrorActionPreference = "Stop"

$env:FLOCI_DEPLOY_PROFILE = $Profile
$env:FLOCI_DEPLOY_ENDPOINT = $Endpoint

node (Join-Path $PSScriptRoot "provision-iam.mjs")

if ($LASTEXITCODE -ne 0) {
    throw "Role provisioning failed."
}

$awsOptions = @(
    "--profile", $Profile,
    "--endpoint-url", $Endpoint,
    "--region", "us-east-1",
    "--output", "json",
    "--no-cli-pager"
)

function Invoke-Floci {
    param([string[]]$CliArgs)

    $result = & aws @CliArgs @awsOptions

    if ($LASTEXITCODE -ne 0) {
        throw "Floci command failed: $($CliArgs[0]) $($CliArgs[1])"
    }

    $text = $result -join "`n"

    if (-not [string]::IsNullOrWhiteSpace($text)) {
        return ($text | ConvertFrom-Json)
    }
}

foreach ($logGroupName in @(
    "/aws/lambda/compound-community",
    "/aws/lambda/compound-community-billing-worker"
)) {
    $groups = Invoke-Floci -CliArgs @(
        "logs", "describe-log-groups",
        "--log-group-name-prefix", $logGroupName
    )

    if (@($groups.logGroups.logGroupName) -notcontains $logGroupName) {
        Invoke-Floci -CliArgs @(
            "logs", "create-log-group",
            "--log-group-name", $logGroupName
        ) | Out-Null
    }

    Invoke-Floci -CliArgs @(
        "logs", "put-retention-policy",
        "--log-group-name", $logGroupName,
        "--retention-in-days", "14"
    ) | Out-Null

    Write-Host "PASS: log group $logGroupName configured (14-day retention)."
}

Write-Host "Community foundation provisioning completed."
