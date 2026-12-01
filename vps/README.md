# Verdict Ask AI — Secure VPS Proxy (Windows Server 2022)

Minimal-RAM (`~25-35 MB` RSS) authenticated proxy between Verdict and your Main PC's Ollama server over Tailscale.

## Architecture

```
Verdict Web App (Desktop / iPhone)
  └─ HTTPS + Firebase ID Token ──▶ Verdict Public Worker (auth + per-user rate limit)
       └─ HTTPS (Cloudflare Tunnel) + Proxy Secret ──▶ VPS 127.0.0.1:11435 (verdict-ollama-proxy.mjs)
            └─ Tailscale 100.95.210.106:11434 ──▶ Main PC Ollama (qwen3.5:9b, gpt-oss:20b, qwen3.5:27b)
```

## Security Design
- Proxy binds **only** to `127.0.0.1:11435` (never `0.0.0.0`, never unauthenticated).
- Requires timing-safe `Authorization: Bearer <PROXY_SECRET>` on every route (`/health`, `/api/models`, `/api/chat`).
- Strict model allowlist: `qwen3.5:9b`, `gpt-oss:20b`, `qwen3.5:27b`.
- Rejects unlisted endpoints (`/api/pull`, `/api/delete`, etc.) with `404`.
- Sliding-window rate limit + max 2 concurrent streams protects the 2GB VPS and 12GB GPU.

## Main PC Check (Windows)
Ensure Ollama is listening on your Tailscale interface (`OLLAMA_HOST=0.0.0.0:11434`, already verified if `/api/tags` responds from the VPS):
```powershell
setx OLLAMA_HOST "0.0.0.0:11434"
```
Restart Ollama after changing `OLLAMA_HOST`.

## VPS Setup (Windows Server 2022, PowerShell)
```powershell
mkdir "$env:USERPROFILE\.verdict-ai" -Force
Invoke-WebRequest -Uri "https://raw.githubusercontent.com/sl1n137956/betting-lab/main/vps/setup-vps.ps1" -OutFile "$env:USERPROFILE\.verdict-ai\setup-vps.ps1"
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.verdict-ai\setup-vps.ps1" -InstallTask
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.verdict-ai\start-verdict-ai.ps1"
```

Once `start-verdict-ai.ps1` prints the **Tunnel URL** and **Proxy Secret**, sign in to Verdict as Admin, open **Settings -> Ask Verdict AI**, and paste them once.
