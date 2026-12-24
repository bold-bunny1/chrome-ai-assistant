import assert from 'assert';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

// Minimal DOM mock supporting Shadow DOM, createElement/createElementNS, text nodes, attributes, classes, and events.
function createMockDocument() {
  const listeners = new Map();

  class MockClassList {
    constructor() { this.set = new Set(); }
    add(...cls) { cls.forEach((c) => this.set.add(c)); }
    remove(...cls) { cls.forEach((c) => this.set.delete(c)); }
    contains(c) { return this.set.has(c); }
  }

  class MockNode {
    constructor(nodeType) {
      this.nodeType = nodeType;
      this.parentNode = null;
      this.childNodes = [];
    }
    appendChild(child) {
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    append(...children) {
      for (const c of children) this.appendChild(c);
    }
    remove() {
      if (this.parentNode) {
        const idx = this.parentNode.childNodes.indexOf(this);
        if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
        this.parentNode = null;
      }
    }
    get isConnected() {
      let cur = this;
      while (cur.parentNode) cur = cur.parentNode;
      return cur === doc.documentElement || cur === doc;
    }
    get textContent() {
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(val) {
      this.childNodes = [];
      if (val !== '' && val !== null && val !== undefined) {
        const tn = new MockTextNode(String(val));
        this.appendChild(tn);
      }
    }
  }

  class MockTextNode extends MockNode {
    constructor(text) {
      super(3);
      this._text = String(text);
    }
    get textContent() { return this._text; }
    set textContent(val) { this._text = String(val); }
  }

  class MockElement extends MockNode {
    constructor(tagName, ns = 'html') {
      super(1);
      this.tagName = tagName.toUpperCase();
      this.namespaceURI = ns;
      this.attrs = {};
      this.style = {};
      this.classList = new MockClassList();
      this.listeners = new Map();
      this.hidden = false;
      this.disabled = false;
      this.shadowRoot = null;
    }
    set id(val) { this.attrs.id = val; }
    get id() { return this.attrs.id || ''; }
    set className(val) {
      this.classList = new MockClassList();
      String(val || '').split(/\s+/).filter(Boolean).forEach((c) => this.classList.add(c));
    }
    get className() { return [...this.classList.set].join(' '); }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k] ?? null; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatchClick() {
      const list = this.listeners.get('click') || [];
      for (const fn of list) fn({ target: this, button: 0, stopPropagation: () => {} });
    }
    attachShadow(opts) {
      this.shadowRoot = new MockNode(11);
      this.shadowRoot.mode = opts.mode;
      this.shadowRoot.host = this;
      return this.shadowRoot;
    }
    getBoundingClientRect() {
      return { left: parseFloat(this.style.left) || 20, top: parseFloat(this.style.top) || 20, width: 410, height: 220 };
    }
    closest() { return null; }
  }

  function findAll(rootNode, predicate, out = []) {
    if (!rootNode) return out;
    if (predicate(rootNode)) out.push(rootNode);
    for (const c of rootNode.childNodes || []) findAll(c, predicate, out);
    if (rootNode.shadowRoot) findAll(rootNode.shadowRoot, predicate, out);
    return out;
  }

  const doc = {
    documentElement: new MockElement('html'),
    body: new MockElement('body'),
    createElement: (tag) => new MockElement(tag, 'html'),
    createElementNS: (ns, tag) => new MockElement(tag, ns),
    createTextNode: (txt) => new MockTextNode(txt),
    getElementById: (id) => findAll(doc.documentElement, (n) => n.nodeType === 1 && n.id === id)[0] || null,
    findAll,
    listeners,
  };
  doc.documentElement.appendChild(doc.body);
  return doc;
}

// 1. Validate manifest.json Stage 3 entries
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
assert.deepStrictEqual(manifest.content_scripts[0].js, [
  'src/content/question-detector.js',
  'src/content/popup.js',
  'src/content/content.js',
]);
assert.ok(
  manifest.web_accessible_resources?.some((r) => r.resources.includes('src/content/popup.css')),
  'popup.css must be listed in web_accessible_resources'
);
assert.ok(fs.existsSync(path.join(root, 'src/content/popup.css')));
new vm.Script(fs.readFileSync(path.join(root, 'src/content/popup.js'), 'utf8'));
new vm.Script(fs.readFileSync(path.join(root, 'src/content/content.js'), 'utf8'));

// 2. Load popup.js into mock DOM sandbox
const doc = createMockDocument();
const windowListeners = new Map();
let copiedText = '';
let regenCount = 0;
let settingsCount = 0;
let closeCount = 0;

const sandbox = {
  Date,
  Math,
  Number,
  String,
  Array,
  Set,
  Map,
  Object,
  RegExp,
  console,
  setTimeout,
  clearTimeout,
  innerWidth: 1280,
  innerHeight: 720,
  document: doc,
  navigator: {
    clipboard: {
      writeText: async (text) => {
        copiedText = text;
      },
    },
  },
  chrome: {
    runtime: {
      getURL: (p) => `chrome-extension://test-id/${p}`,
    },
  },
  addEventListener: (type, fn) => {
    if (!windowListeners.has(type)) windowListeners.set(type, new Set());
    windowListeners.get(type).add(fn);
  },
  removeEventListener: (type, fn) => {
    windowListeners.get(type)?.delete(fn);
  },
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(root, 'src/content/popup.js'), 'utf8'), sandbox);

