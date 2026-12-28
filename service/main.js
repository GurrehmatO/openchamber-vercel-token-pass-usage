import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * Vercel Token Pass usage provider for OpenChamber.
 *
 * OpenChamber posts one call, `usage.read`, to this service at POST /quota.
 * The service reads GET https://ai-gateway.vercel.sh/v1/credits with an AI
 * Gateway API key and answers in the shape a built-in usage provider returns.
 *
 * Key lookup order:
 *   1. the extension's own `api-key` setting (Settings -> Extensions)
 *   2. VERCEL_TOKEN_PASS_API_KEY / AI_GATEWAY_API_KEY / VERCEL_AI_GATEWAY_API_KEY
 *   3. `provider.vercel.options.apiKey` (or the v2 `providers.vercel` shape)
 *      in OpenCode's global opencode.json / opencode.jsonc
 *   4. a `vercel` entry in OpenCode's auth.json
 */

const PORT = Number(process.env.OPENCHAMBER_SERVICE_PORT);
const TOKEN = process.env.OPENCHAMBER_SERVICE_TOKEN ?? '';
if (!PORT || !TOKEN) {
  console.error('[vercel-token-pass] OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required');
  process.exit(1);
}

const QUOTA_PATH = '/quota';
const WIRE_VERSION = 1;
const SERVICE_HOST_PATH = '/service/call';
const SETTINGS_KEY = 'api-key';
const CREDITS_URL = (process.env.OPENCHAMBER_VERCEL_CREDITS_URL ?? 'https://ai-gateway.vercel.sh/v1/credits').replace(/\/+$/, '');
const ERROR_MAX = 2_000;
const FIVE_HOURS = 5 * 3_600;

const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const readBody = (req) => new Promise((resolve, reject) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => resolve(body));
  req.on('error', reject);
});

const toNumber = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
};

const toAmount = (value) => {
  const parsed = toNumber(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
};

const toEpoch = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
};

const clampPercent = (value) => Math.min(100, Math.max(0, value));

const nonEmpty = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

const failure = (error, configured = true) => ({
  ok: false,
  configured,
  error: String(error).slice(0, ERROR_MAX),
  usage: null,
});

// ---- JSONC (opencode.jsonc) ------------------------------------------------

/** Remove // and /* *\/ comments and trailing commas without touching strings. */
const parseJsonc = (text) => {
  let stripped = '';
  let inString = false;
  let escape = false;
  let lineComment = false;
  let blockComment = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const next = text[i + 1];

    if (lineComment) {
      if (char === '\n' || char === '\r') {
        lineComment = false;
        stripped += char;
      }
      continue;
    }
    if (blockComment) {
      if (char === '*' && next === '/') {
        blockComment = false;
        i++;
      }
      continue;
    }
    if (inString) {
      stripped += char;
      if (escape) escape = false;
      else if (char === '\\') escape = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      stripped += char;
      continue;
    }
    if (char === '/' && next === '/') {
      lineComment = true;
      i++;
      continue;
    }
    if (char === '/' && next === '*') {
      blockComment = true;
      i++;
      continue;
    }
    stripped += char;
  }

  let cleaned = '';
  inString = false;
  escape = false;
  for (let i = 0; i < stripped.length; i++) {
    const char = stripped[i];
    if (inString) {
      cleaned += char;
      if (escape) escape = false;
      else if (char === '\\') escape = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      cleaned += char;
      continue;
    }
    if (char === ',') {
      let j = i + 1;
      while (j < stripped.length && /\s/.test(stripped[j])) j++;
      if (stripped[j] === '}' || stripped[j] === ']') continue;
    }
    cleaned += char;
  }

  return JSON.parse(cleaned);
};

// ---- credential lookup -----------------------------------------------------

const expandConfigValue = async (raw) => {
  const value = nonEmpty(raw);
  if (!value) return null;

  const envMatch = /^\{env:([^}]+)\}$/.exec(value);
  if (envMatch) return nonEmpty(process.env[envMatch[1].trim()]);

  const fileMatch = /^\{file:([^}]+)\}$/.exec(value);
  if (fileMatch) {
    const file = fileMatch[1].trim().replace(/^~(?=$|[\\/])/, os.homedir());
    try {
      return nonEmpty(await fs.readFile(file, 'utf8'));
    } catch {
      return null;
    }
  }

  return value;
};

const opencodeConfigFiles = () => {
  const files = [];
  const explicit = nonEmpty(process.env.OPENCODE_CONFIG);
  if (explicit) {
    files.push(explicit);
    if (!/\.jsonc?$/i.test(explicit)) {
      files.push(path.join(explicit, 'opencode.json'));
      files.push(path.join(explicit, 'opencode.jsonc'));
    }
  }

  const xdg = nonEmpty(process.env.XDG_CONFIG_HOME);
  const base = xdg ? path.join(xdg, 'opencode') : path.join(os.homedir(), '.config', 'opencode');
  files.push(path.join(base, 'opencode.json'));
  files.push(path.join(base, 'opencode.jsonc'));

  return [...new Set(files)];
};

