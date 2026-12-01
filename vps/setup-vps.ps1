<#
  Verdict Ollama Proxy - Windows Server 2022 Setup Script ($0)
  Installs/verifies Node.js + cloudflared, creates %USERPROFILE%\.verdict-ai\config.json
  with a fresh 32-byte random PROXY_SECRET, and optionally installs a background
  Scheduled Task ("VerdictOllamaProxy") for minimal-RAM 24/7 operation.
#>
[CmdletBinding()]
param(
  [string]$OllamaUrl = "http://100.95.210.106:11434",
  [int]$Port = 11435,
  [string]$RegisterUrl = "",
  [switch]$InstallTask
)

$ErrorActionPreference = "Stop"
$InstallDir = Join-Path $env:USERPROFILE ".verdict-ai"
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

Write-Host "[1/5] Checking Node.js..." -ForegroundColor Cyan
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    Write-Host "Installing Node.js LTS via winget..."
    winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
  } else {
    throw "Node.js not found. Install Node.js LTS (https://nodejs.org/) and re-run."
  }
}
Write-Host ("  Node: " + (& node -v))

Write-Host "[2/5] Checking cloudflared..." -ForegroundColor Cyan
if (-not (Get-Command cloudflared -ErrorAction SilentlyContinue)) {
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    Write-Host "Installing Cloudflare.cloudflared via winget..."
    winget install --id Cloudflare.cloudflared -e --accept-package-agreements --accept-source-agreements
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
  } else {
    Write-Host "Downloading cloudflared-windows-amd64.exe..."
    $cfExe = Join-Path $InstallDir "cloudflared.exe"
    Invoke-WebRequest -Uri "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe" -OutFile $cfExe
  }
}

Write-Host "[3/5] Installing proxy scripts into $InstallDir..." -ForegroundColor Cyan
$ScriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
foreach ($f in @("verdict-ollama-proxy.mjs", "start-verdict-ai.ps1")) {
  $src = Join-Path $ScriptRoot $f
  $dst = Join-Path $InstallDir $f
  if (Test-Path $src) {
    if ($src -ne $dst) { Copy-Item -Force $src $dst }
  } else {
    $rawUrl = "https://raw.githubusercontent.com/sl1n137956/betting-lab/main/vps/$f"
    Invoke-WebRequest -Uri $rawUrl -OutFile $dst
  }
}

Write-Host "[4/5] Writing config.json..." -ForegroundColor Cyan
$ConfigPath = Join-Path $InstallDir "config.json"
if (Test-Path $ConfigPath) {
  $cfg = Get-Content $ConfigPath -Raw | ConvertFrom-Json
  if (-not $cfg.secret -or $cfg.secret.Length -lt 24) {
    $bytes = New-Object byte[] 32
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $cfg | Add-Member -Force -NotePropertyName secret -NotePropertyValue ([BitConverter]::ToString($bytes).Replace("-","").ToLower())
  }
  if ($OllamaUrl) { $cfg.ollamaUrl = $OllamaUrl }
  if ($Port) { $cfg.port = $Port }
  if ($RegisterUrl) { $cfg | Add-Member -Force -NotePropertyName registerUrl -NotePropertyValue $RegisterUrl }
} else {
  $bytes = New-Object byte[] 32
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $secret = [BitConverter]::ToString($bytes).Replace("-","").ToLower()
  $cfg = [ordered]@{
    ollamaUrl   = $OllamaUrl
    port        = $Port
    secret      = $secret
    registerUrl = $RegisterUrl
  }
}
$cfg | ConvertTo-Json -Depth 4 | Set-Content -Path $ConfigPath -Encoding UTF8

Write-Host "[5/5] Testing Tailscale connectivity to Ollama ($($cfg.ollamaUrl)/api/tags)..." -ForegroundColor Cyan
try {
  $tags = Invoke-RestMethod -Uri "$($cfg.ollamaUrl.TrimEnd('/'))/api/tags" -TimeoutSec 6
  $names = ($tags.models | ForEach-Object { $_.name }) -join ", "
  Write-Host "  Ollama reachable! Models: $names" -ForegroundColor Green
} catch {
  Write-Warning "Could not reach Ollama at $($cfg.ollamaUrl)/api/tags right now. Make sure Main PC + Tailscale + Ollama are running."
}

if ($InstallTask) {
  $psExe = (Get-Command powershell.exe).Source
  $startScript = Join-Path $InstallDir "start-verdict-ai.ps1"
  $action = New-ScheduledTaskAction -Execute $psExe -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$startScript`""
  $trigger = New-ScheduledTaskTrigger -AtLogOn
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 3650)
  Register-ScheduledTask -TaskName "VerdictOllamaProxy" -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
  Write-Host "  Scheduled Task 'VerdictOllamaProxy' registered." -ForegroundColor Green
}

Write-Host ""
Write-Host "=== Setup complete ===" -ForegroundColor Green
Write-Host "Config path : $ConfigPath"
Write-Host "Proxy Secret: $($cfg.secret)" -ForegroundColor Yellow
Write-Host "Next step   : powershell -ExecutionPolicy Bypass -File `"$InstallDir\start-verdict-ai.ps1`""
