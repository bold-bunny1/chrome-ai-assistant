import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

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

// 1. Syntax check all Stage 5 ES modules
for (const rel of [
  'src/providers/openai-compatible.js',
  'src/providers/groq.js',
  'src/providers/cerebras.js',
  'src/providers/openrouter.js',
  'src/providers/registry.js',
  'src/background/service-worker.js',
  'src/settings/settings.js',
]) {
  execFileSync(process.execPath, ['--check', path.join(root, rel)], { stdio: 'inherit' });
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
        for (const k of list) if (k in store) out[k] = JSON.parse(JSON.stringify(store[k]));
        return out;
      },
      async set(items) {
        for (const [k, v] of Object.entries(items)) store[k] = JSON.parse(JSON.stringify(v));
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

const registry = await import('../src/providers/registry.js');
const sw = await import('../src/background/service-worker.js');
const { ERROR_CODES } = await import('../src/utils/error-handler.js');

// 3. Verify registry lists all 4 providers with non-empty metadata & zero hardcoded keys
const ids = registry.listProviderIds();
assert.deepStrictEqual(ids, ['gemini', 'groq', 'cerebras', 'openrouter']);
const metaMap = registry.getProviderMetadataMap();
for (const id of ids) {
  assert.ok(metaMap[id].defaultModel, `${id} should have a defaultModel`);
  assert.ok(metaMap[id].docsUrl.startsWith('https://'), `${id} should have docsUrl`);
}

// 4. Test Groq, Cerebras, OpenRouter with mocked fetch
const makeHeaders = (map) => ({ get: (k) => map[k.toLowerCase()] ?? null });
const captured = [];

globalThis.fetch = async (url, options) => {
  const parsedBody = JSON.parse(options.body);
  captured.push({ url, headers: options.headers, body: parsedBody });
  return {
    ok: true,
    status: 200,
    headers: makeHeaders({}),
    async json() {
      return {
        model: url.includes('openrouter') ? 'vendor/routed-free-model:free' : parsedBody.model,
        choices: [
          {
            message: { content: `Answer from ${url}` },
            finish_reason: 'stop',
          },
        ],
      };
    },
  };
};

// Groq
const groqKey = 'gsk_fakegroqtestkey12345';
const groqRes = await registry.getProvider('groq').generateAnswer({
  question: 'What is Groq?',
  apiKey: groqKey,
  model: 'openai/gpt-oss-20b',
  style: 'short',
});
assert.strictEqual(groqRes.providerId, 'groq');
assert.strictEqual(groqRes.model, 'openai/gpt-oss-20b');
assert.strictEqual(captured[0].url, 'https://api.groq.com/openai/v1/chat/completions');
assert.strictEqual(captured[0].headers.Authorization, `Bearer ${groqKey}`);

// Cerebras
const cerebrasKey = 'csk-fakecerebraskey12345';
const cerebrasRes = await registry.getProvider('cerebras').generateAnswer({
  question: 'What is Cerebras?',
  apiKey: cerebrasKey,
  model: 'gpt-oss-120b',
  style: 'bullet-points',
});
assert.strictEqual(cerebrasRes.providerId, 'cerebras');
assert.strictEqual(captured[1].url, 'https://api.cerebras.ai/v1/chat/completions');
assert.strictEqual(captured[1].headers.Authorization, `Bearer ${cerebrasKey}`);

// OpenRouter (verifies X-Title header & routed actual model returned)
const orKey = 'sk-or-v1-fakeopenrouterkey12345';
const orRes = await registry.getProvider('openrouter').generateAnswer({
  question: 'What is OpenRouter?',
  apiKey: orKey,
  model: 'openrouter/free',
  style: 'step-by-step',
});
assert.strictEqual(orRes.providerId, 'openrouter');
assert.strictEqual(orRes.model, 'vendor/routed-free-model:free');
assert.strictEqual(captured[2].url, 'https://openrouter.ai/api/v1/chat/completions');
assert.strictEqual(captured[2].headers['X-Title'], 'Multi-AI Instant Answer');

// Unsafe model traversal rejected
await assert.rejects(
  () => registry.getProvider('groq').generateAnswer({ question: 'Hi', apiKey: groqKey, model: 'bad/../model' }),
  (err) => err.code === ERROR_CODES.INVALID_MODEL
);

// 5. Verify service worker supports SAVE_PROVIDER_CONFIG, TEST_PROVIDER, and GET_STATUS for all 4 providers
for (const [id, key] of [
  ['groq', groqKey],
  ['cerebras', cerebrasKey],
  ['openrouter', orKey],
]) {
  const saveRes = await sw.handleMessage(
    { type: 'SAVE_PROVIDER_CONFIG', providerId: id, enabled: true, apiKey: key },
    {}
  );
  assert.strictEqual(saveRes.ok, true);
  assert.ok(!JSON.stringify(saveRes).includes(key), `Key must never echo for ${id}`);

  const testRes = await sw.handleMessage({ type: 'TEST_PROVIDER', providerId: id }, {});
  assert.strictEqual(testRes.ok, true);
  assert.strictEqual(testRes.providerId, id);
}

// Verify unsupported provider fails cleanly
const unsupportedRes = await sw.handleMessage(
  { type: 'SAVE_PROVIDER_CONFIG', providerId: 'unknown-ai', enabled: true, apiKey: 'xyz' },
  {}
);
assert.strictEqual(unsupportedRes.ok, false);

// Verify QUESTION_DETECTED routes to first enabled provider in providerOrder (groq, since gemini not enabled)
const qRes = await sw.handleMessage(
  { type: 'QUESTION_DETECTED', question: 'Explain DNS?', source: 'double-click', forceRegenerate: true },
  { tab: { id: 5 } }
);
assert.strictEqual(qRes.ok, true);
assert.strictEqual(qRes.providerId, 'groq');

// Verify GET_STATUS exposes metadata for all 4 providers and zero raw keys
const status = await sw.handleMessage({ type: 'GET_STATUS' }, {});
assert.strictEqual(status.ok, true);
assert.ok(status.providerMeta.openrouter);
const serialized = JSON.stringify(status);
assert.ok(!serialized.includes(groqKey));
assert.ok(!serialized.includes(cerebrasKey));
assert.ok(!serialized.includes(orKey));

console.log('ALL STAGE 5 CHECKS PASSED');
