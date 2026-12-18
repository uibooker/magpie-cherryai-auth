// PoC Magpie / OpenCode provider plugin for CherryAI (CN) subscription accounts.
// Reimplements the desktop client's Cherry Cloud login + request signing.
// Not affiliated with Cherry Studio. Use at your own risk.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import http from 'node:http';
import { execSync } from 'node:child_process';

const PROVIDER_ID = 'cherryai';
const API_ORIGIN = 'https://cloud.cherryai.com.cn';
const API_BASE = `${API_ORIGIN}/v1`;
const CLIENT_ID = 'cherry-studio';
// Cherry Studio desktop client secret, never committed. Looked up lazily, in order:
// env CHERRYAI_CLIENT_SECRET / CHERRY_STUDIO_CLIENT_SECRET → env CHERRYAI_CLIENT_SECRET_FILE
// → ~/.config/magpie-cherryai-auth/client-secret → the locally installed Cherry
// Studio app.asar (CHERRY_STUDIO_APP_ASAR or the usual install paths, read-only;
// the value stays in memory).
function configSecretFile() {
  const cfg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(cfg, 'magpie-cherryai-auth', 'client-secret');
}

function asarCandidates() {
  const out = [];
  if (process.env.CHERRY_STUDIO_APP_ASAR) out.push(process.env.CHERRY_STUDIO_APP_ASAR);
  const home = os.homedir();
  if (process.platform === 'darwin') {
    for (const name of ['Cherry Studio.app', 'CherryStudio.app']) {
      out.push(`/Applications/${name}/Contents/Resources/app.asar`);
      out.push(path.join(home, 'Applications', name, 'Contents', 'Resources', 'app.asar'));
    }
  } else if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const roots = [
      path.join(local, 'Programs'), local,
      process.env.ProgramFiles || 'C:\\Program Files',
      process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    ];
    for (const root of roots) for (const name of ['Cherry Studio', 'CherryStudio', 'cherry-studio']) {
      out.push(path.join(root, name, 'resources', 'app.asar'));
    }
  } else {
    for (const dir of ['/opt', '/usr/lib']) for (const name of ['Cherry Studio', 'cherry-studio', 'CherryStudio']) {
      out.push(path.join(dir, name, 'resources', 'app.asar'));
    }
  }
  return [...new Set(out)];
}

