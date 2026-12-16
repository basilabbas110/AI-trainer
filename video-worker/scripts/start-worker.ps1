# Runs the video analysis worker on this Windows PC (no Docker needed).
# First run: creates a Python environment, installs packages, downloads FFmpeg and the
# MediaPipe pose models (about 5 minutes). Later runs start in a few seconds.
# Settings come from ..\..\.env (the project .env); video-worker\.env overrides them.
param([switch]$SetupOnly)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # Windows PowerShell downloads are very slow with the progress bar on
$Worker = Split-Path -Parent $PSScriptRoot
$Root = Split-Path -Parent $Worker
Set-Location $Worker
$Host.UI.RawUI.WindowTitle = 'AI Trainer - video worker'

function Say($text, $color = 'Cyan') { Write-Host $text -ForegroundColor $color }
function Fail($text) {
    Write-Host ''
    Write-Host "ERROR: $text" -ForegroundColor Red
    Read-Host 'Press Enter to close'
    exit 1
}

# ---------------------------------------------------------------- Python
$py = $null
foreach ($v in '3.12', '3.11', '3.10') {
    try { $p = (& py "-$v" -c 'import sys; print(sys.executable)' 2>$null); if ($LASTEXITCODE -eq 0 -and $p) { $py = $p.Trim(); break } } catch {}
}
if (-not $py) { Fail 'Python 3.10-3.12 is needed (MediaPipe does not support newer versions yet). Install Python 3.12 from https://www.python.org/downloads/ and run this again.' }

$venvPy = Join-Path $Worker '.venv\Scripts\python.exe'
if (-not (Test-Path $venvPy)) {
    Say 'Creating Python environment (first run only)...'
    & $py -m venv (Join-Path $Worker '.venv')
    if ($LASTEXITCODE -ne 0) { Fail 'Could not create the Python environment.' }
}

# Install packages when requirements.txt changed since the last install
$req = Join-Path $Worker 'requirements.txt'
$stamp = Join-Path $Worker '.venv\requirements.hash'
$hash = (Get-FileHash $req -Algorithm SHA256).Hash
if (-not (Test-Path $stamp) -or (Get-Content $stamp -Raw).Trim() -ne $hash) {
    Say 'Installing Python packages (first run takes a few minutes)...'
    & $venvPy -m pip install --disable-pip-version-check -q --upgrade pip
    & $venvPy -m pip install --disable-pip-version-check -q -r $req
    if ($LASTEXITCODE -ne 0) { Fail 'Installing Python packages failed. Check your internet connection and try again.' }
    Set-Content -Path $stamp -Value $hash
}

# ---------------------------------------------------------------- FFmpeg
$tools = Join-Path $Worker 'tools'
$ffBin = Get-ChildItem -Path $tools -Filter ffmpeg.exe -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue) -and -not $ffBin) {
    Say 'Downloading FFmpeg (first run only)...'
    New-Item -ItemType Directory -Force $tools | Out-Null
    $zip = Join-Path $tools 'ffmpeg.zip'
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -UseBasicParsing -Uri 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip' -OutFile $zip
    Expand-Archive -Path $zip -DestinationPath $tools -Force
    Remove-Item $zip
    $ffBin = Get-ChildItem -Path $tools -Filter ffmpeg.exe -Recurse | Select-Object -First 1
    if (-not $ffBin) { Fail 'FFmpeg download failed.' }
}
if ($ffBin) { $env:PATH = "$($ffBin.DirectoryName);$env:PATH" }

# ---------------------------------------------------------------- pose models
$models = Join-Path $Worker 'models'
New-Item -ItemType Directory -Force $models | Out-Null
foreach ($v in 'full', 'lite') {
    $f = Join-Path $models "pose_landmarker_$v.task"
    if (-not (Test-Path $f)) {
        Say "Downloading MediaPipe pose model ($v)..."
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest -UseBasicParsing -OutFile $f -Uri "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_$v/float16/latest/pose_landmarker_$v.task"
    }
}

# ---------------------------------------------------------------- settings
function Import-DotEnv($path) {
    if (-not (Test-Path $path)) { return }
    foreach ($line in Get-Content $path -Encoding UTF8) {
        $t = $line.Trim()
        if (-not $t -or $t.StartsWith('#') -or -not $t.Contains('=')) { continue }
        $k, $v = $t.Split('=', 2)
        $v = $v.Trim().Trim('"').Trim("'")
        if ($v) { Set-Item -Path "Env:$($k.Trim())" -Value $v }
    }
}
Import-DotEnv (Join-Path $Root '.env')
Import-DotEnv (Join-Path $Worker '.env')
foreach ($k in 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'OPENAI_API_KEY') {
    if (-not (Test-Path "Env:$k")) { Fail "$k is missing. Add it to $Root\.env" }
}
if (-not $env:OPENAI_API_KEY.StartsWith('sk-') -or ($env:OPENAI_API_KEY -match '[^\x21-\x7E]')) {
    Start-Process notepad.exe (Join-Path $Worker '.env')
    Fail "The OpenAI key is missing or invalid. Paste your real key (it starts with sk-) after OPENAI_API_KEY= in the file that just opened ($Worker\.env), save it, and run this again."
}
if (-not $env:POSE_MODEL) { $env:POSE_MODEL = 'full' }   # this PC is fast enough for the accurate model
$env:POSE_MODEL_PATH = Join-Path $models "pose_landmarker_$($env:POSE_MODEL).task"
if (-not $env:POLL_SECONDS) { $env:POLL_SECONDS = '2' }
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'

if ($SetupOnly) { Say 'Setup complete.' 'Green'; exit 0 }

# ---------------------------------------------------------------- run (restarts after a crash)
Say ''
Say 'Video worker is running. Keep this window open - closing it stops video analysis.' 'Green'
Say 'Videos sent on WhatsApp are analysed here and the results are sent back automatically.' 'Green'
Say ''
while ($true) {
    & $venvPy -u (Join-Path $Worker 'worker.py')
    Say 'Worker stopped - restarting in 10 seconds (close this window to stop).' 'Yellow'
    Start-Sleep -Seconds 10
}
