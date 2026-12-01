#!/usr/bin/env node
/**
 * Verdict Ollama Secure Local Proxy (zero dependencies, minimal RAM)
 * Designed for a 2GB RAM Windows Server 2022 VPS behind Cloudflare Tunnel / Worker.
 *
 * Security invariants:
 *  - Binds ONLY to 127.0.0.1 by default (never exposes Ollama publicly).
 *  - Requires shared bearer secret (PROXY_SECRET) using timing-safe comparison.
 *  - Strict model allowlist: qwen3.5:9b, gpt-oss:20b, qwen3.5:27b.
 *  - Exposes ONLY GET /health, GET /api/models, POST /api/chat.
 *  - In-memory sliding-window rate limiter + max concurrent stream guard.
 *  - Immediate streaming pass-through (NDJSON) with client-abort propagation.
 */

import http from 'node:http';
import crypto from 'node:crypto';

const BIND_HOST = process.env.BIND_HOST || '127.0.0.1';
const PORT = Math.max(1, Math.min(65535, Number(process.env.PORT || 11435)));
const OLLAMA_BASE = (process.env.OLLAMA_BASE_URL || 'http://100.95.210.106:11434').replace(/\/+$/, '');
const PROXY_SECRET = String(process.env.PROXY_SECRET || '').trim();

if (!PROXY_SECRET || PROXY_SECRET.length < 16) {
  console.error('[verdict-proxy] FATAL: PROXY_SECRET env var must be set (min 16 chars). Refusing to start unauthenticated.');
  process.exit(1);
}

const ALLOWED_MODELS = new Set(['qwen3.5:9b', 'gpt-oss:20b', 'qwen3.5:27b']);
const MAX_BODY_BYTES = 160 * 1024;          // 160 KB cap keeps VPS RAM flat
const MAX_MESSAGES = 24;
const MAX_TOTAL_CHARS = 48000;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQ = Math.max(1, Number(process.env.RATE_LIMIT_PER_MIN || 15));
const MAX_CONCURRENT_CHATS = Math.max(1, Number(process.env.MAX_CONCURRENT_CHATS || 2));
const CONNECT_TIMEOUT_MS = Number(process.env.OLLAMA_CONNECT_TIMEOUT_MS || 30_000);
const STREAM_IDLE_TIMEOUT_MS = Number(process.env.OLLAMA_STREAM_IDLE_MS || 90_000);

const SECRET_DIGEST = crypto.createHash('sha256').update(PROXY_SECRET).digest();
const rateBuckets = new Map();
let activeChats = 0;

function timingSafeTokenMatch(candidate) {
  if (!candidate || typeof candidate !== 'string') return false;
  const candDigest = crypto.createHash('sha256').update(candidate).digest();
  return crypto.timingSafeEqual(candDigest, SECRET_DIGEST);
}

function extractToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const hdr = req.headers['x-verdict-proxy-secret'];
  if (typeof hdr === 'string') return hdr.trim();
  return '';
}

function sendJson(res, status, obj, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders
  });
  res.end(body);
}

function clientKey(req) {
  const fwdUser = String(req.headers['x-forwarded-user'] || '').trim().slice(0, 64);
  if (fwdUser) return `u:${fwdUser}`;
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return `ip:${xff || req.socket.remoteAddress || 'local'}`;
}

function checkRateLimit(key) {
  const now = Date.now();
  let arr = rateBuckets.get(key);
  if (!arr) {
    if (rateBuckets.size > 2000) {
      // Prune oldest entries to keep RAM bounded
      const cutoff = now - RATE_WINDOW_MS;
      for (const [k, v] of rateBuckets) {
        if (!v.length || v[v.length - 1] < cutoff) rateBuckets.delete(k);
      }
      if (rateBuckets.size > 2000) rateBuckets.clear();
    }
    arr = [];
    rateBuckets.set(key, arr);
  }
  const cutoff = now - RATE_WINDOW_MS;
  while (arr.length && arr[0] <= cutoff) arr.shift();
  if (arr.length >= RATE_MAX_REQ) {
    const retrySec = Math.max(1, Math.ceil((arr[0] + RATE_WINDOW_MS - now) / 1000));
    return { ok: false, retrySec, remaining: 0 };
  }
  arr.push(now);
  return { ok: true, retrySec: 0, remaining: RATE_MAX_REQ - arr.length };
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      try {
        const txt = Buffer.concat(chunks).toString('utf8');
        resolve(txt ? JSON.parse(txt) : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(Object.assign(err, { status: 400 }));
    });
  });
}