// Minimal read-only ASAR entry reader: only the main-process entry is read,
// so a large app.asar is not loaded whole.
function readAsarEntry(asarPath, entryName) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const prefix = Buffer.alloc(16);
    fs.readSync(fd, prefix, 0, 16, 0);
    const headerSize = prefix.readUInt32LE(4);
    const jsonSize = prefix.readUInt32LE(12);
    const jsonBuf = Buffer.alloc(jsonSize);
    fs.readSync(fd, jsonBuf, 0, jsonSize, 16);
    const header = JSON.parse(jsonBuf.toString('utf8'));
    let node = header;
    for (const part of entryName.replace(/^\/+/, '').split('/').filter(Boolean)) {
      node = node?.files?.[part];
      if (!node) return null;
    }
    if (node.unpacked || node.offset === undefined || !Number.isFinite(Number(node.size))) return null;
    const data = Buffer.alloc(Number(node.size));
    fs.readSync(fd, data, 0, data.length, 8 + headerSize + Number(node.offset));
    return data;
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function secretFromAsar(asarPath) {
  try {
    const pkg = JSON.parse((readAsarEntry(asarPath, 'package.json') || Buffer.alloc(0)).toString('utf8') || '{}');
    const main = String(pkg.main || 'out/main/main.js').replace(/^\.\//, '');
    const src = (readAsarEntry(asarPath, main) || Buffer.alloc(0)).toString('utf8');
    const m = src.match(/SignatureClient\(\s*["']cherry-studio["']\s*,\s*["']([0-9a-f]{64})["']\s*\)/i);
    return m ? m[1].toLowerCase() : '';
  } catch {
    return '';
  }
}

let clientSecretCache;
function getClientSecret() {
  if (clientSecretCache !== undefined) return clientSecretCache;
  let v = (process.env.CHERRYAI_CLIENT_SECRET || process.env.CHERRY_STUDIO_CLIENT_SECRET || '').trim();
  if (!v) {
    const file = process.env.CHERRYAI_CLIENT_SECRET_FILE || configSecretFile();
    try { v = fs.readFileSync(file, 'utf8').trim(); } catch {}
  }
  if (!v) {
    for (const p of asarCandidates()) {
      v = secretFromAsar(p);
      if (v) break;
    }
  }
  clientSecretCache = v || '';
  return clientSecretCache;
}

const APP_VERSION = '2.2.8';
const CALLBACK_PORT = 29873;
const REFRESH_LEAD_MS = 2 * 60 * 1000;

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const nowSec = () => Math.floor(Date.now() / 1000);

// Public metadata observed for the Cherry catalog. Names/limits come from the
// live catalog; this table fills reasoning levels (the catalog does not carry
// them) and gives the static fallback before the first sign-in.
const KNOWN_MODELS = {
  'deepseek-v4.1-flash': { name: 'DeepSeek V4.1 Flash 1017', context: 1000000, output: 393216, reasoning: true, toolCall: true, image: true, variants: ['none', 'low', 'high', 'max'] },
  'deepseek-v4.1-flash-1214': { name: 'DeepSeek V4.1 Flash 1214', context: 1000000, output: 393216, reasoning: true, toolCall: true, image: true, variants: ['none', 'low', 'high', 'max'] },
  'glm-5.3-flash': { name: 'GLM 5.3 Flash', context: 1000000, output: 128000, reasoning: true, toolCall: true, image: true, variants: ['low', 'high', 'max'] },
  'qwen3.8-flash': { name: 'Qwen 3.8 Flash', context: 1000000, output: 128000, reasoning: false, toolCall: true, image: false, variants: [] },
  'deepseek-v4.1-flash(free)': { name: 'DeepSeek V4.1 Flash 1214 Free', context: 1000000, output: 384000, reasoning: true, toolCall: true, image: true, variants: ['none', 'low', 'high', 'max'] },
};

const FALLBACK_MODELS = {
  'deepseek-v4.1-flash': { name: 'DeepSeek V4.1 Flash 1017', limit: { context: 1000000, output: 393216 }, tool_call: true, modalities: { input: ['text'], output: ['text'] } },
  'deepseek-v4.1-flash-1214': { name: 'DeepSeek V4.1 Flash 1214', limit: { context: 1000000, output: 393216 }, tool_call: true, modalities: { input: ['text'], output: ['text'] } },
  'glm-5.3-flash': { name: 'GLM 5.3 Flash', limit: { context: 1000000, output: 128000 }, tool_call: true, modalities: { input: ['text'], output: ['text'] } },
  'qwen3.8-flash': { name: 'Qwen 3.8 Flash', limit: { context: 1000000, output: 128000 }, tool_call: true, modalities: { input: ['text'], output: ['text'] } },
  'deepseek-v4.1-flash(free)': { name: 'DeepSeek V4.1 Flash 1214 Free', limit: { context: 1000000, output: 384000 }, tool_call: true, modalities: { input: ['text'], output: ['text'] } },
};

function pendingFile() {
  const data = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(data, 'magpie-cherryai-auth', 'pending.json');
}

function writePrivate(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), { mode: 0o600 });
}

function clientSignature(method, pathname, query, bodyString) {
  const secret = getClientSecret();
  if (!secret) throw new Error('client secret missing (install Cherry Studio or set CHERRYAI_CLIENT_SECRET)');
  const ts = nowSec().toString();
  const sig = crypto.createHmac('sha256', secret)
    .update([method.toUpperCase(), pathname, query || '', CLIENT_ID, ts, bodyString || ''].join('\n'))
    .digest('hex');
  return { 'X-Client-ID': CLIENT_ID, 'X-Timestamp': ts, 'X-Signature': sig };
}

function machineCode() {
  let raw;
  if (process.platform === 'darwin') {
    // Cherry Studio (systeminformation uuid().os) on macOS uses the hardware
    // platform_UUID reported by system_profiler.
    const out = execSync('system_profiler SPHardwareDataType -json', { encoding: 'utf8' });
    raw = JSON.parse(out).SPHardwareDataType?.[0]?.platform_UUID || '';
  } else if (process.platform === 'win32') {
    // systeminformation uuid().os on Windows reads the MachineGuid registry value.
    const out = execSync('reg query "HKLM\\SOFTWARE\\Microsoft\\Cryptography" /v MachineGuid', { encoding: 'utf8' });
    raw = (out.match(/MachineGuid\s+REG_SZ\s+([0-9a-f-]+)/i) || [])[1] || '';
  } else {
    try { raw = fs.readFileSync('/sys/class/dmi/id/product_uuid', 'utf8'); }
    catch { raw = fs.readFileSync('/etc/machine-id', 'utf8'); }
  }
  raw = raw.trim().toLowerCase();
  if (!/^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(raw)) throw new Error('No valid machine id available');
  return crypto.createHmac('sha256', 'cherry-studio:cloud-machine-code:v1')
    .update(process.platform).update('\0').update(raw.replaceAll('-', '')).digest('base64url');
}

function newDevice() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const priv = privateKey.export({ format: 'der', type: 'pkcs8' });
  return { publicKey: pub.toString('base64url'), privateKey: Buffer.from(priv).toString('base64') };
}

function deviceHeaders(auth, method, pathAndQuery, bodyBuf, idempotencyKey) {
  const u = new URL(pathAndQuery, API_ORIGIN);
  const ts = nowSec().toString();
  const requestId = crypto.randomUUID();
  const bodyHash = crypto.createHash('sha256').update(bodyBuf || Buffer.alloc(0)).digest('hex');
  const canonical = [
    'cherry-device-signature-v2', method.toUpperCase(), u.pathname + u.search,
    ts, requestId, bodyHash, idempotencyKey || '', auth.machineCode,
  ].join('\n');
  const pk = crypto.createPrivateKey({ key: Buffer.from(auth.devicePrivateKey, 'base64'), format: 'der', type: 'pkcs8' });
  const sig = crypto.sign(null, Buffer.from(canonical, 'utf8'), pk).toString('base64url');
  return {
    'Cherry-Device-ID': auth.deviceId,
    'Cherry-Request-ID': requestId,
    'Cherry-Timestamp': ts,
    'Cherry-Body-SHA256': bodyHash,
    'Cherry-Signature-Version': '2',
    'Cherry-Machine-Code': auth.machineCode,
    'Cherry-Signature': sig,
  };
}

async function signedFetch(auth, method, pathAndQuery, bodyBuf = null, opts = {}) {
  const u = new URL(pathAndQuery, API_ORIGIN);
  const headers = { ...(opts.headers || {}), ...deviceHeaders(auth, method, pathAndQuery, bodyBuf, opts.idempotencyKey) };
  if (opts.bearer !== false) headers.Authorization = `Bearer ${auth.access}`;
  if (bodyBuf) headers['Content-Type'] = 'application/json';
  if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
  return fetch(u, { method, headers, body: bodyBuf || undefined, redirect: 'error', signal: opts.signal });
}

async function createAuthorization(callbackPort = CALLBACK_PORT) {
  const dev = newDevice();
  const state = b64u(crypto.randomBytes(32));
  const codeVerifier = b64u(crypto.randomBytes(32));
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  const mc = machineCode();
  const body = JSON.stringify({
    state, code_challenge: codeChallenge, code_challenge_method: 'S256',
    device_public_key: dev.publicKey, machine_code: mc,
    platform: process.platform === 'win32' ? 'windows' : process.platform,
    client_version: APP_VERSION, callback_port: callbackPort,
  });
  const u = new URL('/api/v1/desktop/authorizations', API_ORIGIN);
  const headers = { 'Content-Type': 'application/json', ...clientSignature('POST', u.pathname, '', body) };
  const res = await fetch(u, { method: 'POST', headers, body, redirect: 'error' });
  const text = await res.text();
  if (!res.ok) throw new Error(`Cherry Cloud authorization create failed: HTTP ${res.status}`);
  const created = JSON.parse(text);
  const p = {
    authorizationId: created.authorization_id, url: created.authorization_url,
    state, codeVerifier, machineCode: mc,
    devicePublicKey: dev.publicKey, devicePrivateKey: dev.privateKey,
    expiresAt: created.expires_at, apiOrigin: API_ORIGIN,
  };
  writePrivate(pendingFile(), p);
  return p;
}

function parseCallbackArg(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('empty callback value');
  if (raw.startsWith('{')) return JSON.parse(raw);
  if (raw.startsWith('http://') || raw.startsWith('https://')) {
    const u = new URL(raw);
    return {
      authorization_id: u.searchParams.get('authorization_id'),
      state: u.searchParams.get('state'),
      handoff_code: u.searchParams.get('handoff_code') || u.searchParams.get('code'),
      error: u.searchParams.get('error'),
    };
  }
  return { handoff_code: raw };
}

// Loopback listener for the browser redirect (http://127.0.0.1:<port>/cloud-auth/callback?...).
// One listener per sign-in, on an OS-assigned port, so concurrent attempts never collide.
function startLoopback() {
  let settle;
  const hit = new Promise((res) => { settle = res; });
  const page = (ok) => '<!doctype html><html><head><meta charset="utf-8"><title>CherryAI</title></head>'
    + '<body style="font-family:-apple-system,system-ui,sans-serif;text-align:center;padding:48px 16px">'
    + (ok ? '<h2>授权完成</h2><p>可以关闭此页面，回到 Magpie 继续。</p>'
          : '<h2>授权未完成</h2><p>请关闭此页面，回到 Magpie 查看原因。</p>')
    + '</body></html>';
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method !== 'GET' || u.pathname !== '/cloud-auth/callback') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    const ok = !u.searchParams.get('error');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(page(ok));
    settle(`http://127.0.0.1${u.pathname}${u.search}`);
  });
  return { server, hit };
}

