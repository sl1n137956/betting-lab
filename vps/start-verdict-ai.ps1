<#
  Starts Verdict's 127.0.0.1 Ollama proxy (low-RAM Node.js) + Cloudflare Quick Tunnel.
  Keeps both alive, writes live URL to %USERPROFILE%\.verdict-ai\tunnel-url.txt,
  and automatically pushes the HTTPS tunnel URL to registerUrl when configured.
#>
$ErrorActionPreference = "Stop"
$InstallDir = Join-Path $env:USERPROFILE ".verdict-ai"
$ConfigPath = Join-Path $InstallDir "config.json"
if (-not (Test-Path $ConfigPath)) {
  throw "Missing $ConfigPath. Run setup-vps.ps1 first."
}
$cfg = Get-Content $ConfigPath -Raw | ConvertFrom-Json
if (-not $cfg.secret -or $cfg.secret.Length -lt 16) {
  throw "Invalid secret in $ConfigPath."
}

$Port = if ($cfg.port) { [int]$cfg.port } else { 11435 }
$OllamaUrl = if ($cfg.ollamaUrl) { [string]$cfg.ollamaUrl } else { "http://100.95.210.106:11434" }
$RegisterUrl = if ($cfg.registerUrl) { [string]$cfg.registerUrl } else { "" }

$cfCmd = Get-Command cloudflared -ErrorAction SilentlyContinue
$cfExe = if ($cfCmd) { $cfCmd.Source } else { Join-Path $InstallDir "cloudflared.exe" }
if (-not (Test-Path $cfExe)) {
  throw "cloudflared not found. Run setup-vps.ps1 first."
}

$env:BIND_HOST = "127.0.0.1"
$env:PORT = "$Port"
$env:OLLAMA_BASE_URL = $OllamaUrl
$env:PROXY_SECRET = $cfg.secret

$proxyScript = Join-Path $InstallDir "verdict-ollama-proxy.mjs"
$proxyLog = Join-Path $InstallDir "proxy.log"
$proxyErrLog = Join-Path $InstallDir "proxy.err.log"
$cfLog = Join-Path $InstallDir "cloudflared.log"
$urlFile = Join-Path $InstallDir "tunnel-url.txt"

function Register-TunnelUrl([string]$url) {
  if (-not $RegisterUrl) { return $false }
  try {
    $headers = @{ "Authorization" = "Bearer $($cfg.secret)"; "Content-Type" = "application/json" }
    $body = (@{ url = $url } | ConvertTo-Json -Compress)
    $resp = Invoke-RestMethod -Method Post -Uri $RegisterUrl -Headers $headers -Body $body -TimeoutSec 10
    if ($resp.ok) {
      Write-Host "[verdict-ai] Registered live tunnel URL with Verdict backend." -ForegroundColor Green
      return $true
    }
  } catch {
    Write-Warning "[verdict-ai] Auto-register waiting (save Proxy Secret in Verdict Settings -> Ask Verdict AI first): $($_.Exception.Message)"
  }
  return $false
}

function Start-ProxyProc {
  Write-Host "[verdict-ai] Starting Node proxy on 127.0.0.1:$Port -> $OllamaUrl ..." -ForegroundColor Cyan
  return Start-Process -FilePath "node" -ArgumentList @("--max-old-space-size=96", "`"$proxyScript`"") -NoNewWindow -PassThru -RedirectStandardOutput $proxyLog -RedirectStandardError $proxyErrLog
}

function Start-CfProc {
  if (Test-Path $cfLog) { Remove-Item -Force $cfLog }
  Write-Host "[verdict-ai] Starting Cloudflare Quick Tunnel (HTTPS -> 127.0.0.1:$Port)..." -ForegroundColor Cyan
  return Start-Process -FilePath $cfExe -ArgumentList @("tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:$Port", "--logfile", "`"$cfLog`"") -NoNewWindow -PassThru
}

$proxyProc = Start-ProxyProc
Start-Sleep -Milliseconds 800
if ($proxyProc.HasExited) {
  throw "Proxy exited immediately. Check $proxyLog and $proxyErrLog."
}

try {
  $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -Headers @{ "Authorization" = "Bearer $($cfg.secret)" } -TimeoutSec 8
  Write-Host "[verdict-ai] Local proxy healthy (RSS: $($h.rssMb) MB, Ollama online: $($h.ollamaOnline))." -ForegroundColor Green
} catch {
  Write-Warning "[verdict-ai] Local proxy health check warning: $($_.Exception.Message)"
}

$cfProc = Start-CfProc
$lastUrl = ""
$registered = $false

try {
  while ($true) {
    if ($proxyProc.HasExited) {
      Write-Warning "[verdict-ai] Node proxy exited; restarting in 3s..."
      Start-Sleep -Seconds 3
      $proxyProc = Start-ProxyProc
    }
    if ($cfProc.HasExited) {
      Write-Warning "[verdict-ai] cloudflared exited; restarting in 5s..."
      Start-Sleep -Seconds 5
      $lastUrl = ""
      $registered = $false
      $cfProc = Start-CfProc
    }
    if (Test-Path $cfLog) {
      $txt = Get-Content $cfLog -Raw -ErrorAction SilentlyContinue
      if ($txt -match "https://[a-z0-9-]+\.trycloudflare\.com") {
        $found = $Matches[0]
        if ($found -ne $lastUrl) {
          $lastUrl = $found
          $lastUrl | Set-Content -Path $urlFile -Encoding UTF8
          Write-Host ""
          Write-Host "=== Ask Verdict AI Tunnel Online ===" -ForegroundColor Green
          Write-Host "Tunnel URL  : $lastUrl" -ForegroundColor Yellow
          Write-Host "Proxy Secret: $($cfg.secret)" -ForegroundColor Yellow
          Write-Host "Paste both once in Verdict -> Settings -> Ask Verdict AI (Admin)."
          Write-Host ""
          $registered = Register-TunnelUrl $lastUrl
        } elseif ($RegisterUrl -and -not $registered) {
          $registered = Register-TunnelUrl $lastUrl
        }
      }
    }
    Start-Sleep -Seconds 5
  }
} finally {
  if ($cfProc -and -not $cfProc.HasExited) { Stop-Process -Id $cfProc.Id -Force -ErrorAction SilentlyContinue }
  if ($proxyProc -and -not $proxyProc.HasExited) { Stop-Process -Id $proxyProc.Id -Force -ErrorAction SilentlyContinue }
}
