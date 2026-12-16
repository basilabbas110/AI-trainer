# Deploys the video worker to Google Cloud Run (scale to zero: nothing runs, nothing is billed while idle).
#   powershell -ExecutionPolicy Bypass -File video-worker\scripts\deploy-cloudrun.ps1 -Project <gcp-project-id>
# Needs: gcloud installed and logged in (gcloud auth login), billing enabled on the project.
# Settings come from the project .env and video-worker\.env. The env file sent to Cloud Run is
# written to a temp file and deleted afterwards; .env files are never uploaded (.gcloudignore).
param(
    [Parameter(Mandatory = $true)][string]$Project,
    [string]$Region = 'us-central1',
    [string]$Service = 'ai-trainer-video-worker'
)
$ErrorActionPreference = 'Stop'
$Worker = Split-Path -Parent $PSScriptRoot
$Root = Split-Path -Parent $Worker

function Read-DotEnv($path) {
    $h = @{}
    if (Test-Path $path) {
        foreach ($line in Get-Content $path -Encoding UTF8) {
            $t = $line.Trim()
            if (-not $t -or $t.StartsWith('#') -or -not $t.Contains('=')) { continue }
            $k, $v = $t.Split('=', 2)
            $v = $v.Trim().Trim('"').Trim("'")
            if ($v) { $h[$k.Trim()] = $v }
        }
    }
    return $h
}
$envs = Read-DotEnv (Join-Path $Root '.env')
$local = Read-DotEnv (Join-Path $Worker '.env')
foreach ($k in $local.Keys) { $envs[$k] = $local[$k] }

foreach ($k in 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'OPENAI_API_KEY') {
    if (-not $envs[$k]) { throw "$k is missing in .env / video-worker\.env" }
}
if (-not $envs['OPENAI_API_KEY'].StartsWith('sk-')) { throw 'OPENAI_API_KEY does not look like a real key (sk-...)' }

# Shared secret between the server (VIDEO_WORKER_WAKE_TOKEN) and the worker (WORKER_SECRET).
# Generated once and kept in video-worker\.env so redeploys keep the same value.
if (-not $envs['WORKER_SECRET']) {
    $bytes = New-Object byte[] 32
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $envs['WORKER_SECRET'] = ([BitConverter]::ToString($bytes) -replace '-', '').ToLower()
    Add-Content -Path (Join-Path $Worker '.env') -Value "WORKER_SECRET=$($envs['WORKER_SECRET'])" -Encoding UTF8
}

$keep = 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_MODEL', 'OPENAI_VISION_MODEL',
        'OPENAI_TRANSCRIBE_MODEL', 'OPENAI_REPORT_MODEL', 'WHATSAPP_PROVIDER', 'WHATSAPP_TOKEN', 'PHONE_NUMBER_ID',
        'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_API_VERSION', 'WHAPI_TOKEN', 'WHAPI_API_URL', 'DASHBOARD_URL',
        'CLIENT_VIDEO_NOTIFICATIONS', 'VIDEO_AUDIO_TRANSCRIPTION', 'MAX_VIDEO_MB', 'MAX_VIDEO_UPLOAD_SECONDS',
        'MAX_VIDEO_SECONDS', 'ANALYSIS_FPS', 'POSE_MODEL', 'WORKER_SECRET'
$yaml = New-Object System.Text.StringBuilder
foreach ($k in $keep) {
    if ($envs[$k]) { [void]$yaml.AppendLine("${k}: '$($envs[$k].Replace("'", "''"))'") }
}
[void]$yaml.AppendLine("WORKER_MODE: 'http'")
$tmp = Join-Path ([IO.Path]::GetTempPath()) "cloudrun-env-$([guid]::NewGuid()).yaml"
[IO.File]::WriteAllText($tmp, $yaml.ToString(), (New-Object System.Text.UTF8Encoding($false)))

try {
    Write-Host "Enabling Cloud Run, Cloud Build and Artifact Registry in $Project ..." -ForegroundColor Cyan
    gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com --project $Project
    if ($LASTEXITCODE -ne 0) { throw 'Enabling the APIs failed (is billing enabled on the project?)' }

    Write-Host 'Building and deploying (the first build takes about 5-10 minutes) ...' -ForegroundColor Cyan
    # Request-based billing (CPU only while a request is open) keeps idle cost at zero.
    # concurrency 1: one analysis per instance; max 3 instances analyse videos in parallel.
    gcloud run deploy $Service --project $Project --region $Region --source $Worker `
        --env-vars-file $tmp --allow-unauthenticated --cpu 2 --memory 2Gi --concurrency 1 `
        --min-instances 0 --max-instances 3 --timeout 3600 --cpu-boost --quiet
    if ($LASTEXITCODE -ne 0) { throw 'Deploy failed - see the messages above.' }
} finally {
    Remove-Item $tmp -ErrorAction SilentlyContinue
}

$url = (gcloud run services describe $Service --project $Project --region $Region --format 'value(status.url)').Trim()
Write-Host ''
Write-Host 'Deployed.' -ForegroundColor Green
Write-Host "Health check: $url/"
Write-Host ''
Write-Host 'Add these two to Render > your server > Environment:' -ForegroundColor Yellow
Write-Host "  VIDEO_WORKER_WAKE_URL   = $url/wake"
Write-Host "  VIDEO_WORKER_WAKE_TOKEN = (the WORKER_SECRET value in video-worker\.env)"