function listenLoopback(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function waitLoopback(hit, signal) {
  if (!signal) return hit;
  if (signal.aborted) return Promise.reject(new Error('sign-in cancelled'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error('sign-in cancelled'));
    signal.addEventListener('abort', onAbort, { once: true });
    hit.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function authFromExchange(p, j, alias = '') {
  const ts = j.token_set || {};
  const acct = j.account?.account || {};
  const label = alias || acct.display_name || 'CherryAI';
  return {
    access: ts.access_token,
    refresh: ts.refresh_token,
    expires: Date.now() + (ts.expires_in || 0) * 1000,
    accountId: label,
    displayName: label,
    vendorAccountId: acct.id || '',
    deviceId: j.account?.device?.id || '',
    devicePrivateKey: p.devicePrivateKey,
    devicePublicKey: p.devicePublicKey,
    machineCode: p.machineCode,
    sessionId: ts.session_id || '',
    sessionExpiresAt: ts.session_expires_at ? Date.parse(ts.session_expires_at) : 0,
    apiOrigin: p.apiOrigin || API_ORIGIN,
  };
}

async function exchangeCode(p, input, alias = '') {
  const cb = parseCallbackArg(input);
  if (cb.error) throw new Error(`login error: ${cb.error}`);
  if (cb.state && cb.state !== p.state) throw new Error('login state mismatch');
  if (cb.authorization_id && cb.authorization_id !== p.authorizationId) throw new Error('login authorization mismatch');
  if (!cb.handoff_code) throw new Error('no handoff_code in pasted value');
  if (p.expiresAt && Date.parse(p.expiresAt) <= Date.now()) throw new Error('login authorization expired');
  const u = new URL(`/api/v1/desktop/authorizations/${encodeURIComponent(p.authorizationId)}/exchange`, API_ORIGIN);
  const body = JSON.stringify({ state: p.state, handoff_code: cb.handoff_code, code_verifier: p.codeVerifier });
  const headers = { 'Content-Type': 'application/json', ...clientSignature('POST', u.pathname, '', body) };
  const res = await fetch(u, { method: 'POST', headers, body, redirect: 'error' });
  const text = await res.text();
  if (!res.ok) throw new Error(`Cherry Cloud exchange failed: HTTP ${res.status}`);
  const j = JSON.parse(text);
  try { fs.unlinkSync(pendingFile()); } catch {}
  return authFromExchange(p, j, alias);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function refreshCurrent(a, { attempts = 4 } = {}) {
  const body = Buffer.from(JSON.stringify({ session_id: a.sessionId, refresh_token: a.refresh }), 'utf8');
  const pathAndQuery = '/api/v1/product-sessions/refresh';
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let res;
    try {
      // signedFetch builds a fresh timestamp / request id per attempt, so a
      // retry after REQUEST_REPLAYED is signed anew rather than reused.
      res = await signedFetch(a, 'POST', pathAndQuery, body, { bearer: false });
    } catch (e) {
      lastErr = new Error(`Cherry Cloud refresh network error: ${e?.message || e}`);
      if (attempt < attempts) { await sleep(350 * 2 ** (attempt - 1)); continue; }
      throw lastErr;
    }
    const errCode = res.headers.get('cherry-error-code') || '';
    if (res.status === 409 && /^REQUEST_REPLAYED$/i.test(errCode)) {
      try { await res.body?.cancel(); } catch {}
      lastErr = new Error('Cherry Cloud 正在完成上一次令牌轮换 (REQUEST_REPLAYED)');
      if (attempt < attempts) { await sleep(350 * 2 ** (attempt - 1)); continue; }
      lastErr.signIn = 'expired';
      throw lastErr;
    }
    if (res.status >= 500) {
      try { await res.body?.cancel(); } catch {}
      lastErr = new Error(`Cherry Cloud 暂时不可用（HTTP ${res.status}）`);
      if (attempt < attempts) { await sleep(350 * 2 ** (attempt - 1)); continue; }
      throw lastErr;
    }
    if (!res.ok) {
      try { await res.body?.cancel(); } catch {}
      const err = new Error(`Cherry Cloud refresh failed: HTTP ${res.status}${errCode ? `, ${errCode}` : ''}`);
      if (res.status === 401 || res.status === 403) err.signIn = 'expired';
      throw err;
    }
    const j = await res.json();
    const ts = j.token_set || {};
    if (!ts.access_token) throw new Error('Cherry Cloud refresh returned no token');
    return {
      access: ts.access_token,
      refresh: ts.refresh_token || a.refresh,
      expires: Date.now() + (ts.expires_in || 600) * 1000,
      sessionId: ts.session_id || a.sessionId,
      sessionExpiresAt: ts.session_expires_at ? Date.parse(ts.session_expires_at) : a.sessionExpiresAt,
    };
  }
  throw lastErr;
}

async function refreshSaved(client, getAuth, force) {
  const doLock = async () => {
    let out = null;
    const lock = client?.auth?.lock;
    if (typeof lock === 'function') {
      await lock.call(client.auth, { path: { id: PROVIDER_ID } }, async (stored) => {
        const cur = stored || (await getAuth());
        if (!force && cur?.access && cur.expires - Date.now() > 30 * 1000) { out = cur; return; }
        const next = await refreshCurrent(cur);
        const merged = { ...cur, ...next };
        await client.auth.set({ path: { id: PROVIDER_ID }, body: merged });
        out = merged;
      });
      if (out) return out;
    }
    const cur = await getAuth();
    if (!force && cur?.access && cur.expires - Date.now() > 30 * 1000) return cur;
    const next = await refreshCurrent(cur);
    const merged = { ...cur, ...next };
    await client.auth.set({ path: { id: PROVIDER_ID }, body: merged });
    return merged;
  };
  return doLock();
}

function endpointNpm(endpointType) {
  const t = String(endpointType || '').toLowerCase().replaceAll('_', '-');
  return t === 'anthropic-messages' ? '@ai-sdk/anthropic' : '@ai-sdk/openai-compatible';
}

function isSupportedEndpoint(endpointType) {
  const t = String(endpointType || '').toLowerCase().replaceAll('_', '-');
  return t === 'openai-chat-completions' || t === 'anthropic-messages';
}

function modelOf(provider, m, { known = {}, isFree = false } = {}) {
  const caps = Array.isArray(m.capabilities) ? new Set(m.capabilities) : null;
  const reasoning = caps ? caps.has('reasoning') : Boolean(known.reasoning);
  const toolcall = caps ? caps.has('function-call') : (known.toolCall ?? true);
  const image = caps ? caps.has('image-recognition') : Boolean(known.image);
  const variants = reasoning && known.variants?.length
    ? Object.fromEntries(known.variants.map((level) => [level, {}])) : undefined;
  return {
    id: m.id,
    providerID: provider.id,
    name: m.display_name || known.name || m.id,
    api: { id: m.id, url: API_BASE, npm: endpointNpm(m.endpoint_type) },
    status: 'active',
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: {
      context: Number(m.context_window) || known.context || 0,
      output: Number(m.max_output_tokens) || known.output || 0,
    },
    capabilities: {
      temperature: true,
      reasoning,
      attachment: image,
      toolcall,
      input: { text: true, image, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    ...(variants ? { variants } : {}),
    release_date: '',
    free: isFree,
  };
}

export default {
  id: 'cherryai-auth',
  server: async ({ client, magpie }, options = {}) => {
    // Optional local account label (magpie plugin options / env), shown in
    // Magpie's card and `magpie quota` instead of the masked phone number.
    const alias = String(
      (typeof options?.accountLabel === 'string' && options.accountLabel.trim())
      || (process.env.CHERRYAI_ACCOUNT_NAME || '').trim()
      || ''
    );
    return {
      config: async (config) => {
        config.provider ??= {};
        config.provider[PROVIDER_ID] ??= {};
        const p = config.provider[PROVIDER_ID];
        p.name ??= 'CherryAI (CN)';
        p.npm ??= '@ai-sdk/openai-compatible';
        p.api ??= API_BASE;
        p.models = { ...FALLBACK_MODELS, ...(p.models || {}) };
      },

      provider: {
        id: PROVIDER_ID,
        async models(provider, { auth }) {
          if (!auth?.access) return provider.models;
          try {
            const [accRes, catRes] = await Promise.all([
              signedFetch(auth, 'GET', '/api/v1/account'),
              signedFetch(auth, 'GET', '/v1/models?limit=1000&catalog=full'),
            ]);
            if (!accRes.ok || !catRes.ok) return provider.models;
            const acc = await accRes.json();
            const catalog = (await catRes.json()).data || [];
            const active = (acc.entitlements || []).filter((e) => e && (e.status === 'active' || e.state === 'active'));
            const entitled = new Set();
            const freeEnt = new Set();
            const paidEnt = new Set();
            for (const e of active) {
              for (const id of e.model_ids || []) {
                entitled.add(id);
                if (e.is_free === true) freeEnt.add(id);
                else if (e.is_free === false) paidEnt.add(id);
              }
            }
            const usable = (m) => {
              if (m.provider === 'amd') return m.activation_required !== true;
              if (m.standalone === true) return true;
              return entitled.has(m.id);
            };
            const list = catalog.filter((m) => m && typeof m.id === 'string' && isSupportedEndpoint(m.endpoint_type) && usable(m));
            if (!list.length) return provider.models;
            const out = {};
            for (const m of list) {
              const known = KNOWN_MODELS[m.id] || {};
              const isFree = m.provider === 'amd' || m.standalone === true
                || (freeEnt.has(m.id) && !paidEnt.has(m.id))
                || (/\(free\)$/i.test(m.id) && !paidEnt.has(m.id));
              out[m.id] = modelOf(provider, m, { known, isFree });
            }
            return out;
          } catch {
            return provider.models;
          }
        },
      },

      auth: {
        provider: PROVIDER_ID,
        refreshLead: REFRESH_LEAD_MS,
        rotating: true,
        methods: [
          {
            type: 'oauth',
            label: 'CherryAI CN account (browser)',
            // Browser loopback: magpie opens the URL, and the browser's redirect back to
            // 127.0.0.1:<port> is caught by this plugin and exchanged inside callback().
            // The user only authorizes in the browser — nothing to copy or paste.
            async authorize(_inputs, { signal } = {}) {
              const { server, hit } = startLoopback();
              try {
                const port = await listenLoopback(server);
                const p = await createAuthorization(port);
                const close = () => { try { server.close(); } catch {} };
                signal?.addEventListener?.('abort', close, { once: true });
                return {
                  url: p.url,
                  instructions: '浏览器会自动打开授权页；登录 Cherry Studio CN 账号并确认授权后，页面会显示「授权完成」并自动回到 Magpie，不需要复制链接。',
                  method: 'auto',
                  async callback(_code, opts = {}) {
                    try {
                      const raw = await waitLoopback(hit, opts.signal);
                      const auth = await exchangeCode(p, raw, alias);
                      return { type: 'success', ...auth };
                    } catch (e) {
                      return { type: 'failed', error: e?.message || String(e) };
                    } finally {
                      signal?.removeEventListener?.('abort', close);
                      close();
                    }
                  },
                };
              } catch (e) {
                try { server.close(); } catch {}
                throw e;
              }
            },
          },
          {
            type: 'oauth',
            label: 'CherryAI CN account (paste redirect URL)',
            // Fallback for when the browser cannot reach this machine's loopback
            // (for example the web UI is opened from another computer).
            async authorize() {
              const p = await createAuthorization();
              return {
                url: p.url,
                instructions: 'Open in the browser where your Cherry Studio CN account is signed in. After sign-in it redirects to http://127.0.0.1:' + CALLBACK_PORT + '/cloud-auth/callback?... which will not load locally — copy the whole URL from the address bar and paste it back (or paste only handoff_code).',
                method: 'code',
                async callback(input) {
                  try {
                    const auth = await exchangeCode(p, input, alias);
                    return { type: 'success', ...auth };
                  } catch (e) {
                    return { type: 'failed', error: e?.message || String(e) };
                  }
                },
              };
            },
          },
        ],
        async refresh(auth) {
          if (!auth?.refresh || !auth?.devicePrivateKey) throw Object.assign(new Error('CherryAI is not signed in'), { signIn: 'expired' });
          try {
            return await refreshCurrent(auth);
          } catch (e) {
            if (e?.signIn) throw e;
            throw new Error(`CherryAI token refresh: ${e?.message || e}`);
          }
        },
        // magpie-only hook (OpenCode ignores it): the plan's monthly allowance for
        // `magpie quota` / the gateway's GET /v1/magpie/quotas.
        // Source: GET /api/v1/account -> quota_pools[].windows[] with
        // limit_units / used_units in 1e-6 CNY (160000000 units = ¥160 for Cherry Plus;
        // per-model display_limit_units 80M/30M/30M match the published ¥80/¥30/¥30 caps).
        async usage(getAuth) {
          const readAccount = async () => {
            const a = await getAuth();
            if (!a?.access) return null;
            let res = await signedFetch(a, 'GET', '/api/v1/account');
            if (res.status === 401) {
              try { await res.body?.cancel(); } catch {}
              const fresh = await refreshSaved(client, getAuth, true);
              res = await signedFetch(fresh, 'GET', '/api/v1/account');
            }
            if (!res.ok) throw new Error(`Cherry Cloud account HTTP ${res.status}`);
            return res.json();
          };
          try {
            const me = await getAuth();
            const acc = await readAccount();
            if (!acc) return { error: 'CherryAI is not signed in' };
            const ents = acc.entitlements || [];
            const ent = ents.find((e) => e.status === 'active') || ents[0];
            const windows = [];
            for (const pool of acc.quota_pools || []) {
              for (const w of pool.windows || []) {
                const limit = Number(w.limit_units) || 0;
                const used = Number(w.used_units) || 0;
                const out = {
                  name: pool.display_name || w.window_type || '月度额度',
                  resetsAt: w.next_recovery_at || w.period_end || undefined,
                  span: Number(w.duration_seconds) || undefined,
                  models: pool.model_ids || undefined,
                };
                if (limit > 0) out.used = Math.min(100, Math.round((used / limit) * 10000) / 100);
                if (pool.measurement_kind === 'money') {
                  const scale = 1e6;
                  out.amount = Math.round((used / scale) * 100) / 100;
                  out.limit = Math.round((limit / scale) * 100) / 100;
                  out.unit = pool.currency || 'CNY';
                } else {
                  out.amount = used;
                  out.limit = limit;
                  out.unit = 'requests';
                }
                windows.push(out);
              }
            }
            return {
              plan: ent?.plan_name || undefined,
              user: me?.displayName || acc.account?.display_name || undefined,
              until: ent?.expires_at || undefined,
              windows,
            };
          } catch (e) {
            return { error: e?.message || String(e) };
          }
        },
        async loader(getAuth) {
          return {
            baseURL: API_BASE,
            apiKey: '',
            async fetch(input, init = {}) {
              let auth = await getAuth();
              if (!auth?.access) throw new Error('CherryAI is not signed in');
              if (auth.expires && auth.expires - Date.now() < 60 * 1000) {
                auth = await refreshSaved(client, getAuth, false);
              }
              const url = typeof input === 'string' ? new URL(input) : input instanceof URL ? input : new URL(input.url);
              const method = (init.method || 'GET').toUpperCase();
              let bodyBuf = Buffer.alloc(0);
              if (init.body != null) {
                if (typeof init.body === 'string') bodyBuf = Buffer.from(init.body, 'utf8');
                else if (init.body instanceof Uint8Array) bodyBuf = Buffer.from(init.body);
                else if (init.body instanceof ArrayBuffer) bodyBuf = Buffer.from(new Uint8Array(init.body));
                else bodyBuf = Buffer.from(String(init.body), 'utf8');
              }
              const send = async (a) => {
                const headers = new Headers(init.headers || {});
                headers.delete('authorization');
                headers.delete('Authorization');
                headers.delete('content-length');
                headers.set('Authorization', `Bearer ${a.access}`);
                const idem = (url.pathname === '/v1/chat/completions' || url.pathname === '/v1/messages') ? b64u(crypto.randomBytes(32)) : null;
                const dh = deviceHeaders(a, method, url.pathname + url.search, bodyBuf, idem);
                for (const [k, v] of Object.entries(dh)) headers.set(k, v);
                if (idem) headers.set('Idempotency-Key', idem);
                if (bodyBuf.length) headers.set('Content-Type', 'application/json');
                return fetch(url.toString(), {
                  method,
                  headers,
                  body: bodyBuf.length ? bodyBuf : undefined,
                  signal: init.signal,
                  redirect: 'error',
                });
              };
              let res = await send(auth);
              if (res.status === 401) {
                try { await res.body?.cancel(); } catch {}
                auth = await refreshSaved(client, getAuth, true);
                res = await send(auth);
              }
              return res;
            },
          };
        },
      },
    };
  },
};
