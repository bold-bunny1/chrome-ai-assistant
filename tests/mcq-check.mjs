import assert from 'assert';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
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

// Helper DOM node builder with sibling & querySelectorAll support
function makeText(text, parent = null) {
  return {
    nodeType: 3,
    nodeValue: text,
    parentElement: parent,
    childNodes: [],
    get textContent() { return this.nodeValue; },
  };
}

function makeEl(tagName, children = [], opts = {}) {
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    id: opts.id || '',
    hidden: Boolean(opts.hidden),
    attrs: opts.attrs || {},
    classes: new Set(opts.classes || []),
    parentElement: null,
    childNodes: [],
    getAttribute(name) { return this.attrs[name] ?? null; },
    get nextElementSibling() {
      if (!this.parentElement) return null;
      const siblings = this.parentElement.childNodes;
      const idx = siblings.indexOf(this);
      for (let i = idx + 1; i < siblings.length; i += 1) {
        if (siblings[i].nodeType === 1) return siblings[i];
      }
      return null;
    },
    matchesSimple(sel) {
      const s = sel.trim();
      if (s.startsWith('#')) return this.id === s.slice(1);
      if (s.startsWith('.')) return this.classes.has(s.slice(1));
      if (s.startsWith('[')) {
        const m = s.match(/^\[([a-z-]+)(?:="([^"]*)")?\]$/i);
        if (!m) return false;
        const val = this.getAttribute(m[1]);
        return m[2] === undefined ? val !== null : val === m[2];
      }
      const tagAttr = s.match(/^([a-z0-9]+)\[([a-z-]+)(?:="([^"]*)")?\]$/i);
      if (tagAttr) {
        if (this.tagName !== tagAttr[1].toUpperCase()) return false;
        const val = this.getAttribute(tagAttr[2]);
        return tagAttr[3] === undefined ? val !== null : val === tagAttr[3];
      }
      return this.tagName === s.toUpperCase();
    },
    closest(selectorList) {
      const parts = selectorList.split(',');
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (parts.some((sel) => cur.matchesSimple(sel))) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll(selectorList) {
      const parts = selectorList.split(',');
      const found = [];
      const walk = (node) => {
        for (const c of node.childNodes || []) {
          if (c.nodeType === 1) {
            if (parts.some((sel) => c.matchesSimple(sel))) found.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return found;
    },
    get textContent() {
      return this.childNodes.map((c) => c.textContent).join('');
    },
  };

  for (const child of children) {
    const node = typeof child === 'string' ? makeText(child, el) : child;
    node.parentElement = el;
    el.childNodes.push(node);
  }
  return el;
}

function makeSelection({ text, container, offset = 0 }) {
  return {
    rangeCount: 1,
    isCollapsed: false,
    anchorNode: container,
    getRangeAt: () => ({ startContainer: container, startOffset: offset }),
    toString: () => text,
  };
}

// 1. Load question-detector.js
const detSandbox = { Date, Math, Number, Array, Set, Object, RegExp, console };
detSandbox.globalThis = detSandbox;
vm.createContext(detSandbox);
vm.runInContext(fs.readFileSync(path.join(root, 'src/content/question-detector.js'), 'utf8'), detSandbox);
const detector = detSandbox.MultiAIQuestionDetector;

// 1a. Inline options inside a single text selection
const inlineText = [
  'Which HTTP status indicates rate limiting?',
  'A) 401 Unauthorized',
  'B) 403 Forbidden',
  'C) 429 Too Many Requests',
  'D) 503 Service Unavailable',
].join('\n');
const inlinePara = makeEl('p', [inlineText]);
const inlineRes = detector.extractQuestion({
  source: 'keyboard-shortcut',
  selection: makeSelection({ text: inlineText, container: inlinePara.childNodes[0], offset: 0 }),
  eventTarget: inlinePara,
});
assert.strictEqual(inlineRes.valid, true);
assert.strictEqual(inlineRes.isMultipleChoice, true);
assert.strictEqual(inlineRes.text, 'Which HTTP status indicates rate limiting?');
const plain = (v) => JSON.parse(JSON.stringify(v));
assert.deepStrictEqual(plain(inlineRes.options), [
  { label: 'A', text: '401 Unauthorized' },
  { label: 'B', text: '403 Forbidden' },
  { label: 'C', text: '429 Too Many Requests' },
  { label: 'D', text: '503 Service Unavailable' },
]);

// 1b. Sibling labeled paragraphs (<p>Question</p><p>A) ...</p>...)
const sibQuestion = makeEl('p', ['Which planet is known as the Red Planet?']);
makeEl('div', [
  sibQuestion,
  makeEl('p', ['A) Venus']),
  makeEl('p', ['B) Mars']),
  makeEl('p', ['C) Jupiter']),
  makeEl('p', ['D) Saturn']),
]);
const sibRes = detector.extractQuestion({
  source: 'double-click',
  selection: makeSelection({ text: 'planet', container: sibQuestion.childNodes[0], offset: 6 }),
  eventTarget: sibQuestion,
});
assert.strictEqual(sibRes.valid, true);
assert.strictEqual(sibRes.isMultipleChoice, true);
assert.strictEqual(sibRes.options.length, 4);
assert.deepStrictEqual(plain(sibRes.options[1]), { label: 'B', text: 'Mars' });

// 1c. <ol> list options right after question
const listQuestion = makeEl('p', ['Which data structure uses FIFO?']);
makeEl('div', [
  listQuestion,
  makeEl('ol', [
    makeEl('li', ['Stack']),
    makeEl('li', ['Queue']),
    makeEl('li', ['Tree']),
    makeEl('li', ['Graph']),
  ]),
]);
const listRes = detector.extractQuestion({
  source: 'double-click',
  selection: makeSelection({ text: 'FIFO', container: listQuestion.childNodes[0], offset: 26 }),
  eventTarget: listQuestion,
});
assert.strictEqual(listRes.isMultipleChoice, true);
assert.deepStrictEqual(plain(listRes.options[1]), { label: 'B', text: 'Queue' });

// 1d. Navigation link-only list should NOT be treated as MCQ options
const navQuestion = makeEl('p', ['What is our documentation overview?']);
makeEl('div', [
  navQuestion,
  makeEl('ul', [
    makeEl('li', [makeEl('a', ['Home'], { attrs: { href: '/' } })]),
    makeEl('li', [makeEl('a', ['Docs'], { attrs: { href: '/docs' } })]),
    makeEl('li', [makeEl('a', ['Pricing'], { attrs: { href: '/pricing' } })]),
  ]),
]);
const navRes = detector.extractQuestion({
  source: 'double-click',
  selection: makeSelection({ text: 'overview', container: navQuestion.childNodes[0], offset: 26 }),
  eventTarget: navQuestion,
});
assert.strictEqual(navRes.isMultipleChoice, false);
assert.deepStrictEqual(plain(navRes.options), []);

// 1e. <fieldset> radio-button options
const legend = makeEl('legend', ['Which protocol is stateless?']);
makeEl('fieldset', [
  legend,
  makeEl('label', [makeEl('input', [], { attrs: { type: 'radio' } }), ' TCP']),
  makeEl('label', [makeEl('input', [], { attrs: { type: 'radio' } }), ' HTTP']),
  makeEl('label', [makeEl('input', [], { attrs: { type: 'radio' } }), ' SSH']),
]);
const radioRes = detector.extractQuestion({
  source: 'double-click',
  selection: makeSelection({ text: 'stateless', container: legend.childNodes[0], offset: 18 }),
  eventTarget: legend,
});
assert.strictEqual(radioRes.isMultipleChoice, true);
assert.strictEqual(radioRes.options.length, 3);
assert.deepStrictEqual(plain(radioRes.options[1]), { label: 'B', text: 'HTTP' });

// 2. Test prompt builders
const errMod = await import('../src/utils/error-handler.js');
const mcqSys = errMod.buildSystemPrompt('short', true);
assert.ok(mcqSys.includes('Correct Option:'), 'MCQ system prompt must require Correct Option line');
const plainSys = errMod.buildSystemPrompt('short', false);
assert.ok(!plainSys.includes('Correct Option:'), 'Non-MCQ system prompt must stay clean');
const mcqUser = errMod.buildUserPrompt(inlineRes.text, inlineRes.options);
assert.ok(mcqUser.includes('C) 429 Too Many Requests'));

// 3. Test provider adapters & service worker pass options and return correct option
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

const capturedBodies = [];
globalThis.fetch = async (url, options) => {
  const body = JSON.parse(options.body);
  capturedBodies.push({ url, body });
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    async json() {
      return {
        model: body.model,
        choices: [
          {
            message: {
              content: '**Correct Option: C) 429 Too Many Requests**\nHTTP 429 indicates the client has exceeded the allowed request rate.',
            },
          },
        ],
      };
    },
  };
};

const sw = await import('../src/background/service-worker.js');
await sw.handleMessage(
  { type: 'SAVE_PROVIDER_CONFIG', providerId: 'groq', enabled: true, apiKey: 'gsk_testmcqkey12345' },
  {}
);
const swRes = await sw.handleMessage(
  {
    type: 'QUESTION_DETECTED',
    question: inlineRes.text,
    options: inlineRes.options,
    source: 'double-click',
    forceRegenerate: true,
  },
  { tab: { id: 9 } }
);
assert.strictEqual(swRes.ok, true);
assert.ok(swRes.answer.includes('Correct Option: C) 429 Too Many Requests'));
assert.strictEqual(capturedBodies[0].body.temperature, 0.1, 'MCQ requests should use lower temperature (0.1)');
assert.ok(capturedBodies[0].body.messages[1].content.includes('D) 503 Service Unavailable'));

// 4. Test popup renders MCQ options cleanly and safely (no XSS)
function createMockDoc() {
  class CL {
    constructor() { this.s = new Set(); }
    add(...c) { c.forEach((x) => this.s.add(x)); }
    remove(...c) { c.forEach((x) => this.s.delete(x)); }
    contains(c) { return this.s.has(c); }
  }
  class Node {
    constructor(t) { this.nodeType = t; this.childNodes = []; this.parentNode = null; }
    appendChild(c) { c.parentNode = this; this.childNodes.push(c); return c; }
    append(...cs) { cs.forEach((c) => this.appendChild(c)); }
    remove() {}
    get isConnected() { return true; }
    get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
    set textContent(v) { this.childNodes = v ? [{ nodeType: 3, textContent: String(v) }] : []; }
  }
  class El extends Node {
    constructor(tag) {
      super(1);
      this.tagName = tag.toUpperCase();
      this.attrs = {};
      this.style = {};
      this.classList = new CL();
      this.hidden = false;
    }
    set className(v) { this.classList = new CL(); String(v).split(/\s+/).filter(Boolean).forEach((c) => this.classList.add(c)); }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    addEventListener() {}
    attachShadow() { this.shadowRoot = new Node(11); return this.shadowRoot; }
    getBoundingClientRect() { return { left: 20, top: 20, width: 410, height: 220 }; }
  }
  const findAll = (n, fn, out = []) => {
    if (!n) return out;
    if (fn(n)) out.push(n);
    (n.childNodes || []).forEach((c) => findAll(c, fn, out));
    if (n.shadowRoot) findAll(n.shadowRoot, fn, out);
    return out;
  };
  const doc = {
    documentElement: new El('html'),
    body: new El('body'),
    createElement: (t) => new El(t),
    createElementNS: (_ns, t) => new El(t),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
    getElementById: () => null,
    findAll,
  };
  doc.documentElement.appendChild(doc.body);
  return doc;
}

const doc = createMockDoc();
const pSandbox = {
  Date, Math, Number, String, Array, Set, Map, Object, RegExp, console,
  setTimeout, clearTimeout, innerWidth: 1280, innerHeight: 720,
  document: doc,
  chrome: { runtime: { getURL: (p) => `chrome-extension://id/${p}` } },
  addEventListener: () => {},
  removeEventListener: () => {},
};
pSandbox.globalThis = pSandbox;
vm.createContext(pSandbox);
vm.runInContext(fs.readFileSync(path.join(root, 'src/content/popup.js'), 'utf8'), pSandbox);

pSandbox.MultiAIAnswerPopup.showLoading({
  question: inlineRes.text,
  options: [
    { label: 'A', text: '<script>evil()</script>' },
    { label: 'B', text: '429 Too Many Requests' },
  ],
});

const optItems = doc.findAll(doc.documentElement, (n) => n.nodeType === 1 && n.classList?.contains('option-item'));
assert.strictEqual(optItems.length, 2);
const badScripts = doc.findAll(doc.documentElement, (n) => n.nodeType === 1 && n.tagName === 'SCRIPT');
assert.strictEqual(badScripts.length, 0, 'Options must render safely as text nodes');

// Hides options list for non-MCQ questions
pSandbox.MultiAIAnswerPopup.showLoading({ question: 'Explain DNS?', options: [] });
const optList = doc.findAll(doc.documentElement, (n) => n.nodeType === 1 && n.classList?.contains('options-list'))[0];
assert.strictEqual(optList.hidden, true);

console.log('ALL MCQ OPTION CHECKS PASSED');
process.exit(0);