const popup = sandbox.MultiAIAnswerPopup;
assert.ok(popup, 'MultiAIAnswerPopup should be exposed');

popup.setHandlers({
  onRegenerate: () => { regenCount += 1; },
  onOpenSettings: () => { settingsCount += 1; },
  onClose: () => { closeCount += 1; },
});

// 3. Test singleton Shadow DOM creation (no duplicates)
popup.showLoading({ question: 'What is HTTP 429?', providerLabel: 'Groq', theme: 'dark' });
popup.showLoading({ question: 'What is Shadow DOM?', providerLabel: 'Gemini', theme: 'light' });

const hosts = doc.findAll(doc.documentElement, (n) => n.nodeType === 1 && n.id === popup.HOST_ID);
assert.strictEqual(hosts.length, 1, 'Only one popup host element must exist');
assert.ok(hosts[0].shadowRoot, 'Popup must use Shadow DOM');
assert.strictEqual(hosts[0].getAttribute('data-theme'), 'light');
assert.strictEqual(popup.isOpen(), true);

// Verify stylesheet link inside Shadow DOM
const links = doc.findAll(hosts[0].shadowRoot, (n) => n.nodeType === 1 && n.tagName === 'LINK');
assert.strictEqual(links.length, 1);
assert.strictEqual(links[0].href, 'chrome-extension://test-id/src/content/popup.css');

// 4. Verify XSS safety + safe markdown rendering
const xssAnswer = [
  '# Summary',
  'Use **rate limiting** and *retry* with `HTTP 429`.',
  '<script>alert("xss")</script><img src=x onerror="alert(2)">',
  '- First item',
  '- Second item',
  '1. Step one',
  '2. Step two',
  '```js',
  'console.log("safe");',
  '```',
].join('\n');

popup.showAnswer({
  answer: xssAnswer,
  providerLabel: 'Groq',
  model: 'llama-model',
  switchedFrom: 'Gemini',
});

const answerEl = doc.findAll(hosts[0].shadowRoot, (n) => n.nodeType === 1 && n.classList?.contains('answer'))[0];
assert.strictEqual(answerEl.hidden, false);

