param(
    [switch]$Rotate
)

# One command for the maintenance -> community announcement-draft
# integration on a local Floci:
#   1. configure the key, secrets and Lambda settings (refuses if anything is missing)
#   2. deploy the current maintenance and community code
#   3. verify through both API Gateways
# Database connections are not changed. Nothing secret is printed.
$ErrorActionPreference = "Stop"
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path
Push-Location $projectRoot

try {
    $configure = Join-Path $PSScriptRoot "configure-announcement-drafts.mjs"

    if ($Rotate) { node $configure --rotate } else { node $configure }
    if ($LASTEXITCODE -ne 0) { throw "Configuration stopped; see the message above." }

    # Community code from this checkout must be able to read the way the
    # deployed community loads its credentials.
    $communityVariables = aws lambda get-function-configuration `
        --function-name compound-community `
        --query "Environment.Variables" --output json `
        --profile floci --endpoint-url http://127.0.0.1:4566 --region us-east-1 --no-cli-pager | ConvertFrom-Json
    $usesSecrets = $null -ne $communityVariables.COMMUNITY_DATABASE_SECRET_ID
    $canReadSecrets = Test-Path (Join-Path $projectRoot "services/community/src/config/loadRuntimeSecrets.js")

    if ($usesSecrets -and -not $canReadSecrets) {
        throw "The deployed community loads its credentials from Secrets Manager, but this checkout cannot. Deploy community from a branch that includes its Secrets Manager support."
    }

    & (Join-Path $PSScriptRoot "update.ps1")
    & (Join-Path $projectRoot "infra/community/update.ps1")

    node $configure --verify
    if ($LASTEXITCODE -ne 0) { throw "Verification failed; see the messages above." }

    Write-Host "PASS: announcement-draft integration is configured and deployed."
}
finally {
    Pop-Location
}
