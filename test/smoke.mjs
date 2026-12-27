import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const servicePath = path.join(root, 'service', 'main.js');
const TOKEN = 'test-service-token';
const CREDITS_PATH = '/v1/credits';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => server.close(resolve));

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const readBody = (req) => new Promise((resolve) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => resolve(body));
});

let lastCreditsAuth = null;
let creditsRequestCount = 0;

const HEALTHY = {
  balance: '5',
  token_pass: {
    granted: '5',
    remaining: '4.989972461',
    resets_at: '2027-01-26T08:00:00.000Z',
    window: {
      limit: '1',
      resets_at: '2026-12-27T13:02:45.887Z',
      started_at: '2026-12-27T08:02:45.887Z',
      used: '0.0064195638',
    },
  },
  total_used: '0.010027539',
};

const PLUS = {
  balance: '0',
  token_pass: {
    granted: '20',
    remaining: '12.5',
    resets_at: '2027-01-26T08:00:00.000Z',
    window: null,
  },
  total_used: '7.5',
};

const INFERRED = {
  balance: '0',
  token_pass: {
    remaining: '4',
    resets_at: '2027-01-26T08:00:00.000Z',
    window: {
      limit: '1',
      resets_at: '2026-12-27T13:02:45.887Z',
      started_at: '2026-12-27T08:02:45.887Z',
      used: '0.5',
    },
  },
};

const credits = http.createServer((req, res) => {
  if (req.method !== 'GET' || req.url !== CREDITS_PATH) {
    json(res, 404, { error: 'not-found' });
    return;
  }
  creditsRequestCount++;
  lastCreditsAuth = req.headers.authorization ?? null;
  const key = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  switch (key) {
    case 'good-key': json(res, 200, HEALTHY); return;
    case 'plus-key': json(res, 200, PLUS); return;
    case 'inferred-key': json(res, 200, INFERRED); return;
    case 'no-pass-key': json(res, 200, { balance: '0', token_pass: null, total_used: '0' }); return;
    case 'bad-key': json(res, 401, { error: { message: 'invalid api key' } }); return;
    case 'boom-key': json(res, 500, { error: { message: 'server error' } }); return;
    default: json(res, 401, { error: { message: 'unknown key' } }); return;
  }
});

let settings = null;
let lastCallbackAuth = null;
let lastCallbackBody = null;