const keyFromOpencodeConfig = async () => {
  for (const file of opencodeConfigFiles()) {
    let config;
    try {
      config = parseJsonc(await fs.readFile(file, 'utf8'));
    } catch {
      continue;
    }
    if (config === null || typeof config !== 'object') continue;

    const candidates = [
      config?.providers?.vercel?.settings?.apiKey,
      config?.providers?.vercel?.options?.apiKey,
      config?.provider?.vercel?.options?.apiKey,
      config?.providers?.vercel?.settings?.api_key,
      config?.provider?.vercel?.options?.api_key,
    ];
    for (const candidate of candidates) {
      const key = await expandConfigValue(candidate);
      if (key) return key;
    }
  }
  return null;
};

const keyFromAuthStore = async () => {
  const dataDirs = [
    nonEmpty(process.env.XDG_DATA_HOME) ? path.join(process.env.XDG_DATA_HOME, 'opencode') : null,
    path.join(os.homedir(), '.local', 'share', 'opencode'),
    nonEmpty(process.env.LOCALAPPDATA) ? path.join(process.env.LOCALAPPDATA, 'opencode') : null,
    nonEmpty(process.env.APPDATA) ? path.join(process.env.APPDATA, 'opencode') : null,
  ].filter(Boolean);

  for (const dir of dataDirs) {
    let auth;
    try {
      auth = JSON.parse(await fs.readFile(path.join(dir, 'auth.json'), 'utf8'));
    } catch {
      continue;
    }
    const entry = auth?.vercel ?? auth?.['vercel-ai-gateway'];
    if (!entry || typeof entry !== 'object') continue;
    const key = entry.type === 'oauth' ? nonEmpty(entry.access) : nonEmpty(entry.key) ?? nonEmpty(entry.token);
    if (key) return key;
  }
  return null;
};

