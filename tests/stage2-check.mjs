import assert from 'assert';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function loadDetectorInContext(extraGlobals = {}) {
  const code = fs.readFileSync(path.join(root, 'src/content/question-detector.js'), 'utf8');
  const sandbox = {
    Date,
    Math,
    Number,
    Array,
    Set,
    Object,
    RegExp,
    console,
    ...extraGlobals,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return { sandbox, detector: sandbox.MultiAIQuestionDetector };
}

// Helper to build a lightweight mock DOM node tree for extraction tests.
function makeText(text, parent = null) {
  const node = {
    nodeType: 3,
    nodeValue: text,
    parentElement: parent,
    childNodes: [],
    get textContent() {
      return this.nodeValue;
    },
  };
  return node;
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
    getAttribute(name) {
      return this.attrs[name] ?? null;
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
      const tagAttr = s.match(/^([a-z0-9]+)\[([a-z-]+)\]$/i);
      if (tagAttr) {
        return this.tagName === tagAttr[1].toUpperCase() && this.getAttribute(tagAttr[2]) !== null;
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

function makeSelection({ text, container, offset = 0, collapsed = false }) {
  return {
    rangeCount: collapsed ? 0 : 1,
    isCollapsed: collapsed,
    anchorNode: container,
    getRangeAt: () => ({
      startContainer: container,
      startOffset: offset,
    }),
    toString: () => text,
  };
}

// 1. Verify syntax & manifest wiring
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
assert.deepStrictEqual(manifest.content_scripts[0].js, [
  'src/content/question-detector.js',
  'src/content/popup.js',
  'src/content/content.js',
]);
new vm.Script(fs.readFileSync(path.join(root, 'src/content/question-detector.js'), 'utf8'));
new vm.Script(fs.readFileSync(path.join(root, 'src/content/content.js'), 'utf8'));
execFileSync(process.execPath, ['--check', path.join(root, 'src/background/service-worker.js')], {
  stdio: 'inherit',
});

// 2. Test QuestionDetector extraction logic
const { detector } = loadDetectorInContext();
assert.ok(detector, 'MultiAIQuestionDetector should be defined');

// 2a. Normalization & meaningfulness
assert.strictEqual(detector.normalizeText('  What\u00A0\u200Bis   AI? \n\n\n '), 'What is AI?');
assert.strictEqual(detector.hasMeaningfulContent('??? 12345'), false);
assert.strictEqual(detector.hasMeaningfulContent('   '), false);
assert.strictEqual(detector.hasMeaningfulContent('Hi?'), true);

// 2b. Abbreviations and decimals should not split sentence prematurely
const abbrevSentence = 'What did Dr. Smith mean by e.g. recursion vs. iteration at 3.14 seconds? Next sentence.';
const segments = detector.splitIntoSentences(abbrevSentence);
assert.strictEqual(segments.length, 2);
assert.strictEqual(segments[0].text, 'What did Dr. Smith mean by e.g. recursion vs. iteration at 3.14 seconds?');
assert.strictEqual(segments[1].text, 'Next sentence.');

// 2c. Double-clicking repeated word in the SECOND sentence picks the SECOND sentence
const paraText = makeText('What is the capital of France? What is the capital of Germany?');
const body = makeEl('body', [makeEl('p', [paraText])]);
const secondCapitalOffset = paraText.nodeValue.lastIndexOf('capital');
const resSecond = detector.extractQuestion({
  source: 'double-click',
  selection: makeSelection({
    text: 'capital',
    container: paraText,
    offset: secondCapitalOffset,
  }),
  eventTarget: paraText.parentElement,
});
assert.strictEqual(resSecond.valid, true);
assert.strictEqual(resSecond.expanded, true);
assert.strictEqual(resSecond.isQuestionMark, true);
assert.strictEqual(resSecond.text, 'What is the capital of Germany?');

// 2d. Question prefix like "Q1." stays attached to following question
const quizPara = makeEl('p', [
  makeEl('span', ['Q1.']),
  ' ',
  makeEl('span', ['Which protocol is stateless?']),
]);
const qTextNode = quizPara.childNodes[2].childNodes[0];
const resQuiz = detector.extractQuestion({
  source: 'double-click',
  selection: makeSelection({ text: 'stateless', container: qTextNode, offset: 18 }),
  eventTarget: quizPara.childNodes[2],
});
assert.strictEqual(resQuiz.valid, true);
assert.strictEqual(resQuiz.text, 'Q1. Which protocol is stateless?');

// 2e. Hidden elements inside a container are excluded
const hiddenPara = makeEl('p', [
  'Explain HTTP status 429',
  makeEl('span', ['HIDDEN SECRET'], { attrs: { 'aria-hidden': 'true' } }),
  ' in REST APIs?',
]);
const resHidden = detector.extractQuestion({
  source: 'double-click',
  selection: makeSelection({
    text: 'HTTP',
    container: hiddenPara.childNodes[0],
    offset: 8,
  }),
  eventTarget: hiddenPara,
});
assert.strictEqual(resHidden.valid, true);
assert.ok(!resHidden.text.includes('HIDDEN SECRET'));
assert.strictEqual(resHidden.text, 'Explain HTTP status 429 in REST APIs?');

// 2f. Manual multi-word selection via shortcut is preserved verbatim (not expanded)
const fullSelText = 'difference between TCP and UDP';
const resShortcut = detector.extractQuestion({
  source: 'keyboard-shortcut',
  selection: makeSelection({ text: fullSelText, container: paraText, offset: 0 }),
  eventTarget: paraText.parentElement,
});
assert.strictEqual(resShortcut.valid, true);
assert.strictEqual(resShortcut.expanded, false);
assert.strictEqual(resShortcut.text, fullSelText);

// 2g. Empty, too-short, and non-meaningful selections ignored
assert.strictEqual(
  detector.extractQuestion({
    source: 'double-click',
    selection: makeSelection({ text: '', container: paraText, collapsed: true }),
  }).reason,
  'EMPTY_SELECTION'
);
assert.strictEqual(
  detector.extractQuestion({
    source: 'double-click',
    selection: makeSelection({ text: '1234567890', container: makeEl('p', ['1234567890']).childNodes[0] }),
  }).reason,
  'NOT_MEANINGFUL'
);
assert.strictEqual(
  detector.extractQuestion({
    source: 'double-click',
    selection: makeSelection({ text: 'Why?', container: makeEl('p', ['Why?']).childNodes[0] }),
    minLength: 8,
  }).reason,
  'TOO_SHORT'
);

// 2h. Ignored elements: input, textarea, contenteditable, button, link (dblclick only), popup host, code editor
const ignoredCases = [
  makeEl('input', []),
  makeEl('textarea', ['What is JS?']),
  makeEl('div', [makeEl('span', ['Editable text'])], { attrs: { contenteditable: 'true' } }).childNodes[0],
  makeEl('button', ['Ask question?']),
  makeEl('div', [makeEl('span', ['const x = 1;'])], { classes: ['monaco-editor'] }).childNodes[0],
  makeEl('div', [makeEl('p', ['Popup answer'])], { id: detector.POPUP_HOST_ID }).childNodes[0],
];
for (const target of ignoredCases) {
  const res = detector.extractQuestion({
    source: 'double-click',
    selection: makeSelection({ text: 'question text here', container: target }),
    eventTarget: target,
  });
  assert.strictEqual(res.valid, false, `Should ignore ${target.tagName}`);
  assert.strictEqual(res.reason, 'IGNORED_ELEMENT');
}

const linkEl = makeEl('a', ['What is REST?'], { attrs: { href: 'https://example.com' } });
assert.strictEqual(
  detector.extractQuestion({
    source: 'double-click',
    selection: makeSelection({ text: 'What is REST?', container: linkEl.childNodes[0] }),
    eventTarget: linkEl,
  }).reason,
  'IGNORED_ELEMENT'
);
assert.strictEqual(
  detector.extractQuestion({
    source: 'keyboard-shortcut',
    selection: makeSelection({ text: 'What is REST?', container: linkEl.childNodes[0] }),
    eventTarget: linkEl,
  }).valid,
  true
);

// 2i. Overlong text is safely clamped
const longText = 'Explain '.repeat(400) + 'please?';
const longNode = makeEl('p', [longText]).childNodes[0];
const resLong = detector.extractQuestion({
  source: 'keyboard-shortcut',
  selection: makeSelection({ text: longText, container: longNode }),
  eventTarget: longNode.parentElement,
});
assert.strictEqual(resLong.valid, true);
assert.strictEqual(resLong.truncated, true);
assert.ok(resLong.text.length <= detector.MAX_QUESTION_LENGTH);

// 2j. Trigger guard suppresses rapid duplicates
const guard = detector.createTriggerGuard();
assert.strictEqual(guard.shouldAllow('What is AI?', 'double-click'), true);
assert.strictEqual(guard.shouldAllow('what is ai?', 'double-click'), false);
assert.strictEqual(guard.shouldAllow('What is HTTP?', 'double-click'), true);

// 3. Integration test: question-detector.js + content.js + mocked chrome runtime
const docListeners = {};
const sentMessages = [];
const dispatchedEvents = [];
const storageChanges = [];
const runtimeMsgListeners = [];

const integrationSandbox = {
  Date,
  Math,
  Number,
  Array,
  Set,
  Object,
  RegExp,
  console,
  location: { origin: 'https://docs.example.com', pathname: '/faq' },
  document: {
    title: 'FAQ Page',
    activeElement: null,
    addEventListener: (type, fn) => {
      docListeners[type] = fn;
    },
    dispatchEvent: (evt) => {
      dispatchedEvents.push(evt);
    },
  },
  CustomEvent: class CustomEvent {
    constructor(type, init) {
      this.type = type;
      this.detail = init?.detail;
    }
  },
  getSelection: () =>
    makeSelection({
      text: 'capital',
      container: paraText,
      offset: secondCapitalOffset,
    }),
  chrome: {
    storage: {
      local: {
        get: async () => ({
          settings: { enabled: true, doubleClickEnabled: true, minSelectionLength: 8, debugMode: false },
        }),
      },
      onChanged: {
        addListener: (fn) => storageChanges.push(fn),
      },
    },
    runtime: {
      sendMessage: async (msg) => {
        sentMessages.push(msg);
        return { ok: true, accepted: true, requestId: 'req_test_1' };
      },
      onMessage: {
        addListener: (fn) => runtimeMsgListeners.push(fn),
      },
    },
  },
};
integrationSandbox.globalThis = integrationSandbox;
vm.createContext(integrationSandbox);
vm.runInContext(fs.readFileSync(path.join(root, 'src/content/question-detector.js'), 'utf8'), integrationSandbox);
vm.runInContext(fs.readFileSync(path.join(root, 'src/content/content.js'), 'utf8'), integrationSandbox);

// Simulate plain double-click
docListeners.dblclick({
  button: 0,
  detail: 2,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  target: paraText.parentElement,
});

// Immediately simulate a second duplicate double-click
docListeners.dblclick({
  button: 0,
  detail: 2,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  target: paraText.parentElement,
});

// Wait a microtask for async sendMessage
await new Promise((resolve) => setTimeout(resolve, 20));
assert.strictEqual(sentMessages.length, 1, 'Duplicate rapid double-click should send only once');
assert.strictEqual(sentMessages[0].type, 'QUESTION_DETECTED');
assert.strictEqual(sentMessages[0].question, 'What is the capital of Germany?');
assert.strictEqual(dispatchedEvents.length, 1);

// Disable double-click via live storage change and verify suppression
storageChanges[0]({ settings: { newValue: { enabled: true, doubleClickEnabled: false } } }, 'local');
docListeners.dblclick({
  button: 0,
  detail: 2,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  target: paraText.parentElement,
});
await new Promise((resolve) => setTimeout(resolve, 20));
assert.strictEqual(sentMessages.length, 1, 'Disabled double-click should not trigger');

// 4. Verify service-worker QUESTION_DETECTED handler + deduplication
const store = {};
globalThis.chrome = {
  storage: {
    local: {
      async get(keys) {
        if (!keys) return { ...store };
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

const sw = await import('../src/background/service-worker.js');
const q1 = await sw.handleMessage(
  { type: 'QUESTION_DETECTED', question: 'What is HTTP 429?', source: 'double-click', expanded: true },
  { tab: { id: 12 } }
);
assert.strictEqual(q1.ok, true);
assert.strictEqual(q1.accepted, true);
assert.ok(q1.requestId);

const qDup = await sw.handleMessage(
  { type: 'QUESTION_DETECTED', question: 'what is http 429?', source: 'double-click', expanded: true },
  { tab: { id: 12 } }
);
assert.strictEqual(qDup.ok, true);
assert.strictEqual(qDup.accepted, false);
assert.strictEqual(qDup.duplicate, true);

const qEmpty = await sw.handleMessage({ type: 'QUESTION_DETECTED', question: '   ' }, { tab: { id: 12 } });
assert.strictEqual(qEmpty.ok, false);

// Ensure body helper used cleanly
assert.ok(body.childNodes.length === 1);

console.log('ALL STAGE 2 CHECKS PASSED');