const hostCallback = http.createServer(async (req, res) => {
  lastCallbackAuth = req.headers.authorization ?? null;
  const raw = await readBody(req);
  lastCallbackBody = raw;
  if (req.method !== 'POST' || req.url !== '/service/call') {
    json(res, 404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    return;
  }
  let call;
  try {
    call = JSON.parse(raw);
  } catch {
    json(res, 400, { error: { code: 'BAD_REQUEST', message: 'bad json' } });
    return;
  }
  if (call.method === 'settings.read') {
    json(res, 200, { result: { settings: settings ? { 'api-key': settings } : {} } });
    return;
  }
  json(res, 400, { error: { code: 'UNKNOWN_METHOD', message: 'unknown method' } });
});

const creditsPort = await listen(credits);
const callbackPort = await listen(hostCallback);
const servicePort = await freePort();
const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vtp-smoke-'));

const configDir = path.join(home, '.config', 'opencode');
const configJson = path.join(configDir, 'opencode.json');
const configJsonc = path.join(configDir, 'opencode.jsonc');
const authFile = path.join(home, '.local', 'share', 'opencode', 'auth.json');
await fs.mkdir(configDir, { recursive: true });
await fs.mkdir(path.dirname(authFile), { recursive: true });

const child = spawn(process.execPath, [servicePath], {
  env: {
    PATH: process.env.PATH ?? '',
    SystemRoot: process.env.SystemRoot ?? '',
    TEMP: process.env.TEMP ?? '',
    TMP: process.env.TMP ?? '',
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    LOCALAPPDATA: path.join(home, '.local', 'share'),
    APPDATA: path.join(home, '.local', 'share'),
    OPENCODE_TEST_KEY: 'good-key',
    OPENCHAMBER_SERVICE_PORT: String(servicePort),
    OPENCHAMBER_SERVICE_TOKEN: TOKEN,
    OPENCHAMBER_HOST_CALLBACK_URL: `http://127.0.0.1:${callbackPort}`,
    OPENCHAMBER_VERCEL_CREDITS_URL: `http://127.0.0.1:${creditsPort}${CREDITS_PATH}`,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let serviceLogs = '';
child.stdout.on('data', (chunk) => { serviceLogs += chunk; });
child.stderr.on('data', (chunk) => { serviceLogs += chunk; });

const base = `http://127.0.0.1:${servicePort}`;

const waitForHealth = async () => {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`service exited early:\n${serviceLogs}`);
    try {
      const res = await fetch(`${base}/health`, { headers: { authorization: `Bearer ${TOKEN}` } });
      if (res.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`service did not become healthy:\n${serviceLogs}`);
};

const usageCall = async (body = JSON.stringify({ v: 1, requestId: 'test', method: 'usage.read', provider: 'ext-vercel-token-pass', input: { credentials: {} } }), auth = `Bearer ${TOKEN}`) => {
  const res = await fetch(`${base}/quota`, {
    method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/json' },
    body,
  });
  const parsed = await res.json().catch(() => null);
  return { status: res.status, body: parsed };
};

const readUsage = async () => {
  const result = await usageCall();
  assert.equal(result.status, 200, `expected 200, got ${result.status}: ${JSON.stringify(result.body)}`);
  assert.equal(result.body.ok, true);
  return result.body.data;
};

const resetCredentials = async () => {
  await fs.rm(configJson, { force: true });
  await fs.rm(configJsonc, { force: true });
  await fs.rm(authFile, { force: true });
  settings = null;
  lastCallbackAuth = null;
  lastCallbackBody = null;
  lastCreditsAuth = null;
};

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('health endpoint answers with the service token', async () => {
  const res = await fetch(`${base}/health`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});

test('rejects requests without the service token', async () => {
  const res = await usageCall(undefined, 'Bearer wrong');
  assert.equal(res.status, 401);
});

test('rejects a malformed usage call', async () => {
  assert.equal((await usageCall(JSON.stringify({ v: 1, method: 'something.else' }))).status, 400);
  assert.equal((await usageCall('{not json')).status, 400);
});

test('reads Token Pass usage with the key from opencode.json', async () => {
  await resetCredentials();
  await fs.writeFile(configJson, JSON.stringify({ provider: { vercel: { options: { apiKey: 'good-key' } } } }));
  const data = await readUsage();
  assert.equal(data.ok, true);
  assert.equal(data.configured, true);
  assert.equal(data.planLabel, 'Token Pass');
  assert.equal(lastCreditsAuth, 'Bearer good-key');

  const monthly = data.usage.windows.monthly;
  assert.ok(monthly);
  assert.ok(Math.abs(monthly.usedPercent - ((5 - 4.989972461) / 5) * 100) < 1e-9);
  assert.equal(monthly.resetAt, Date.parse('2027-01-26T08:00:00.000Z'));
  assert.deepEqual(monthly.value, { kind: 'spend', spent: 5 - 4.989972461, limit: 5 });

  const fiveHour = data.usage.windows['5h'];
  assert.ok(fiveHour);
  assert.ok(Math.abs(fiveHour.usedPercent - 0.0064195638 * 100) < 1e-9);
  assert.equal(fiveHour.windowSeconds, 5 * 3600);
  assert.equal(fiveHour.resetAt, Date.parse('2026-12-27T13:02:45.887Z'));
  assert.deepEqual(fiveHour.value, { kind: 'spend', spent: 0.0064195638, limit: 1 });
});

test('parses opencode.jsonc with comments and trailing commas', async () => {
  await resetCredentials();
  await fs.writeFile(configJsonc, `{
    // legacy provider block
    "provider": {
      "vercel": {
        "options": {
          "apiKey": "plus-key", /* trailing comma below */
        },
      },
    },
  }`);
  const data = await readUsage();
  assert.equal(data.ok, true);
  assert.equal(lastCreditsAuth, 'Bearer plus-key');
});

test('reads the v2 providers.vercel.settings.apiKey and {env:...} references', async () => {
  await resetCredentials();
  await fs.writeFile(configJson, JSON.stringify({ providers: { vercel: { settings: { apiKey: '{env:OPENCODE_TEST_KEY}' } } } }));
  const data = await readUsage();
  assert.equal(data.ok, true);
  assert.equal(lastCreditsAuth, 'Bearer good-key');
});

test('an extension setting overrides the key in opencode.json', async () => {
  await resetCredentials();
  await fs.writeFile(configJson, JSON.stringify({ provider: { vercel: { options: { apiKey: 'bad-key' } } } }));
  settings = 'good-key';
  const data = await readUsage();
  assert.equal(data.ok, true);
  assert.equal(lastCreditsAuth, 'Bearer good-key');
  assert.equal(lastCallbackAuth, `Bearer ${TOKEN}`);
  assert.deepEqual(JSON.parse(lastCallbackBody), { method: 'settings.read', input: {} });
});

test('falls back to auth.json when opencode.json has no key', async () => {
  await resetCredentials();
  await fs.writeFile(authFile, JSON.stringify({ vercel: { type: 'api', key: 'good-key' } }));
  const data = await readUsage();
  assert.equal(data.ok, true);
  assert.equal(lastCreditsAuth, 'Bearer good-key');
});

test('Token Pass Plus has only the monthly window', async () => {
  await resetCredentials();
  await fs.writeFile(configJson, JSON.stringify({ provider: { vercel: { options: { apiKey: 'plus-key' } } } }));
  const data = await readUsage();
  assert.equal(data.ok, true);
  assert.equal(data.planLabel, 'Token Pass Plus');
  assert.deepEqual(Object.keys(data.usage.windows), ['monthly']);
  assert.equal(data.usage.windows.monthly.usedPercent, 37.5);
  assert.deepEqual(data.usage.windows.monthly.value, { kind: 'spend', spent: 7.5, limit: 20 });
});

test('infers granted from the 5-hour window when the API omits it', async () => {
  await resetCredentials();
  await fs.writeFile(configJson, JSON.stringify({ provider: { vercel: { options: { apiKey: 'inferred-key' } } } }));
  const data = await readUsage();
  assert.equal(data.ok, true);
  assert.equal(data.planLabel, 'Token Pass');
  assert.deepEqual(data.usage.windows.monthly.value, { kind: 'spend', spent: 1, limit: 5 });
  assert.equal(data.usage.windows.monthly.usedPercent, 20);
  assert.equal(data.usage.windows['5h'].usedPercent, 50);
});

test('missing key is reported as not configured', async () => {
  await resetCredentials();
  const before = creditsRequestCount;
  const data = await readUsage();
  assert.equal(data.ok, false);
  assert.equal(data.configured, false);
  assert.match(data.error, /No Vercel AI Gateway API key/);
  assert.equal(creditsRequestCount, before);
});

test('a key without an active Token Pass explains the problem', async () => {
  await resetCredentials();
  await fs.writeFile(configJson, JSON.stringify({ provider: { vercel: { options: { apiKey: 'no-pass-key' } } } }));
  const data = await readUsage();
  assert.equal(data.ok, false);
  assert.equal(data.configured, true);
  assert.match(data.error, /no active Vercel Token Pass/);
});

test('a refused key is reported as an authentication error', async () => {
  await resetCredentials();
  await fs.writeFile(configJson, JSON.stringify({ provider: { vercel: { options: { apiKey: 'bad-key' } } } }));
  const data = await readUsage();
  assert.equal(data.ok, false);
  assert.equal(data.configured, true);
  assert.match(data.error, /refused the API key/);
});

test('an upstream error is reported with its status', async () => {
  await resetCredentials();
  await fs.writeFile(configJson, JSON.stringify({ provider: { vercel: { options: { apiKey: 'boom-key' } } } }));
  const data = await readUsage();
  assert.equal(data.ok, false);
  assert.equal(data.configured, true);
  assert.match(data.error, /answered 500/);
});

let failed = 0;
try {
  await waitForHealth();
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(`ok - ${name}`);
    } catch (error) {
      failed++;
      console.error(`not ok - ${name}`);
      console.error(error);
    }
  }
} finally {
  child.kill();
  await close(credits);
  await close(hostCallback);
  await fs.rm(home, { recursive: true, force: true });
}

if (failed > 0) {
  console.error(`\n${failed} of ${tests.length} tests failed`);
  process.exitCode = 1;
} else {
  console.log(`\n${tests.length} tests passed`);
}