const keyFromExtensionSettings = async () => {
  const base = nonEmpty(process.env.OPENCHAMBER_HOST_CALLBACK_URL);
  if (!base) return null;
  try {
    const response = await fetch(`${base.replace(/\/+$/, '')}${SERVICE_HOST_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'settings.read', input: {} }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return null;
    const body = await response.json();
    return nonEmpty(body?.result?.settings?.[SETTINGS_KEY]);
  } catch {
    return null;
  }
};

const resolveKey = async () => (
  (await keyFromExtensionSettings())
  ?? nonEmpty(process.env.VERCEL_TOKEN_PASS_API_KEY)
  ?? nonEmpty(process.env.AI_GATEWAY_API_KEY)
  ?? nonEmpty(process.env.VERCEL_AI_GATEWAY_API_KEY)
  ?? (await keyFromOpencodeConfig())
  ?? (await keyFromAuthStore())
);

// ---- TLS: extra root CAs ---------------------------------------------------
//
// OpenChamber spawns guest services with a cleaned environment, which drops
// NODE_EXTRA_CA_CERTS. Behind a TLS-inspecting proxy (e.g. Zscaler) the
// credits request then fails certificate verification even though the same
// request works in a normal shell. Load extra root CAs — from
// NODE_EXTRA_CA_CERTS when present, else the certs OpenChamber itself keeps
// in <config>/openchamber/certs — and add them to the default roots, so the
// intercepted chain verifies without trusting anything else.

const extraCaFiles = async () => {
  const fromEnv = nonEmpty(process.env.NODE_EXTRA_CA_CERTS);
  if (fromEnv) return [fromEnv];

  const configHome = nonEmpty(process.env.XDG_CONFIG_HOME) ?? path.join(os.homedir(), '.config');
  const certsDir = path.join(configHome, 'openchamber', 'certs');
  try {
    const entries = await fs.readdir(certsDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && /\.(pem|crt)$/i.test(entry.name))
      .map((entry) => path.join(certsDir, entry.name))
      .sort();
  } catch {
    return [];
  }
};

const loadExtraCas = async () => {
  const cas = [];
  for (const file of await extraCaFiles()) {
    try {
      const pem = await fs.readFile(file, 'utf8');
      if (pem.includes('BEGIN CERTIFICATE')) cas.push(pem);
    } catch {
      // Ignore an unreadable CA file; the default roots still apply.
    }
  }
  return cas;
};

const fetchCredits = (key, extraCas) => new Promise((resolve, reject) => {
  const url = new URL(CREDITS_URL);
  const transport = url.protocol === 'https:' ? https : http;
  const options = {
    method: 'GET',
    headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
  };
  if (url.protocol === 'https:' && extraCas.length > 0) {
    options.ca = [...tls.rootCertificates, ...extraCas];
  }
  const req = transport.request(url, options, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => resolve({
      status: res.statusCode ?? 0,
      body: Buffer.concat(chunks).toString('utf8'),
    }));
    res.on('error', reject);
  });
  req.setTimeout(15_000, () => req.destroy(new Error('request timed out after 15s')));
  req.on('error', reject);
  req.end();
});

// `fetch failed` alone (undici) hides the real reason in error.cause; TLS
// errors from https.request carry code/message on the error itself. Surface
// whichever is present so a failure is diagnosable from the card.
const describeError = (error) => {
  if (!(error instanceof Error)) return String(error);
  const code = error.cause?.code ?? error.code;
  const causeMessage = error.cause?.message;
  const suffix = code ? ` [${code}]` : '';
  const detail = causeMessage && causeMessage !== error.message ? `: ${causeMessage}` : '';
  return `${error.message}${suffix}${detail}`;
};

// ---- usage -----------------------------------------------------------------

const toUsage = (body) => {
  const pass = body?.token_pass;
  if (pass === null || pass === undefined || typeof pass !== 'object') {
    return failure('This team has no active Vercel Token Pass. Check that the key belongs to the team with Token Pass.');
  }

  const remaining = toAmount(pass.remaining);
  const window = pass.window && typeof pass.window === 'object' ? pass.window : null;
  const windowLimit = toAmount(window?.limit);
  const windowUsed = toAmount(window?.used);
  // Older API shapes omit `granted`. On Token Pass the 5-hour window is 20% of
  // the monthly allowance, so it can be inferred while a window is reported.
  const granted = toAmount(pass.granted) ?? (windowLimit !== null && windowLimit > 0 ? windowLimit * 5 : null);
  const resetsAt = toEpoch(pass.resets_at);

  const windows = {};

  if (granted !== null && granted > 0) {
    windows.monthly = {
      usedPercent: remaining === null ? null : clampPercent(((granted - remaining) / granted) * 100),
      resetAt: resetsAt,
    };
  } else if (remaining !== null) {
    windows.credits = {
      usedPercent: null,
      resetAt: resetsAt,
      valueLabel: `$${remaining.toFixed(2)} left`,
    };
  }

  if (window && windowLimit !== null && windowLimit > 0 && windowUsed !== null) {
    windows['5h'] = {
      usedPercent: clampPercent((windowUsed / windowLimit) * 100),
      windowSeconds: FIVE_HOURS,
      resetAt: toEpoch(window.resets_at),
    };
  }

  const planLabel = window
    ? 'Token Pass'
    : granted !== null && granted >= 10
      ? 'Token Pass Plus'
      : granted !== null
        ? 'Token Pass'
        : null;

  return {
    ok: true,
    configured: true,
    planLabel,
    usage: { windows },
  };
};

const readUsage = async () => {
  const key = await resolveKey();
  if (!key) {
    return failure(
      'No Vercel AI Gateway API key found. Paste one in Settings -> Extensions -> Vercel Token Pass, or set provider.vercel.options.apiKey in OpenCode.',
      false,
    );
  }

  let credits;
  try {
    credits = await fetchCredits(key, await loadExtraCas());
  } catch (error) {
    return failure(`Vercel AI Gateway did not answer at ${CREDITS_URL}: ${describeError(error)}`);
  }

  if (credits.status === 401 || credits.status === 403) {
    return failure('Vercel AI Gateway refused the API key. Update it in Settings -> Extensions -> Vercel Token Pass or in OpenCode.');
  }
  if (credits.status < 200 || credits.status >= 300) {
    return failure(`Vercel AI Gateway answered ${credits.status}.`);
  }

  let body;
  try {
    body = JSON.parse(credits.body);
  } catch {
    return failure('Vercel AI Gateway answered with something other than JSON.');
  }

  return toUsage(body);
};

// ---- server ----------------------------------------------------------------

const isUsageRequest = (wire) => (
  wire !== null
  && typeof wire === 'object'
  && wire.v === WIRE_VERSION
  && wire.method === 'usage.read'
);

const server = http.createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${TOKEN}`) {
    send(res, 401, { error: 'unauthorized' });
    return;
  }

  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (url.pathname === '/health') {
    send(res, 200, { ok: true });
    return;
  }
  if (url.pathname !== QUOTA_PATH || req.method !== 'POST') {
    send(res, 404, { error: 'not-found' });
    return;
  }

  readBody(req).then(async (raw) => {
    let wire;
    try {
      wire = JSON.parse(raw);
    } catch {
      send(res, 400, { error: 'bad-json' });
      return;
    }
    if (!isUsageRequest(wire)) {
      send(res, 400, { error: 'not-a-usage-call' });
      return;
    }
    send(res, 200, { ok: true, data: await readUsage() });
  }).catch(() => send(res, 500, { error: 'could-not-read-request' }));
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[vercel-token-pass] listening on 127.0.0.1:${PORT}`);
});