async function fetchOllamaTags(timeoutMs = 7000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('Ollama tags timeout')), timeoutMs);
  try {
    const r = await fetch(`${OLLAMA_BASE}/api/tags`, { signal: ac.signal });
    if (!r.ok) {
      throw Object.assign(new Error(`Ollama /api/tags returned HTTP ${r.status}`), { status: 502 });
    }
    const data = await r.json();
    const installed = new Set(
      (Array.isArray(data?.models) ? data.models : [])
        .map(m => String(m?.name || m?.model || '').trim())
        .filter(Boolean)
    );
    return {
      online: true,
      models: [...ALLOWED_MODELS].map(id => ({
        id,
        available: installed.has(id)
      }))
    };
  } finally {
    clearTimeout(timer);
  }
}

function validateChatPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'JSON object body required' };
  }
  const model = String(body.model || 'qwen3.5:9b').trim();
  if (!ALLOWED_MODELS.has(model)) {
    return { error: `Model not allowed. Allowed: ${[...ALLOWED_MODELS].join(', ')}` };
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return { error: 'messages array must contain at least 1 message' };
  }
  if (body.messages.length > MAX_MESSAGES) {
    return { error: `Too many messages (max ${MAX_MESSAGES})` };
  }

  let totalChars = 0;
  const cleanMessages = [];
  for (const m of body.messages) {
    if (!m || typeof m !== 'object') return { error: 'Each message must be an object' };
    const role = String(m.role || '').trim();
    if (!['system', 'user', 'assistant'].includes(role)) {
      return { error: `Invalid message role: ${role}` };
    }
    const content = typeof m.content === 'string' ? m.content : '';
    if (!content.trim() && role !== 'assistant') return { error: 'Message content cannot be empty' };
    totalChars += content.length;
    if (totalChars > MAX_TOTAL_CHARS) {
      return { error: `Conversation exceeds ${MAX_TOTAL_CHARS} character cap` };
    }
    cleanMessages.push({ role, content });
  }

  const rawOpts = (body.options && typeof body.options === 'object' && !Array.isArray(body.options)) ? body.options : {};
  const temp = rawOpts.temperature != null && Number.isFinite(Number(rawOpts.temperature))
    ? Math.max(0, Math.min(0.8, Number(rawOpts.temperature)))
    : 0.2;
  const numPredict = rawOpts.num_predict != null && Number.isFinite(Number(rawOpts.num_predict))
    ? Math.max(64, Math.min(2048, Math.round(Number(rawOpts.num_predict))))
    : 1200;

  return {
    payload: {
      model,
      messages: cleanMessages,
      stream: true,
      options: {
        temperature: temp,
        num_predict: numPredict
      }
    }
  };
}

