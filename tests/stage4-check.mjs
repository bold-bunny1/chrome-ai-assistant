import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

// 1. Syntax check new/updated ES modules
for (const rel of [
  'src/utils/error-handler.js',
  'src/providers/gemini.js',
  'src/background/service-worker.js',
  'src/settings/settings.js',
]) {
  execFileSync(process.execPath, ['--check', path.join(root, rel)], { stdio: 'inherit' });
}

// Polyfill AbortController for Node 14 test runtime (native in Chrome 116+).
if (typeof globalThis.AbortController === 'undefined') {
  globalThis.AbortController = class AbortController {
    constructor() {
      const listeners = [];
      this.signal = {
        aborted: false,
        addEventListener: (_type, fn) => listeners.push(fn),
      };
      this.abort = () => {
        if (this.signal.aborted) return;
        this.signal.aborted = true;
        for (const fn of listeners) fn();
      };
    }
  };
}

// 2. Mock Chrome APIs
const store = {};
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));

globalThis.chrome = {
  storage: {
    local: {
      async get(keys) {
        if (!keys) return JSON.parse(JSON.stringify(store));
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const k of list) {
          if (k in store) out[k] = JSON.parse(JSON.stringify(store[k]));
        }
        return out;
      },
      async set(items) {
        for (const [k, v] of Object.entries(items)) {
          store[k] = JSON.parse(JSON.stringify(v));
        }
      },
    },
  },
  runtime: {
    getManifest: () => manifest,
    openOptionsPage: async () => {},
    onInstalled: { addListener: () => {} },
    onStartup: { addListener: () => {} },
    onMessage: { addListener: () => {} },
  },
  action: { onClicked: { addListener: () => {} } },
  commands: { onCommand: { addListener: () => {} } },
  tabs: { query: async () => [], sendMessage: async () => ({ ok: true }) },
};

const errMod = await import('../src/utils/error-handler.js');
const geminiMod = await import('../src/providers/gemini.js');
const swMod = await import('../src/background/service-worker.js');

// 3. Test error classification
const makeHeaders = (map) => ({ get: (k) => map[k.toLowerCase()] ?? null });

const e401 = errMod.classifyHttpError('gemini', 401, '{"error":{"message":"Unauthorized"}}');
assert.strictEqual(e401.code, errMod.ERROR_CODES.INVALID_API_KEY);
assert.strictEqual(e401.shouldSwitchProvider, true);

const eGemini400Key = errMod.classifyHttpError(
  'gemini',
  400,
  '{"error":{"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT"}}'
);
assert.strictEqual(eGemini400Key.code, errMod.ERROR_CODES.INVALID_API_KEY);

const e403 = errMod.classifyHttpError('gemini', 403, '{"error":{"message":"Permission denied"}}');
assert.strictEqual(e403.code, errMod.ERROR_CODES.ACCESS_DENIED);

const e429 = errMod.classifyHttpError(
  'gemini',
  429,
  '{"error":{"message":"Quota exceeded"}}',
  makeHeaders({ 'retry-after': '12' })
);
assert.strictEqual(e429.code, errMod.ERROR_CODES.RATE_LIMITED);
assert.strictEqual(e429.retryAfterMs, 12_000);
assert.strictEqual(e429.cooldownMs, 12_000);

const e404 = errMod.classifyHttpError('gemini', 404, '{"error":{"message":"Model not found"}}');
assert.strictEqual(e404.code, errMod.ERROR_CODES.INVALID_MODEL);

const e503 = errMod.classifyHttpError('gemini', 503, 'Service unavailable');
assert.strictEqual(e503.code, errMod.ERROR_CODES.SERVER_ERROR);
assert.strictEqual(e503.retryable, true);

// Test style prompts
for (const style of ['short', 'detailed', 'step-by-step', 'bullet-points']) {
  const prompt = errMod.buildSystemPrompt(style);
  assert.ok(prompt.length > 40);
}

// 4. Test Gemini provider with mocked fetch
const fakeKey = 'AIzaSyTestFakeKeyDoNotLeak12345';
const capturedRequests = [];

globalThis.fetch = async (url, options) => {
  capturedRequests.push({ url, options });
  return {
    ok: true,
    status: 200,
    headers: makeHeaders({}),
    async json() {
      return {
        candidates: [
          {
            content: {
              parts: [
                { thought: true, text: 'Internal thinking should be skipped.' },
                { text: 'Paris is the capital of France.' },
              ],
            },
            finishReason: 'STOP',
          },
        ],
      };
    },
  };
};

// Reject unsafe model IDs
await assert.rejects(
  () => geminiMod.generateAnswer({ question: 'Hi', apiKey: fakeKey, model: '../evil/path' }),
  (err) => err.code === errMod.ERROR_CODES.INVALID_MODEL
);