// Zero injected dangerous tags anywhere in Shadow DOM
const dangerousTags = doc.findAll(
  answerEl,
  (n) => n.nodeType === 1 && ['SCRIPT', 'IMG', 'IFRAME', 'SVG', 'OBJECT'].includes(n.tagName)
);
assert.strictEqual(dangerousTags.length, 0, 'AI output must never produce executable HTML/script tags');
assert.ok(answerEl.textContent.includes('<script>alert("xss")</script>'), 'Raw HTML should appear as inert text');

// Verify markdown elements created safely
assert.strictEqual(doc.findAll(answerEl, (n) => n.nodeType === 1 && n.tagName === 'STRONG').length, 1);
assert.strictEqual(doc.findAll(answerEl, (n) => n.nodeType === 1 && n.tagName === 'EM').length, 1);
assert.strictEqual(doc.findAll(answerEl, (n) => n.nodeType === 1 && n.tagName === 'UL').length, 1);
assert.strictEqual(doc.findAll(answerEl, (n) => n.nodeType === 1 && n.tagName === 'OL').length, 1);
assert.strictEqual(doc.findAll(answerEl, (n) => n.nodeType === 1 && n.tagName === 'PRE').length, 1);

// Verify provider/model pill and switch badge
const providerPill = doc.findAll(hosts[0].shadowRoot, (n) => n.nodeType === 1 && n.classList?.contains('provider-pill'))[0];
const switchBadge = doc.findAll(hosts[0].shadowRoot, (n) => n.nodeType === 1 && n.classList?.contains('switch-badge'))[0];
assert.strictEqual(providerPill.textContent, 'Groq · llama-model');
assert.strictEqual(switchBadge.hidden, false);
assert.strictEqual(switchBadge.textContent, 'Switched from Gemini');

// 5. Verify Copy and Regenerate buttons
const copyBtn = doc.findAll(hosts[0].shadowRoot, (n) => n.nodeType === 1 && n.getAttribute?.('aria-label') === 'Copy answer')[0];
const regenBtn = doc.findAll(hosts[0].shadowRoot, (n) => n.nodeType === 1 && n.getAttribute?.('aria-label') === 'Regenerate answer')[0];
copyBtn.dispatchClick();
regenBtn.dispatchClick();
await new Promise((r) => setTimeout(r, 15));
assert.strictEqual(copiedText, xssAnswer, 'Copy button should copy raw answer text');
assert.strictEqual(regenCount, 1);

// 6. Verify unconfigured notice shows Open Settings button
popup.showError({
  message: 'No AI provider configured yet.',
  providerLabel: 'Setup required',
  neutral: true,
  showSettingsButton: true,
});
const ctaBtn = doc.findAll(hosts[0].shadowRoot, (n) => n.nodeType === 1 && n.classList?.contains('empty-cta'))[0];
assert.strictEqual(ctaBtn.hidden, false);
ctaBtn.dispatchClick();
assert.strictEqual(settingsCount, 1);

// 7. Verify positioning & viewport clamping
const clamped = popup.clampPosition(-500, 9999, 410, 220, 1280, 720);
assert.strictEqual(clamped.left, 12);
assert.strictEqual(clamped.top, 720 - 220 - 12);

const flipped = popup.computeInitialPosition({ left: 100, top: 650, bottom: 680, width: 80, height: 30 }, 410, 220, 1280, 720);
assert.ok(flipped.top < 650, 'Popup near bottom edge should flip above selection');

// 8. Verify Escape key closes popup and cleans up keydown listener
assert.strictEqual(windowListeners.get('keydown')?.size, 1);
for (const fn of [...windowListeners.get('keydown')]) {
  fn({ key: 'Escape', stopPropagation: () => {} });
}
assert.strictEqual(popup.isOpen(), false);
assert.strictEqual(closeCount, 1);
assert.strictEqual(windowListeners.get('keydown')?.size, 0, 'Escape listener must detach on close');

// Clean up copy timer so Node exits immediately
await new Promise((r) => setTimeout(r, 20));
console.log('ALL STAGE 3 CHECKS PASSED');
process.exit(0);