async function handleChat(req, res) {
  let body;
  try {
    body = await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    return sendJson(res, err.status || 400, { ok: false, error: err.message });
  }

  const { payload, error } = validateChatPayload(body);
  if (error) return sendJson(res, 400, { ok: false, code: 'BAD_REQUEST', error });

  if (activeChats >= MAX_CONCURRENT_CHATS) {
    return sendJson(res, 429, {
      ok: false,
      code: 'BUSY',
      error: 'Ask Verdict is handling another request right now. Please try again in a few seconds.'
    }, { 'Retry-After': '3' });
  }

  activeChats++;
  const ac = new AbortController();
  let connectTimer = null;
  let idleTimer = null;
  let headersSent = false;

  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => ac.abort(new Error('Ollama stream idle timeout')), STREAM_IDLE_TIMEOUT_MS);
  };

  const onReqClose = () => {
    if (!res.writableEnded) ac.abort(new Error('Client disconnected'));
  };
  req.on('close', onReqClose);

  try {
    connectTimer = setTimeout(() => ac.abort(new Error('Ollama connect timeout')), CONNECT_TIMEOUT_MS);
    const upstream = await fetch(`${OLLAMA_BASE}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ac.signal
    });
    clearTimeout(connectTimer);
    connectTimer = null;

    if (!upstream.ok) {
      const txt = await upstream.text().catch(() => '');
      if (upstream.status === 404) {
        return sendJson(res, 404, {
          ok: false,
          code: 'MODEL_UNAVAILABLE',
          error: `Model "${payload.model}" is not available on the main PC Ollama server.`
        });
      }
      return sendJson(res, 502, {
        ok: false,
        code: 'OLLAMA_ERROR',
        error: `Ollama returned HTTP ${upstream.status}${txt ? ': ' + txt.slice(0, 160) : ''}`
      });
    }

    if (!upstream.body) {
      return sendJson(res, 502, { ok: false, code: 'NO_STREAM', error: 'Ollama returned an empty stream.' });
    }

    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff'
    });
    headersSent = true;
    resetIdle();

    const reader = upstream.body.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      resetIdle();
      if (value && value.byteLength && !res.writableEnded) {
        res.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    }
    if (!res.writableEnded) res.end();
  } catch (err) {
    const msg = String(err?.message || err || 'Upstream error');
    const isAbort = err?.name === 'AbortError' || /timeout|aborted/i.test(msg);
    const code = isAbort ? 'OLLAMA_TIMEOUT' : 'OLLAMA_OFFLINE';
    const status = isAbort ? 504 : 503;
    const friendly = isAbort
      ? 'Main PC Ollama timed out while loading or generating. Try Fast mode (qwen3.5:9b) or retry.'
      : 'Main PC Ollama server is offline or unreachable over Tailscale.';
    if (!headersSent) {
      sendJson(res, status, { ok: false, code, error: friendly });
    } else if (!res.writableEnded) {
      res.write(JSON.stringify({ error: friendly, code, done: true }) + '\n');
      res.end();
    }
  } finally {
    activeChats = Math.max(0, activeChats - 1);
    if (connectTimer) clearTimeout(connectTimer);
    if (idleTimer) clearTimeout(idleTimer);
    req.off('close', onReqClose);
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    return res.end();
  }

  // Strict authentication required on all endpoints
  const token = extractToken(req);
  if (!timingSafeTokenMatch(token)) {
    return sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', error: 'Valid proxy authentication required.' });
  }

  const rl = checkRateLimit(clientKey(req));
  if (!rl.ok) {
    return sendJson(res, 429, {
      ok: false,
      code: 'RATE_LIMITED',
      error: `Rate limit exceeded. Try again in ${rl.retrySec}s.`
    }, { 'Retry-After': String(rl.retrySec) });
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    const rssMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
    try {
      const info = await fetchOllamaTags(5000);
      return sendJson(res, 200, {
        ok: true,
        service: 'verdict-ollama-proxy',
        ollamaOnline: info.online,
        models: info.models,
        activeChats,
        rssMb
      });
    } catch {
      return sendJson(res, 503, {
        ok: false,
        service: 'verdict-ollama-proxy',
        ollamaOnline: false,
        models: [...ALLOWED_MODELS].map(id => ({ id, available: false })),
        activeChats,
        rssMb,
        error: 'Main PC Ollama server is unreachable over Tailscale.'
      });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/models') {
    try {
      const info = await fetchOllamaTags(6000);
      return sendJson(res, 200, { ok: true, online: true, models: info.models });
    } catch {
      return sendJson(res, 503, {
        ok: false,
        online: false,
        models: [...ALLOWED_MODELS].map(id => ({ id, available: false })),
        error: 'Main PC Ollama server is unreachable over Tailscale.'
      });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/chat') {
    return handleChat(req, res);
  }

  return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: 'Endpoint not found' });
});

server.requestTimeout = 180_000;
server.headersTimeout = 20_000;
server.keepAliveTimeout = 15_000;

server.listen(PORT, BIND_HOST, () => {
  console.log(`[verdict-proxy] listening on http://${BIND_HOST}:${PORT} -> ${OLLAMA_BASE} (models: ${[...ALLOWED_MODELS].join(', ')})`);
});
