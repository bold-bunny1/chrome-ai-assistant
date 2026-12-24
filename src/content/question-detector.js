/**
 * Multi-AI Instant Answer — Question Detection & Text Extraction Utility.
 *
 * Classic script (Manifest V3 content scripts do not load ES modules directly).
 * Exposes globalThis.MultiAIQuestionDetector.
 *
 * Key behaviors:
 * - Uses the browser Selection API (window.getSelection()).
 * - Preserves intentional multi-word selections (e.g., manual highlight + shortcut).
 * - Expands single-word double-clicks to the surrounding complete sentence/question
 *   using exact DOM offset tracking (handles repeated words in the same paragraph).
 * - Skips editable controls, code editors, buttons, links, and our own popup host.
 * - Normalizes whitespace and enforces min/max length bounds.
 * - Deduplicates rapid repeated triggers to prevent duplicate API calls.
 */

(() => {
  if (globalThis.MultiAIQuestionDetector) {
    return;
  }

  const POPUP_HOST_ID = 'multi-ai-instant-answer-root';
  const MAX_QUESTION_LENGTH = 2000;
  const MAX_CONTAINER_TEXT_LENGTH = 6000;
  const DEFAULT_MIN_LENGTH = 8;
  const DOUBLE_CLICK_DEBOUNCE_MS = 1200;
  const SHORTCUT_DEBOUNCE_MS = 300;
  const MIN_OPTIONS = 2;
  const MAX_OPTIONS = 8;
  const MAX_OPTION_LENGTH = 240;
  const OPTION_LINE_RE = /^\s*(?:\(?([A-Ha-h]|[1-8])\)|\b([A-Ha-h]|[1-8])[.):]|\[([A-Ha-h]|[1-8])\])\s+(.+)$/;
  const ALPHA_LABELS = 'ABCDEFGH';

  const IGNORED_TAGS = new Set([
    'SCRIPT',
    'STYLE',
    'NOSCRIPT',
    'TEMPLATE',
    'SVG',
    'MATH',
    'TEXTAREA',
    'INPUT',
    'SELECT',
    'OPTION',
  ]);

  const IGNORED_INTERACTIVE_SELECTOR = [
    'input',
    'textarea',
    'select',
    'option',
    'button',
    'a[href]',
    '[contenteditable=""]',
    '[contenteditable="true"]',
    '[contenteditable="plaintext-only"]',
    '[role="textbox"]',
    '[role="button"]',
    '.monaco-editor',
    '.CodeMirror',
    '.cm-editor',
    '.ace_editor',
    `#${POPUP_HOST_ID}`,
  ].join(',');

  const PREFERRED_BLOCK_TAGS = new Set([
    'P',
    'LI',
    'H1',
    'H2',
    'H3',
    'H4',
    'H5',
    'H6',
    'DT',
    'DD',
    'BLOCKQUOTE',
    'TD',
    'TH',
    'LABEL',
    'LEGEND',
    'SUMMARY',
    'CAPTION',
    'FIGCAPTION',
  ]);

  const STRUCTURAL_BLOCK_TAGS = new Set([
    ...PREFERRED_BLOCK_TAGS,
    'DIV',
    'SECTION',
    'ARTICLE',
    'MAIN',
    'ASIDE',
    'HEADER',
    'FOOTER',
    'PRE',
    'TR',
    'BR',
    'HR',
  ]);

  const ABBREVIATIONS = new Set([
    'mr',
    'mrs',
    'ms',
    'dr',
    'prof',
    'sr',
    'jr',
    'vs',
    'etc',
    'fig',
    'no',
    'inc',
    'ltd',
    'co',
    'st',
    'ave',
    'dept',
    'approx',
    'est',
    'e.g',
    'i.e',
    'u.s',
    'u.k',
    'a.m',
    'p.m',
  ]);

  function normalizeText(raw) {
    if (typeof raw !== 'string') {
      return '';
    }
    return raw
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\u00A0/g, ' ')
      .replace(/[ \t\f\v]+/g, ' ')
      .replace(/ *\r?\n+ */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function hasMeaningfulContent(text) {
    if (!text) return false;
    // Must contain at least 2 Unicode letters (ignores pure numbers/punctuation).
    const letterMatches = text.match(/[\p{L}]/gu);
    return Array.isArray(letterMatches) && letterMatches.length >= 2;
  }

  function isIgnoredElement(node, allowLinks = false) {
    if (!node) return false;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el || typeof el.closest !== 'function') return false;

    const match = el.closest(IGNORED_INTERACTIVE_SELECTOR);
    if (!match) return false;

    if (allowLinks && match.tagName === 'A' && !el.closest('input,textarea,select,button,[contenteditable="true"],[contenteditable=""]')) {
      return false;
    }
    return true;
  }

  function isHiddenElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.id === POPUP_HOST_ID) return true;
    if (IGNORED_TAGS.has(el.tagName)) return true;
    if (el.hidden || el.getAttribute?.('aria-hidden') === 'true') return true;
    return false;
  }

  /**
   * Finds the best enclosing question/sentence container around a DOM node.
   * Avoids climbing all the way to <body> or huge multi-paragraph wrappers.
   */
  function findQuestionContainer(node) {
    const startEl = node?.nodeType === 1 ? node : node?.parentElement;
    if (!startEl) return null;

    let current = startEl;
    let fallbackBlock = null;

    while (current && current.nodeType === 1) {
      const tag = current.tagName;
      if (tag === 'BODY' || tag === 'HTML') {
        break;
      }

      if (PREFERRED_BLOCK_TAGS.has(tag)) {
        const len = (current.textContent || '').trim().length;
        if (len > 0 && len <= MAX_CONTAINER_TEXT_LENGTH) {
          return current;
        }
        return fallbackBlock || current;
      }

      if (!fallbackBlock && STRUCTURAL_BLOCK_TAGS.has(tag)) {
        const len = (current.textContent || '').trim().length;
        if (len > 0 && len <= MAX_CONTAINER_TEXT_LENGTH) {
          fallbackBlock = current;
        }
      }

      current = current.parentElement;
    }

    return fallbackBlock || startEl;
  }

  /**
   * Serializes a container's visible text while tracking the exact character offset
   * of (targetNode, targetOffset) inside the returned string.
   */
  function extractContainerTextWithOffset(container, targetNode, targetOffset) {
    let text = '';
    let caretOffset = -1;
    let stopped = false;

    function appendBreak() {
      if (text.length > 0 && !text.endsWith('\n')) {
        text += '\n';
      }
    }

    function walk(node) {
      if (stopped || !node) return;

      if (node.nodeType === 3) {
        // Text node
        const value = node.nodeValue || '';
        if (node === targetNode && caretOffset === -1) {
          const safeOffset = Math.max(0, Math.min(targetOffset, value.length));
          caretOffset = text.length + safeOffset;
        }
        text += value;
        if (text.length > MAX_CONTAINER_TEXT_LENGTH) {
          stopped = true;
        }
        return;
      }

      if (node.nodeType !== 1) return;
      if (isHiddenElement(node)) return;

      const isBlock = STRUCTURAL_BLOCK_TAGS.has(node.tagName);
      if (node.tagName === 'BR' || node.tagName === 'HR') {
        appendBreak();
        return;
      }

      if (isBlock && node !== container) {
        appendBreak();
      }

      const children = node.childNodes;
      for (let i = 0; i < children.length; i += 1) {
        if (node === targetNode && i === targetOffset && caretOffset === -1) {
          caretOffset = text.length;
        }
        walk(children[i]);
        if (stopped) return;
      }

      if (node === targetNode && targetOffset >= children.length && caretOffset === -1) {
        caretOffset = text.length;
      }

      if (isBlock && node !== container) {
        appendBreak();
      }
    }

    walk(container);
    return { text, caretOffset };
  }

  function isAbbreviationDot(text, dotIndex) {
    // Check decimal number like 3.14
    const prevChar = dotIndex > 0 ? text[dotIndex - 1] : '';
    const nextChar = dotIndex + 1 < text.length ? text[dotIndex + 1] : '';
    if (/\d/.test(prevChar) && /\d/.test(nextChar)) {
      return true;
    }

    // Ellipsis (...)
    if (prevChar === '.' || nextChar === '.') {
      return true;
    }

    // Extract preceding token (letters and internal dots, e.g., "e.g", "Dr")
    let start = dotIndex - 1;
    while (start >= 0 && /[A-Za-z.]/.test(text[start])) {
      start -= 1;
    }
    const token = text.slice(start + 1, dotIndex).toLowerCase();
    if (!token) return false;
    if (ABBREVIATIONS.has(token)) return true;
    // Single uppercase initial like "J. K. Rowling"
    if (token.length === 1 && /[A-Z]/.test(prevChar)) return true;
    return false;
  }

  /**
   * Splits block text into sentence segments with start/end character offsets.
   */
  function splitIntoSentences(text) {
    const segments = [];
    let segStart = 0;

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];

      if (ch === '\n') {
        if (i > segStart) {
          segments.push({ start: segStart, end: i, text: text.slice(segStart, i) });
        }
        segStart = i + 1;
        continue;
      }

      if (ch === '?' || ch === '!' || ch === '.') {
        if (ch === '.' && isAbbreviationDot(text, i)) {
          continue;
        }
        // Include closing quotes/parens immediately after punctuation.
        let end = i + 1;
        while (end < text.length && /["'”’)\]]/.test(text[end])) {
          end += 1;
        }
        const nextChar = end < text.length ? text[end] : '';
        if (end === text.length || /\s/.test(nextChar)) {
          segments.push({ start: segStart, end, text: text.slice(segStart, end) });
          segStart = end;
          i = end - 1;
        }
      }
    }

    if (segStart < text.length) {
      segments.push({ start: segStart, end: text.length, text: text.slice(segStart) });
    }

    return segments
      .map((s) => ({
        start: s.start,
        end: s.end,
        text: normalizeText(s.text),
      }))
      .filter((s) => s.text.length > 0);
  }

  /**
   * Detects short question labels like "Q1.", "Question 2:", "3)" so they stay
   * attached to the actual question sentence right after them.
   */
  function isQuestionLabelPrefix(sentence) {
    return /^(?:q(?:uestion)?\.?\s*\d+|\d+)[.):-]?$/i.test(sentence.trim());
  }

  /**
   * Given raw block text and a caret offset, returns the complete sentence
   * containing that offset.
   */
  function extractSentenceAtOffset(blockText, caretOffset) {
    if (!blockText) return '';
    const segments = splitIntoSentences(blockText);
    if (segments.length === 0) return normalizeText(blockText);

    const safeOffset = caretOffset >= 0 ? caretOffset : 0;
    let idx = segments.findIndex((s) => safeOffset >= s.start && safeOffset <= s.end);

    if (idx === -1) {
      // Pick closest segment by distance
      let bestDist = Infinity;
      for (let i = 0; i < segments.length; i += 1) {
        const s = segments[i];
        const dist = safeOffset < s.start ? s.start - safeOffset : safeOffset - s.end;
        if (dist < bestDist) {
          bestDist = dist;
          idx = i;
        }
      }
    }

    let result = segments[idx].text;

    // Attach trailing question if user double-clicked a prefix like "Q1."
    if (isQuestionLabelPrefix(result) && idx + 1 < segments.length) {
      result = `${result} ${segments[idx + 1].text}`;
    } else if (idx > 0 && isQuestionLabelPrefix(segments[idx - 1].text)) {
      result = `${segments[idx - 1].text} ${result}`;
    }

    return normalizeText(result);
  }

  function isSingleWordOrShortPhrase(text) {
    const words = text.split(/\s+/).filter(Boolean);
    return words.length <= 2;
  }

  function clampLength(text) {
    if (text.length <= MAX_QUESTION_LENGTH) {
      return { text, truncated: false };
    }
    const slice = text.slice(0, MAX_QUESTION_LENGTH);
    const lastSpace = slice.lastIndexOf(' ');
    const clean = (lastSpace > MAX_QUESTION_LENGTH * 0.75 ? slice.slice(0, lastSpace) : slice).trim();
    return { text: clean, truncated: true };
  }

  function sanitizeOptionList(rawOptions) {
    if (!Array.isArray(rawOptions)) return [];
    const seen = new Set();
    const cleaned = [];

    for (let i = 0; i < rawOptions.length && cleaned.length < MAX_OPTIONS; i += 1) {
      const item = rawOptions[i];
      const text = normalizeText(typeof item === 'string' ? item : item?.text || '');
      if (!text || text.length > MAX_OPTION_LENGTH) continue;

      const rawLabel = typeof item === 'object' && item?.label ? String(item.label).trim().toUpperCase() : '';
      const label = rawLabel || ALPHA_LABELS[cleaned.length] || String(cleaned.length + 1);
      const dedupeKey = `${label}:${text.toLowerCase()}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      cleaned.push({ label, text });
    }

    return cleaned.length >= MIN_OPTIONS ? cleaned : [];
  }

  function parseOptionLine(line) {
    const match = String(line || '').match(OPTION_LINE_RE);
    if (!match) return null;
    const label = (match[1] || match[2] || match[3] || '').toUpperCase();
    const text = normalizeText(match[4] || '');
    if (!label || !text || text.length > MAX_OPTION_LENGTH) return null;
    return { label, text };
  }

  /**
   * Parses MCQ options embedded directly inside a text block (e.g. a pasted or
   * multi-line question with lines starting with A), B), C), D)).
   */
  function parseInlineOptions(rawText) {
    const lines = String(rawText || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const parsedOptions = [];
    const stemLines = [];
    let seenOption = false;

    for (const line of lines) {
      const opt = parseOptionLine(line);
      if (opt) {
        seenOption = true;
        parsedOptions.push(opt);
      } else if (!seenOption) {
        stemLines.push(line);
      } else if (parsedOptions.length > 0 && parsedOptions.length <= MAX_OPTIONS) {
        // Ignore trailing metadata lines like "Select one:" / "Submit"
        break;
      }
    }

    const options = sanitizeOptionList(parsedOptions);
    if (options.length < MIN_OPTIONS) {
      return { stem: normalizeText(rawText), options: [] };
    }

    return {
      stem: normalizeText(stemLines.join(' ')) || normalizeText(rawText),
      options,
    };
  }

  function getDirectChildrenByTag(el, tagNames) {
    const result = [];
    const children = el?.childNodes || [];
    for (let i = 0; i < children.length; i += 1) {
      const c = children[i];
      if (c && c.nodeType === 1 && tagNames.has(c.tagName)) {
        result.push(c);
      }
    }
    return result;
  }

  function isNavLikeList(listEl) {
    if (!listEl || typeof listEl.closest !== 'function') return false;
    if (listEl.closest('nav, header, footer, aside')) return true;
    const items = getDirectChildrenByTag(listEl, new Set(['LI']));
    if (items.length < MIN_OPTIONS) return true;
    // Skip link-only navigation lists
    let linkOnlyCount = 0;
    for (const li of items) {
      const childEls = (li.childNodes || []).filter((n) => n.nodeType === 1);
      if (childEls.length === 1 && childEls[0].tagName === 'A' && childEls[0].getAttribute?.('href')) {
        linkOnlyCount += 1;
      }
    }
    return linkOnlyCount === items.length;
  }

  function getOptionTextFromElement(el) {
    if (!el || isHiddenElement(el)) return '';
    // Handle radio/checkbox label text cleanly
    const raw = (el.textContent || '').trim();
    const parsed = parseOptionLine(raw);
    if (parsed) return parsed;
    const normalized = normalizeText(raw);
    if (!normalized || normalized.length > MAX_OPTION_LENGTH) return null;
    return { label: '', text: normalized };
  }

  function extractOptionsFromRadioGroup(scopeEl) {
    if (!scopeEl || typeof scopeEl.querySelectorAll !== 'function') return [];
    const controls = scopeEl.querySelectorAll(
      'input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"]'
    );
    if (!controls || controls.length < MIN_OPTIONS || controls.length > MAX_OPTIONS) {
      return [];
    }

    const found = [];
    const doc = globalThis.document;
    for (let i = 0; i < controls.length; i += 1) {
      const ctrl = controls[i];
      if (!ctrl || ctrl.hidden || ctrl.getAttribute?.('aria-hidden') === 'true') continue;

      let text = '';
      if (ctrl.getAttribute?.('role') === 'radio' || ctrl.getAttribute?.('role') === 'checkbox') {
        text = normalizeText(ctrl.textContent || ctrl.getAttribute?.('aria-label') || '');
      } else {
        // Native input: check wrapping <label>, label[for="id"], or parent element text
        const wrappingLabel = ctrl.closest?.('label');
        if (wrappingLabel) {
          text = normalizeText(wrappingLabel.textContent || '');
        } else if (ctrl.id && typeof doc?.querySelector === 'function') {
          const safeId = ctrl.id.replace(/["\\]/g, '\\$&');
          const linkedLabel = doc.querySelector(`label[for="${safeId}"]`);
          if (linkedLabel) text = normalizeText(linkedLabel.textContent || '');
        }
        if (!text && ctrl.parentElement) {
          text = normalizeText(ctrl.parentElement.textContent || '');
        }
      }

      if (!text) continue;
      const parsed = parseOptionLine(text);
      found.push(parsed || { label: ALPHA_LABELS[found.length] || String(found.length + 1), text });
    }

    return sanitizeOptionList(found);
  }

  function extractOptionsFromList(listEl) {
    if (!listEl || isNavLikeList(listEl)) return [];
    const items = getDirectChildrenByTag(listEl, new Set(['LI']));
    if (items.length < MIN_OPTIONS || items.length > MAX_OPTIONS) return [];

    const found = [];
    for (const li of items) {
      const item = getOptionTextFromElement(li);
      if (item && item.text) {
        found.push(item);
      }
    }
    return sanitizeOptionList(found);
  }

  function extractOptionsFromSiblings(startEl) {
    const found = [];
    let sibling = startEl?.nextElementSibling || null;
    let steps = 0;

    while (sibling && steps < 10) {
      steps += 1;
      if (isHiddenElement(sibling)) {
        sibling = sibling.nextElementSibling;
        continue;
      }

      const tag = sibling.tagName;
      if (tag === 'UL' || tag === 'OL') {
        const listOpts = extractOptionsFromList(sibling);
        if (listOpts.length >= MIN_OPTIONS) return listOpts;
      }

      if (tag === 'FIELDSET' || sibling.getAttribute?.('role') === 'radiogroup') {
        const radioOpts = extractOptionsFromRadioGroup(sibling);
        if (radioOpts.length >= MIN_OPTIONS) return radioOpts;
      }

      // Check consecutive labeled option elements (<p>A) ...</p><p>B) ...</p>)
      if (tag === 'P' || tag === 'DIV' || tag === 'LABEL' || tag === 'LI') {
        const radioInside = extractOptionsFromRadioGroup(sibling);
        if (radioInside.length >= MIN_OPTIONS) return radioInside;

        const parsed = parseOptionLine(normalizeText(sibling.textContent || ''));
        if (parsed) {
          found.push(parsed);
          if (found.length >= MAX_OPTIONS) break;
          sibling = sibling.nextElementSibling;
          continue;
        }
        // Stop once we hit non-option content after collecting options
        if (found.length > 0) break;
      }

      // Also check a compact wrapper container whose direct children are option items
      if (found.length === 0 && (tag === 'DIV' || tag === 'FORM' || tag === 'SECTION')) {
        const childRadio = extractOptionsFromRadioGroup(sibling);
        if (childRadio.length >= MIN_OPTIONS) return childRadio;

        const childEls = (sibling.childNodes || []).filter((n) => n.nodeType === 1 && !isHiddenElement(n));
        if (childEls.length >= MIN_OPTIONS && childEls.length <= MAX_OPTIONS) {
          const labeled = childEls.map((c) => parseOptionLine(normalizeText(c.textContent || ''))).filter(Boolean);
          if (labeled.length >= MIN_OPTIONS && labeled.length === childEls.length) {
            return sanitizeOptionList(labeled);
          }
        }
      }

      sibling = sibling.nextElementSibling;
    }

    return sanitizeOptionList(found);
  }

  /**
   * Detects multiple-choice options associated with a question container.
   */
  function detectOptionsNearContainer(container, rawBlockText) {
    // 1. Check inline labeled options inside the same text block
    const inline = parseInlineOptions(rawBlockText);
    if (inline.options.length >= MIN_OPTIONS) {
      return inline.options;
    }

    if (!container) return [];

    // 2. Check enclosing fieldset / radiogroup / compact question card
    const groupScope =
      container.closest?.('fieldset, [role="radiogroup"], .question, .quiz-question, .mcq') ||
      null;
    if (groupScope) {
      const radioOpts = extractOptionsFromRadioGroup(groupScope);
      if (radioOpts.length >= MIN_OPTIONS) return radioOpts;
    }

    // 3. Check sibling elements immediately following the question stem
    const siblingOpts = extractOptionsFromSiblings(container);
    if (siblingOpts.length >= MIN_OPTIONS) return siblingOpts;

    // 4. If container is a <legend> or heading inside a wrapper, check parent's radio/list children
    const parent = container.parentElement;
    if (parent && parent.tagName !== 'BODY' && parent.tagName !== 'HTML') {
      const parentTextLen = (parent.textContent || '').trim().length;
      if (parentTextLen <= MAX_CONTAINER_TEXT_LENGTH) {
        const parentRadios = extractOptionsFromRadioGroup(parent);
        if (parentRadios.length >= MIN_OPTIONS) return parentRadios;
      }
      const parentSiblingOpts = extractOptionsFromSiblings(parent);
      if (parentSiblingOpts.length >= MIN_OPTIONS) return parentSiblingOpts;
    }

    return [];
  }

  /**
   * Extracts a question from the current browser Selection API state.
   *
   * @param {object} options
   * @param {'double-click'|'keyboard-shortcut'} options.source
   * @param {Selection|null} options.selection
   * @param {EventTarget|null} options.eventTarget
   * @param {number} [options.minLength=8]
   * @returns {{ valid: boolean, reason?: string, text?: string, selectedText?: string, truncated?: boolean, expanded?: boolean, isQuestionMark?: boolean }}
   */
  function extractQuestion({
    source = 'double-click',
    selection = globalThis.getSelection?.() ?? null,
    eventTarget = null,
    minLength = DEFAULT_MIN_LENGTH,
  } = {}) {
    const effectiveMinLength = Math.max(3, Number(minLength) || DEFAULT_MIN_LENGTH);
    const isShortcut = source === 'keyboard-shortcut';

    if (eventTarget && isIgnoredElement(eventTarget, isShortcut)) {
      return { valid: false, reason: 'IGNORED_ELEMENT' };
    }

    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      return { valid: false, reason: 'EMPTY_SELECTION' };
    }

    const range = selection.getRangeAt(0);
    const anchorNode = selection.anchorNode || range.startContainer;
    if (!isShortcut && isIgnoredElement(anchorNode, false)) {
      return { valid: false, reason: 'IGNORED_ELEMENT' };
    }

    const rawSelected = normalizeText(selection.toString());
    if (!rawSelected) {
      return { valid: false, reason: 'EMPTY_SELECTION' };
    }

    let candidate = rawSelected;
    let expanded = false;
    let options = [];

    const container = findQuestionContainer(range.startContainer);

    // Check if the selection itself already includes inline MCQ options (e.g. highlighted block)
    const selectedInline = parseInlineOptions(selection.toString());
    if (selectedInline.options.length >= MIN_OPTIONS) {
      candidate = selectedInline.stem;
      options = selectedInline.options;
    } else {
      // On double-click (usually 1 word) or tiny shortcut selection, expand to the
      // surrounding complete sentence/question in the enclosing DOM block.
      const shouldExpand =
        (source === 'double-click' && isSingleWordOrShortPhrase(rawSelected)) ||
        (isShortcut && rawSelected.length < effectiveMinLength && isSingleWordOrShortPhrase(rawSelected));

      let blockText = '';
      if (shouldExpand && container) {
        const extractedBlock = extractContainerTextWithOffset(
          container,
          range.startContainer,
          range.startOffset
        );
        blockText = extractedBlock.text;
        const inlineBlock = parseInlineOptions(blockText);
        if (inlineBlock.options.length >= MIN_OPTIONS) {
          candidate = inlineBlock.stem;
          options = inlineBlock.options;
          expanded = true;
        } else {
          const sentence = extractSentenceAtOffset(blockText, extractedBlock.caretOffset);
          if (sentence.length > rawSelected.length) {
            candidate = sentence;
            expanded = true;
          }
        }
      }

      if (options.length < MIN_OPTIONS && container) {
        if (!blockText) {
          blockText = extractContainerTextWithOffset(container, range.startContainer, range.startOffset).text;
        }
        options = detectOptionsNearContainer(container, blockText);
      }
    }

    candidate = normalizeText(candidate);

    if (!hasMeaningfulContent(candidate)) {
      return { valid: false, reason: 'NOT_MEANINGFUL' };
    }

    if (candidate.length < effectiveMinLength) {
      return { valid: false, reason: 'TOO_SHORT' };
    }

    const { text, truncated } = clampLength(candidate);

    return {
      valid: true,
      text,
      selectedText: rawSelected,
      expanded,
      truncated,
      isQuestionMark: text.includes('?'),
      options,
      isMultipleChoice: options.length >= MIN_OPTIONS,
      source,
    };
  }

  /**
   * Prevents duplicate API triggers from rapid double-clicks or key repeats.
   */
  function createTriggerGuard() {
    let lastTextKey = '';
    let lastTime = 0;

    return {
      shouldAllow(text, source) {
        const now = Date.now();
        const key = normalizeText(text).toLowerCase();
        const windowMs =
          source === 'keyboard-shortcut' ? SHORTCUT_DEBOUNCE_MS : DOUBLE_CLICK_DEBOUNCE_MS;

        if (key && key === lastTextKey && now - lastTime < windowMs) {
          return false;
        }

        lastTextKey = key;
        lastTime = now;
        return true;
      },
      reset() {
        lastTextKey = '';
        lastTime = 0;
      },
    };
  }

  globalThis.MultiAIQuestionDetector = Object.freeze({
    POPUP_HOST_ID,
    MAX_QUESTION_LENGTH,
    DEFAULT_MIN_LENGTH,
    normalizeText,
    hasMeaningfulContent,
    isIgnoredElement,
    splitIntoSentences,
    extractSentenceAtOffset,
    parseInlineOptions,
    detectOptionsNearContainer,
    extractQuestion,
    createTriggerGuard,
  });
})();
