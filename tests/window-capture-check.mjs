import assert from 'assert';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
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

// 1. Validate manifest.json for MV3 sidePanel window capture hygiene
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
assert.strictEqual(manifest.manifest_version, 3);
assert.ok(manifest.permissions.includes('sidePanel'), 'Must include sidePanel permission');
assert.ok(!manifest.permissions.includes('tabs'), 'Should not request tabs permission');
assert.ok(!manifest.host_permissions.includes('<all_urls>'), 'Should not request <all_urls>');
assert.strictEqual(manifest.side_panel?.default_path, 'src/sidepanel/sidepanel.html');
assert.ok(fs.existsSync(path.join(root, manifest.side_panel.default_path)));

// 2. Syntax check all ES modules & classic scripts
for (const rel of [
  'src/background/service-worker.js',
  'src/sidepanel/sidepanel.js',
  'src/popup-action/action.js',
  'src/settings/settings.js',
  'src/providers/gemini.js',
  'src/providers/openai-compatible.js',
  'src/utils/error-handler.js',
  'src/utils/storage.js',
]) {
  execFileSync(process.execPath, ['--check', path.join(root, rel)], { stdio: 'inherit' });
}
for (const rel of ['src/content/popup.js', 'src/content/content.js']) {
  new vm.Script(fs.readFileSync(path.join(root, rel), 'utf8'), { filename: rel });
}

