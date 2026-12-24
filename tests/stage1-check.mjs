import assert from 'assert';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const clone = (val) => (val === undefined ? undefined : JSON.parse(JSON.stringify(val)));

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function readPngSize(filePath) {
  const buf = fs.readFileSync(filePath);
  const sig = buf.subarray(0, 8);
  assert.deepEqual(
    [...sig],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    `Invalid PNG signature: ${filePath}`
  );
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

function assertFileExists(relPath) {
  const abs = path.join(root, relPath);
  assert.ok(fs.existsSync(abs), `Missing referenced file: ${relPath}`);
  return abs;
}

// 1. Validate manifest.json structure and MV3 hygiene
const manifestPath = assertFileExists('manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

assert.strictEqual(manifest.manifest_version, 3, 'Must use Manifest V3');
assert.strictEqual(typeof manifest.name, 'string');
assert.ok(manifest.name.length > 0);
assert.strictEqual(typeof manifest.version, 'string');
assert.strictEqual(manifest.background?.type, 'module', 'Service worker should use ES modules');
assert.ok(
  !manifest.permissions.includes('tabs'),
  'Should not request unnecessary "tabs" permission'
);
assert.ok(
  !manifest.host_permissions.includes('<all_urls>'),
  'Should not request broad "<all_urls>" host permission'
);

// Check all referenced files exist
assertFileExists(manifest.background.service_worker);
assertFileExists(manifest.options_ui.page);
for (const cs of manifest.content_scripts) {
  for (const jsFile of cs.js) assertFileExists(jsFile);
}
for (const [size, iconRel] of Object.entries(manifest.icons)) {
  const iconAbs = assertFileExists(iconRel);
  const dims = readPngSize(iconAbs);
  const expected = Number(size);
  assert.equal(dims.width, expected, `Icon ${iconRel} width mismatch`);
  assert.equal(dims.height, expected, `Icon ${iconRel} height mismatch`);
}
for (const [size, iconRel] of Object.entries(manifest.action.default_icon)) {
  const iconAbs = assertFileExists(iconRel);
  const dims = readPngSize(iconAbs);
  const expected = Number(size);
  assert.equal(dims.width, expected, `Action icon ${iconRel} width mismatch`);
  assert.equal(dims.height, expected, `Action icon ${iconRel} height mismatch`);
}

// 2. Check JS syntax on all .js files under src/
const jsFiles = [
  'src/utils/storage.js',
  'src/background/service-worker.js',
  'src/settings/settings.js',
];
for (const rel of jsFiles) {
  const abs = assertFileExists(rel);
  execFileSync(process.execPath, ['--check', abs], { stdio: 'inherit' });
}
// Validate content.js specifically as a classic script (MV3 content scripts are non-module)
const contentScriptAbs = assertFileExists('src/content/content.js');
new vm.Script(fs.readFileSync(contentScriptAbs, 'utf8'), { filename: 'src/content/content.js' });

// 3. Mock chrome APIs and test storage.js + service-worker.js
const store = {};
const listeners = {
  onInstalled: [],
  onStartup: [],
  onClicked: [],
  onCommand: [],
  onMessage: [],
};
let optionsOpenedCount = 0;

globalThis.chrome = {
  storage: {
    local: {
      async get(keys) {
        if (keys === null || keys === undefined) return { ...store };
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const k of list) {
          if (k in store) out[k] = clone(store[k]);
        }
        return out;
      },
      async set(items) {
        for (const [k, v] of Object.entries(items)) {
          store[k] = clone(v);
        }
      },
    },
  },
  runtime: {
    getManifest: () => manifest,
    openOptionsPage: async () => {
      optionsOpenedCount += 1;
    },
    onInstalled: { addListener: (fn) => listeners.onInstalled.push(fn) },
    onStartup: { addListener: (fn) => listeners.onStartup.push(fn) },
    onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
  },
  action: {
    onClicked: { addListener: (fn) => listeners.onClicked.push(fn) },
  },
  commands: {
    onCommand: { addListener: (fn) => listeners.onCommand.push(fn) },
  },
  tabs: {
    query: async () => [],
    sendMessage: async () => ({ ok: true }),
  },
};

const storageMod = await import('../src/utils/storage.js');
const swMod = await import('../src/background/service-worker.js');

// Verify no hardcoded keys exist
for (const provider of Object.values(storageMod.DEFAULT_PROVIDERS)) {
  assert.equal(provider.apiKey, '', `Provider ${provider.id} must not hardcode an API key`);
}

// Verify redaction
const fakeKey = 'AIzaSyFakeSecretValue1234567890';
assert.ok(!storageMod.redactSecrets(`Bearer ${fakeKey}`).includes(fakeKey));
assert.ok(!storageMod.redactSecrets(`key=${fakeKey}`).includes(fakeKey));
assert.equal(storageMod.maskApiKey(''), '');
assert.equal(storageMod.maskApiKey('gsk_1234567890abcdef'), 'gsk_••••cdef');

// Verify idempotent defaults initialization
const firstInit = await storageMod.ensureDefaults();
assert.ok(firstInit.length === 5, 'Should initialize all 5 top-level storage keys');
const secondInit = await storageMod.ensureDefaults();
assert.deepEqual(secondInit, [], 'Second ensureDefaults call should be a no-op');

// Verify PING handler
const pingRes = await swMod.handleMessage({ type: 'PING' }, { tab: { id: 7 } });
assert.strictEqual(pingRes.ok, true);
assert.ok(pingRes.stage >= 1, 'Stage should be >= 1');
assert.strictEqual(pingRes.version, manifest.version);
assert.strictEqual(pingRes.fromTabId, 7);

// Verify GET_STATUS never leaks raw API keys
store.providers.groq.apiKey = 'gsk_supersecretkey9999';
store.providers.groq.enabled = true;
const statusRes = await swMod.handleMessage({ type: 'GET_STATUS' }, {});
assert.equal(statusRes.ok, true);
const serializedStatus = JSON.stringify(statusRes);
assert.ok(!serializedStatus.includes('gsk_supersecretkey9999'), 'GET_STATUS must never expose raw API keys');
const groqSummary = statusRes.providers.find((p) => p.id === 'groq');
assert.equal(groqSummary.hasApiKey, true);
assert.equal(groqSummary.keyPreview, 'gsk_••••9999');

// Verify OPEN_SETTINGS handler
const openRes = await swMod.handleMessage({ type: 'OPEN_SETTINGS' }, {});
assert.equal(openRes.ok, true);
assert.equal(optionsOpenedCount, 1);

// Verify unknown & invalid messages handled cleanly
const badRes = await swMod.handleMessage(null, {});
assert.equal(badRes.ok, false);
const unknownRes = await swMod.handleMessage({ type: 'NO_SUCH_TYPE' }, {});
assert.equal(unknownRes.ok, false);

// 4. Test content.js duplicate-injection guard & message handler
const detectorCode = fs.readFileSync(path.join(root, 'src/content/question-detector.js'), 'utf8');
const csCode = fs.readFileSync(path.join(root, 'src/content/content.js'), 'utf8');
const csListeners = [];
const sandbox = {
  chrome: {
    runtime: {
      onMessage: { addListener: (fn) => csListeners.push(fn) },
    },
  },
  location: { origin: 'https://example.com' },
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(detectorCode, sandbox);
vm.runInContext(csCode, sandbox);
vm.runInContext(csCode, sandbox); // Inject twice to test guard

assert.equal(csListeners.length, 1, 'Content script must guard against duplicate injection');

let csReply = null;
csListeners[0]({ type: 'PING' }, {}, (res) => {
  csReply = res;
});
assert.equal(csReply?.ok, true);
assert.equal(csReply?.context, 'content-script');

let triggerReply = null;
const keepOpen = csListeners[0]({ type: 'TRIGGER_QUESTION' }, {}, (res) => {
  triggerReply = res;
});
assert.strictEqual(keepOpen, true, 'Async TRIGGER_QUESTION handler must return true');
await new Promise((resolve) => setTimeout(resolve, 10));
assert.strictEqual(triggerReply?.ok, true);
assert.strictEqual(triggerReply?.handled, false);

console.log('ALL STAGE 1 CHECKS PASSED');