// Reject missing API key
await assert.rejects(
  () => geminiMod.generateAnswer({ question: 'Hi', apiKey: '   ', model: 'gemini-2.5-flash' }),
  (err) => err.code === errMod.ERROR_CODES.INVALID_API_KEY
);

// Verify successful call keeps API key strictly in header (not URL) and ignores thought part
const directRes = await geminiMod.generateAnswer({
  question: 'What is the capital of France?',
  apiKey: fakeKey,
  model: 'gemini-2.5-flash',
  style: 'short',
  maxTokens: 256,
});
assert.strictEqual(directRes.answer, 'Paris is the capital of France.');
assert.ok(!capturedRequests[0].url.includes(fakeKey), 'API key must NEVER appear in request URL');
assert.strictEqual(capturedRequests[0].options.headers['x-goog-api-key'], fakeKey);

// 5. Test service-worker QUESTION_DETECTED flow
// 5a. Unconfigured Gemini
const unconf = await swMod.handleMessage(
  { type: 'QUESTION_DETECTED', question: 'What is HTTP 429?', source: 'double-click' },
  { tab: { id: 1 } }
);
assert.strictEqual(unconf.ok, true);
assert.strictEqual(unconf.providerConfigured, false);

// 5b. Save Gemini config securely (ensure GET_STATUS never exposes key)
const saveRes = await swMod.handleMessage(
  {
    type: 'SAVE_PROVIDER_CONFIG',
    providerId: 'gemini',
    enabled: true,
    apiKey: fakeKey,
    model: 'gemini-2.5-flash-lite',
  },
  {}
);
assert.strictEqual(saveRes.ok, true);
assert.ok(!JSON.stringify(saveRes).includes(fakeKey), 'SAVE_PROVIDER_CONFIG must not echo raw key');

// 5c. Configured Gemini answers live question & records stats
const liveRes = await swMod.handleMessage(
  { type: 'QUESTION_DETECTED', question: 'What is the capital of France?', source: 'double-click' },
  { tab: { id: 1 } }
);
assert.strictEqual(liveRes.ok, true);
assert.strictEqual(liveRes.providerConfigured, true);
assert.strictEqual(liveRes.providerId, 'gemini');
assert.strictEqual(liveRes.model, 'gemini-2.5-flash-lite');
assert.strictEqual(liveRes.answer, 'Paris is the capital of France.');
assert.strictEqual(store.stats.totalRequests, 1);
assert.strictEqual(store.stats.successfulRequests, 1);
assert.strictEqual(store.stats.byProvider.gemini.successes, 1);

// 5d. forceRegenerate bypasses dedupe window
const regenRes = await swMod.handleMessage(
  {
    type: 'QUESTION_DETECTED',
    question: 'What is the capital of France?',
    source: 'double-click',
    forceRegenerate: true,
  },
  { tab: { id: 1 } }
);
assert.strictEqual(regenRes.ok, true);
assert.strictEqual(regenRes.accepted, true);
assert.strictEqual(store.stats.totalRequests, 2);

// 5e. Simulated HTTP 429 returns clean error without leaking API key
globalThis.fetch = async () => ({
  ok: false,
  status: 429,
  headers: makeHeaders({ 'retry-after': '5' }),
  async text() {
    return JSON.stringify({ error: { message: `Rate limit hit for ${fakeKey}` } });
  },
});

const failRes = await swMod.handleMessage(
  {
    type: 'QUESTION_DETECTED',
    question: 'Explain rate limiting?',
    source: 'double-click',
    forceRegenerate: true,
  },
  { tab: { id: 2 } }
);
assert.strictEqual(failRes.ok, false);
assert.strictEqual(failRes.errorCode, errMod.ERROR_CODES.RATE_LIMITED);
assert.ok(!JSON.stringify(failRes).includes(fakeKey), 'Error response must redact API key');
assert.strictEqual(
  store.stats.failedRequests,
  2,
  'Should record failed attempts for both gemini-2.5-flash-lite and fallback gemini-2.5-flash'
);

// 5f. TEST_PROVIDER surfaces error cleanly
const testFail = await swMod.handleMessage({ type: 'TEST_PROVIDER', providerId: 'gemini' }, {});
assert.strictEqual(testFail.ok, false);
assert.strictEqual(testFail.errorCode, errMod.ERROR_CODES.RATE_LIMITED);

// 5g. Timeout handling via AbortController
globalThis.fetch = (_url, options) =>
  new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    });
  });

await assert.rejects(
  () => errMod.fetchWithTimeout('gemini', 'https://example.com', {}, 2000),
  (err) => err.code === errMod.ERROR_CODES.TIMEOUT
);

console.log('ALL STAGE 4 CHECKS PASSED');