// 3. Static safety & no-new-tab checks
const noNewTabFiles = [
  'src/background/service-worker.js',
  'src/sidepanel/sidepanel.js',
  'src/popup-action/action.js',
  'src/content/content.js',
  'src/content/popup.js',
];
for (const rel of noNewTabFiles) {
  const src = fs.readFileSync(path.join(root, rel), 'utf8');
  assert.ok(!/tabs\.create\s*\(/.test(src), `${rel} must NEVER call chrome.tabs.create`);
  assert.ok(!/windows\.create\s*\(/.test(src), `${rel} must NEVER call chrome.windows.create`);
  assert.ok(!/window\.open\s*\(/.test(src), `${rel} must NEVER call window.open`);
  assert.ok(!/\.innerHTML\s*=/.test(src), `${rel} must NEVER assign innerHTML`);
}

// 4. Mock chrome APIs for runtime testing
const store = {};
const tabMessages = [];
const extMessages = [];
let streamActive = true;
let captureVisibleTabCalls = 0;
let captureVisibleTabResult = 'data:image/jpeg;base64,TABFRAME';
const fakeStreamFrame = 'data:image/jpeg;base64,WINDOWFRAME';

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
    async sendMessage(msg) {
      extMessages.push(msg);
      if (msg.type === 'GRAB_STREAM_FRAME') {
        return streamActive
          ? { ok: true, dataUrl: fakeStreamFrame, sourceLabel: 'window', width: 1920, height: 1080 }
          : { ok: false, error: 'NO_LIVE_STREAM' };
      }
      return { ok: true };
    },
  },
  commands: { onCommand: { addListener: () => {} } },
  tabs: {
    async query() {
      return [{ id: 42, windowId: 7, active: true }];
    },
    async sendMessage(tabId, msg) {
      tabMessages.push({ tabId, msg });
      if (msg.type === 'HIDE_FOR_CAPTURE') {
        return { ok: true, question: '', options: [] };
      }
      return { ok: true };
    },
    async captureVisibleTab() {
      captureVisibleTabCalls += 1;
      if (!captureVisibleTabResult) throw new Error('activeTab denied');
      return captureVisibleTabResult;
    },
  },
};

const sw = await import('../src/background/service-worker.js');
const errMod = await import('../src/utils/error-handler.js');

// 5. Verify extractAnswerHeadline parser
assert.deepStrictEqual(
  errMod.extractAnswerHeadline('**Correct Option: C) 42**\nBecause 6 * 7 = 42.'),
  { label: 'Correct Option', value: 'C) 42' }
);
assert.deepStrictEqual(
  errMod.extractAnswerHeadline('**Correct Options: A) TCP; C) UDP**'),
  { label: 'Correct Options', value: 'A) TCP; C) UDP' }
);
assert.deepStrictEqual(
  errMod.extractAnswerHeadline('**Answer: O(n log n)**\nMerge sort divides recursively.'),
  { label: 'Answer', value: 'O(n log n)' }
);
assert.strictEqual(errMod.extractAnswerHeadline('Plain text without headline.'), null);

// 6. Configure Gemini + Groq + OpenRouter
const geminiKey = 'AIzaSyFakeGeminiKeyForTest123';
const groqKey = 'gsk_FakeGroqKeyForTest12345';
await sw.handleMessage(
  { type: 'SAVE_PROVIDER_CONFIG', providerId: 'gemini', enabled: true, apiKey: geminiKey },
  {}
);
await sw.handleMessage(
  { type: 'SAVE_PROVIDER_CONFIG', providerId: 'groq', enabled: true, apiKey: groqKey },
  {}
);

// 7. Test Gemini 2.5 Flash gets thinkingConfig & maxOutputTokens >= 2048,
//    AND test automatic failover Gemini 429 -> Groq succeeds + cooldown persisted
const calledUrls = [];
let geminiPayload = null;
const makeHeaders = (map) => ({ get: (k) => map[k.toLowerCase()] ?? null });

globalThis.fetch = async (url, options) => {
  calledUrls.push(url);
  if (url.includes('generativelanguage.googleapis.com')) {
    geminiPayload = JSON.parse(options.body);
    return {
      ok: false,
      status: 429,
      headers: makeHeaders({ 'retry-after': '30' }),
      async text() {
        return JSON.stringify({ error: { message: 'Quota exceeded' } });
      },
    };
  }
  return {
    ok: true,
    status: 200,
    headers: makeHeaders({}),
    async json() {
      return {
        model: 'qwen/qwen3.8-27b',
        choices: [
          {
            message: { content: '**Correct Option: B) Paris**\nParis is the capital of France.' },
            finish_reason: 'stop',
          },
        ],
      };
    },
  };
};

const scanRes = await sw.handleMessage(
  { type: 'CAPTURE_AND_SOLVE', source: 'keyboard-shortcut' },
  {}
);
assert.strictEqual(scanRes.ok, true);
assert.strictEqual(scanRes.captureMethod, 'stream', 'Should prefer live window stream');
assert.strictEqual(captureVisibleTabCalls, 0, 'Should NOT call captureVisibleTab when stream is live');
assert.strictEqual(scanRes.providerId, 'groq', 'Should fail over from Gemini models to Groq');
assert.strictEqual(
  scanRes.switchedFrom,
  'Google Gemini (gemini-2.5-flash), Google Gemini (gemini-2.5-flash-lite)'
);
assert.ok(geminiPayload.generationConfig.maxOutputTokens >= 2048, 'Gemini 2.5 needs >=2048 token headroom');
assert.ok(geminiPayload.generationConfig.thinkingConfig, 'Gemini 2.5 flash should set thinkingConfig');
assert.ok(
  geminiPayload.contents[0].parts[0].inline_data.data === 'WINDOWFRAME',
  'Should send live stream frame bytes to AI'
);
assert.ok(store.cooldowns['gemini::gemini-2.5-flash'] > Date.now(), 'Model cooldown must be persisted');
assert.ok(store.cooldowns['gemini::gemini-2.5-flash-lite'] > Date.now(), 'Fallback model cooldown must be persisted');
assert.ok(store.cooldowns.gemini > Date.now(), 'Gemini provider cooldown must be set when all models cool');
assert.strictEqual(store.stats.failoverSwitches, 1, 'failoverSwitches should increment');

// Verify floating in-page popup ALWAYS received SHOW_VISION_RESULT
assert.ok(
  tabMessages.some((m) => m.tabId === 42 && m.msg.type === 'HIDE_FOR_CAPTURE'),
  'Should hide floating popup before capture'
);
assert.ok(
  tabMessages.some((m) => m.tabId === 42 && m.msg.type === 'SHOW_VISION_RESULT' && m.msg.result.ok),
  'Should float answer result directly on the active tab'
);

// 8. Second request while Gemini is in cooldown should skip Gemini and call Groq directly!
calledUrls.length = 0;
const secondRes = await sw.handleMessage(
  { type: 'CAPTURE_AND_SOLVE', source: 'toolbar-popup' },
  {}
);
assert.strictEqual(secondRes.ok, true);
assert.strictEqual(secondRes.providerId, 'groq');
assert.strictEqual(calledUrls.length, 1, 'Should skip cooling Gemini and hit Groq directly');
assert.ok(calledUrls[0].includes('api.groq.com'));

// 9. Test CLEAR_COOLDOWNS resets cooldowns
const clearRes = await sw.handleMessage({ type: 'CLEAR_COOLDOWNS' }, {});
assert.strictEqual(clearRes.ok, true);
assert.strictEqual(Object.keys(store.cooldowns).length, 0);

// 9b. Test same-provider model switching: gemini-2.5-flash 429 -> gemini-2.5-flash-lite 200!
calledUrls.length = 0;
globalThis.fetch = async (url) => {
  calledUrls.push(url);
  if (url.includes('gemini-2.5-flash:generateContent')) {
    return {
      ok: false,
      status: 429,
      headers: makeHeaders({ 'retry-after': '20' }),
      async text() {
        return JSON.stringify({ error: { message: 'RPM limit hit on flash' } });
      },
    };
  }
  return {
    ok: true,
    status: 200,
    headers: makeHeaders({}),
    async json() {
      return {
        candidates: [
          {
            content: { parts: [{ text: '**Answer: 4**' }] },
            finishReason: 'STOP',
          },
        ],
      };
    },
  };
};
const modelSwitchRes = await sw.handleMessage(
  { type: 'CAPTURE_AND_SOLVE', source: 'keyboard-shortcut' },
  {}
);
assert.strictEqual(modelSwitchRes.ok, true);
assert.strictEqual(modelSwitchRes.providerId, 'gemini');
assert.strictEqual(modelSwitchRes.model, 'gemini-2.5-flash-lite');
assert.strictEqual(modelSwitchRes.switchedFrom, 'Google Gemini (gemini-2.5-flash)');
assert.ok(store.cooldowns['gemini::gemini-2.5-flash'] > Date.now());
assert.ok(!store.cooldowns.gemini, 'Provider should NOT be fully cooled while flash-lite still works');

// Restore normal mock fetch for remaining tests
globalThis.fetch = async (url) => ({
  ok: true,
  status: 200,
  headers: makeHeaders({}),
  async json() {
    if (url.includes('generativelanguage.googleapis.com')) {
      return { candidates: [{ content: { parts: [{ text: '**Answer: OK**' }] }, finishReason: 'STOP' }] };
    }
    return {
      model: 'qwen/qwen3.8-27b',
      choices: [{ message: { content: '**Answer: OK**' }, finish_reason: 'stop' }],
    };
  },
});

// 9c. Test auth error (401) short-circuits remaining models on same provider
await sw.handleMessage({ type: 'CLEAR_COOLDOWNS' }, {});
calledUrls.length = 0;
globalThis.fetch = async (url) => {
  calledUrls.push(url);
  if (url.includes('generativelanguage.googleapis.com')) {
    return {
      ok: false,
      status: 401,
      headers: makeHeaders({}),
      async text() {
        return JSON.stringify({ error: { message: 'Invalid key' } });
      },
    };
  }
  return {
    ok: true,
    status: 200,
    headers: makeHeaders({}),
    async json() {
      return {
        model: 'qwen/qwen3.8-27b',
        choices: [{ message: { content: '**Answer: Groq OK**' }, finish_reason: 'stop' }],
      };
    },
  };
};
const authFailRes = await sw.handleMessage(
  { type: 'CAPTURE_AND_SOLVE', source: 'keyboard-shortcut' },
  {}
);
assert.strictEqual(authFailRes.ok, true);
assert.strictEqual(authFailRes.providerId, 'groq');
assert.strictEqual(
  calledUrls.filter((u) => u.includes('generativelanguage.googleapis.com')).length,
  1,
  'Auth error must skip remaining Gemini models immediately'
);
await sw.handleMessage({ type: 'CLEAR_COOLDOWNS' }, {});

// 10. Test SAVE_PROVIDER_ORDER persists priority order
const orderRes = await sw.handleMessage(
  { type: 'SAVE_PROVIDER_ORDER', order: ['groq', 'gemini', 'openrouter', 'cerebras'] },
  {}
);
assert.strictEqual(orderRes.ok, true);
assert.strictEqual(orderRes.providerOrder[0], 'groq');

// 11. Test captureVisibleTab fallback when no live stream is active
streamActive = false;
const tabFallbackRes = await sw.handleMessage(
  { type: 'CAPTURE_AND_SOLVE', preferredCapture: 'auto' },
  {}
);
assert.strictEqual(tabFallbackRes.ok, true);
assert.strictEqual(tabFallbackRes.captureMethod, 'tab');
assert.strictEqual(captureVisibleTabCalls, 1);

// 12. Test UPDATE_SETTINGS persists preferences
const prefRes = await sw.handleMessage(
  {
    type: 'UPDATE_SETTINGS',
    settings: { answerStyle: 'step-by-step', captureQuality: 95, showInPagePopup: true },
  },
  {}
);
assert.strictEqual(prefRes.ok, true);
assert.strictEqual(store.settings.answerStyle, 'step-by-step');
assert.strictEqual(store.settings.captureQuality, 95);

console.log('ALL WINDOW CAPTURE & FAILOVER CHECKS PASSED');
