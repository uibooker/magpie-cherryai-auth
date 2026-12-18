// PoC Magpie / OpenCode provider plugin for CherryAI (CN) subscription accounts.
// Reimplements the desktop client's Cherry Cloud login + request signing.
// Not affiliated with Cherry Studio. Use at your own risk.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const PROVIDER_ID = 'cherryai';
const API_ORIGIN = 'https://cloud.cherryai.com.cn';
const API_BASE = `${API_ORIGIN}/v1`;
const CLIENT_ID = 'cherry-studio';
// Cherry Studio desktop client secret, never committed: set CHERRYAI_CLIENT_SECRET,
// or point CHERRYAI_CLIENT_SECRET_FILE at a file, or drop it in
// $XDG_CONFIG_HOME/magpie-cherryai-auth/client-secret (~/.config/... by default).
function readClientSecret() {
  if (process.env.CHERRYAI_CLIENT_SECRET) return process.env.CHERRYAI_CLIENT_SECRET.trim();
  const cfg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const files = [
    process.env.CHERRYAI_CLIENT_SECRET_FILE,
    path.join(cfg, 'magpie-cherryai-auth', 'client-secret'),
    path.join(os.homedir(), '.config', 'magpie-cherryai-auth', 'client-secret'),
  ].filter(Boolean);
  for (const f of files) {
    try {
      const v = fs.readFileSync(f, 'utf8').trim();
      if (v) return v;
    } catch {}
  }
  return '';
}
const CLIENT_SECRET = readClientSecret();
const APP_VERSION = '2.2.8';
const CALLBACK_PORT = 29873;
const REFRESH_LEAD_MS = 2 * 60 * 1000;

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const nowSec = () => Math.floor(Date.now() / 1000);

const FALLBACK_MODELS = {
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
  const ts = nowSec().toString();
  const sig = crypto.createHmac('sha256', CLIENT_SECRET)
    .update([method.toUpperCase(), pathname, query || '', CLIENT_ID, ts, bodyString || ''].join('\n'))
    .digest('hex');
  return { 'X-Client-ID': CLIENT_ID, 'X-Timestamp': ts, 'X-Signature': sig };
}

function machineCode() {
  let raw;
  try { raw = fs.readFileSync('/sys/class/dmi/id/product_uuid', 'utf8'); }
  catch { raw = fs.readFileSync('/etc/machine-id', 'utf8'); }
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

async function createAuthorization() {
  if (!CLIENT_SECRET || CLIENT_SECRET.includes('{{')) throw new Error('client secret missing');
  const dev = newDevice();
  const state = b64u(crypto.randomBytes(32));
  const codeVerifier = b64u(crypto.randomBytes(32));
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  const mc = machineCode();
  const body = JSON.stringify({
    state, code_challenge: codeChallenge, code_challenge_method: 'S256',
    device_public_key: dev.publicKey, machine_code: mc,
    platform: process.platform === 'win32' ? 'windows' : process.platform,
    client_version: APP_VERSION, callback_port: CALLBACK_PORT,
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

function authFromExchange(p, j) {
  const ts = j.token_set || {};
  return {
    access: ts.access_token,
    refresh: ts.refresh_token,
    expires: Date.now() + (ts.expires_in || 0) * 1000,
    accountId: j.account?.account?.id || '',
    displayName: j.account?.account?.display_name || '',
    deviceId: j.account?.device?.id || '',
    devicePrivateKey: p.devicePrivateKey,
    devicePublicKey: p.devicePublicKey,
    machineCode: p.machineCode,
    sessionId: ts.session_id || '',
    sessionExpiresAt: ts.session_expires_at ? Date.parse(ts.session_expires_at) : 0,
    apiOrigin: p.apiOrigin || API_ORIGIN,
  };
}

async function exchangeCode(input) {
  const p = JSON.parse(fs.readFileSync(pendingFile(), 'utf8'));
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
  return authFromExchange(p, j);
}

async function refreshCurrent(a) {
  const body = Buffer.from(JSON.stringify({ session_id: a.sessionId, refresh_token: a.refresh }), 'utf8');
  const res = await signedFetch(a, 'POST', '/api/v1/product-sessions/refresh', body, { bearer: false });
  if (!res.ok) {
    const err = new Error(`Cherry Cloud refresh failed: HTTP ${res.status}`);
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

function modelOf(provider, m) {
  return {
    id: m.id,
    providerID: provider.id,
    name: m.display_name || m.id,
    api: { id: m.id, url: API_BASE, npm: '@ai-sdk/openai-compatible' },
    status: 'active',
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: m.context_window || 0, output: m.max_output_tokens || 0 },
    capabilities: {
      temperature: true,
      reasoning: false,
      attachment: false,
      toolcall: true,
      input: { text: true, image: false, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: '',
    free: m.id === 'deepseek-v4.1-flash(free)',
  };
}

export default {
  id: 'cherryai-auth',
  server: async ({ client, magpie }) => {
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
            const active = (acc.entitlements || []).filter((e) => e.status === 'active');
            const entitled = new Set(active.flatMap((e) => e.model_ids || []));
            const usable = (m) => {
              if (m.provider === 'amd') return m.activation_required !== true;
              if (m.standalone === true) return m.requires_login === false || true;
              return entitled.has(m.id);
            };
            const list = catalog.filter((m) => m.endpoint_type === 'openai-chat-completions' && usable(m));
            if (!list.length) return provider.models;
            const out = {};
            for (const m of list) out[m.id] = modelOf(provider, m);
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
            async authorize() {
              const p = await createAuthorization();
              return {
                url: p.url,
                instructions: 'Open in the browser where your Cherry Studio CN account is signed in. After sign-in it redirects to http://127.0.0.1:' + CALLBACK_PORT + '/cloud-auth/callback?... which will not load locally — copy the whole URL from the address bar and paste it back (or paste only handoff_code).',
                method: 'code',
                async callback(input) {
                  try {
                    const auth = await exchangeCode(input);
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
              user: acc.account?.display_name || undefined,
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
