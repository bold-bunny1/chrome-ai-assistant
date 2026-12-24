/**
 * Multi-AI Instant Answer — Floating In-Page Popup (Shadow DOM).
 *
 * Classic script exposing globalThis.MultiAIAnswerPopup.
 *
 * Design & security guarantees:
 * - Single isolated Shadow DOM host (#multi-ai-instant-answer-root).
 * - Never uses innerHTML for untrusted question/answer text (100% XSS-safe DOM nodes).
 * - Draggable header with Pointer Events and viewport clamping.
 * - Closes cleanly on Escape or Close button without affecting webpage navigation.
 * - Supports dark, light, and system themes.
 */

(() => {
  if (globalThis.MultiAIAnswerPopup) {
    return;
  }

  const HOST_ID = 'multi-ai-instant-answer-root';
  const VIEWPORT_MARGIN = 12;
  const ANCHOR_GAP = 10;

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function createSvgIcon(paths, size = 14) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');

    for (const def of paths) {
      const el = document.createElementNS(SVG_NS, def.tag || 'path');
      for (const [k, v] of Object.entries(def)) {
        if (k !== 'tag') el.setAttribute(k, String(v));
      }
      svg.appendChild(el);
    }
    return svg;
  }

  const ICONS = {
    sparkle: () =>
      createSvgIcon(
        [
          {
            d: 'M12 3l1.9 5.3L19 10l-5.1 1.7L12 17l-1.9-5.3L5 10l5.1-1.7L12 3z',
            fill: 'currentColor',
            stroke: 'none',
          },
        ],
        12
      ),
    copy: () =>
      createSvgIcon([
        { tag: 'rect', x: '9', y: '9', width: '13', height: '13', rx: '2', ry: '2' },
        { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' },
      ]),
    check: () => createSvgIcon([{ d: 'M20 6L9 17l-5-5' }]),
    refresh: () =>
      createSvgIcon([
        { d: 'M21 12a9 9 0 1 1-2.64-6.36L21 8' },
        { d: 'M21 3v5h-5' },
      ]),
    scan: () =>
      createSvgIcon([
        { d: 'M3 7V5a2 2 0 0 1 2-2h2' },
        { d: 'M17 3h2a2 2 0 0 1 2 2v2' },
        { d: 'M21 17v2a2 2 0 0 1-2 2h-2' },
        { d: 'M7 21H5a2 2 0 0 1-2-2v-2' },
        { tag: 'circle', cx: '12', cy: '12', r: '3' },
      ]),
    close: () =>
      createSvgIcon([
        { d: 'M18 6L6 18' },
        { d: 'M6 6l12 12' },
      ]),
  };

  /**
   * Appends inline formatted text (`code`, **bold**, *italic*) using ONLY
   * safe text nodes and whitelisted phrasing elements.
   */
  function appendInlineMarkdown(parent, text) {
    const tokenRe = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g;
    let lastIndex = 0;
    let match;

    while ((match = tokenRe.exec(text)) !== null) {
      if (match.index > lastIndex) {
        parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
      }
      const token = match[0];
      if (token.startsWith('`') && token.endsWith('`')) {
        const code = document.createElement('code');
        code.textContent = token.slice(1, -1);
        parent.appendChild(code);
      } else if (token.startsWith('**') && token.endsWith('**')) {
        const strong = document.createElement('strong');
        strong.textContent = token.slice(2, -2);
        parent.appendChild(strong);
      } else if (token.startsWith('*') && token.endsWith('*')) {
        const em = document.createElement('em');
        em.textContent = token.slice(1, -1);
        parent.appendChild(em);
      } else {
        parent.appendChild(document.createTextNode(token));
      }
      lastIndex = tokenRe.lastIndex;
    }

    if (lastIndex < text.length) {
      parent.appendChild(document.createTextNode(text.slice(lastIndex)));
    }
  }

  /**
   * Renders a safe subset of Markdown into `container` without innerHTML.
   * Any raw HTML/script tags in AI output stay harmless literal text.
   */
  function renderSafeMarkdown(container, rawText) {
    container.textContent = '';
    const text = String(rawText ?? '').replace(/\r\n/g, '\n');
    if (!text.trim()) {
      return;
    }

    const lines = text.split('\n');
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      // Fenced code block
      if (/^```/.test(line.trim())) {
        const codeLines = [];
        i += 1;
        while (i < lines.length && !/^```/.test(lines[i].trim())) {
          codeLines.push(lines[i]);
          i += 1;
        }
        i += 1; // skip closing fence
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        code.textContent = codeLines.join('\n');
        pre.appendChild(code);
        container.appendChild(pre);
        continue;
      }

      // Skip blank lines
      if (!line.trim()) {
        i += 1;
        continue;
      }

      // Markdown heading (#, ##, ###)
      const headingMatch = line.match(/^#{1,4}\s+(.+)$/);
      if (headingMatch) {
        const p = document.createElement('p');
        p.className = 'md-heading';
        appendInlineMarkdown(p, headingMatch[1].trim());
        container.appendChild(p);
        i += 1;
        continue;
      }

      // Unordered list
      if (/^\s*[-*•]\s+/.test(line)) {
        const ul = document.createElement('ul');
        while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
          const li = document.createElement('li');
          appendInlineMarkdown(li, lines[i].replace(/^\s*[-*•]\s+/, '').trim());
          ul.appendChild(li);
          i += 1;
        }
        container.appendChild(ul);
        continue;
      }

      // Ordered list
      if (/^\s*\d+[.)]\s+/.test(line)) {
        const ol = document.createElement('ol');
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
          const li = document.createElement('li');
          appendInlineMarkdown(li, lines[i].replace(/^\s*\d+[.)]\s+/, '').trim());
          ol.appendChild(li);
          i += 1;
        }
        container.appendChild(ol);
        continue;
      }

      // Regular paragraph (group contiguous plain lines)
      const paraLines = [line];
      i += 1;
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^```/.test(lines[i].trim()) &&
        !/^#{1,4}\s+/.test(lines[i]) &&
        !/^\s*[-*•]\s+/.test(lines[i]) &&
        !/^\s*\d+[.)]\s+/.test(lines[i])
      ) {
        paraLines.push(lines[i]);
        i += 1;
      }

      const p = document.createElement('p');
      paraLines.forEach((pLine, idx) => {
        if (idx > 0) p.appendChild(document.createElement('br'));
        appendInlineMarkdown(p, pLine);
      });
      container.appendChild(p);
    }
  }

  function clampPosition(left, top, width, height, viewportW, viewportH) {
    const maxLeft = Math.max(VIEWPORT_MARGIN, viewportW - width - VIEWPORT_MARGIN);
    const maxTop = Math.max(VIEWPORT_MARGIN, viewportH - height - VIEWPORT_MARGIN);
    return {
      left: Math.min(Math.max(VIEWPORT_MARGIN, left), maxLeft),
      top: Math.min(Math.max(VIEWPORT_MARGIN, top), maxTop),
    };
  }

  function computeInitialPosition(anchorRect, panelW, panelH, viewportW, viewportH) {
    if (!anchorRect || (anchorRect.width === 0 && anchorRect.height === 0 && anchorRect.top === 0 && anchorRect.left === 0)) {
      return clampPosition(
        viewportW - panelW - 20,
        20,
        panelW,
        panelH,
        viewportW,
        viewportH
      );
    }

    let left = anchorRect.left;
    let top = anchorRect.bottom + ANCHOR_GAP;

    // Flip above selection if there is more space above than below
    if (top + panelH + VIEWPORT_MARGIN > viewportH && anchorRect.top - panelH - ANCHOR_GAP >= VIEWPORT_MARGIN) {
      top = anchorRect.top - panelH - ANCHOR_GAP;
    }

    return clampPosition(left, top, panelW, panelH, viewportW, viewportH);
  }

  function getViewportSize() {
    return {
      width: globalThis.innerWidth || 1024,
      height: globalThis.innerHeight || 768,
    };
  }

  // Singleton state
  let hostEl = null;
  let shadow = null;
  let els = null;
  let isVisible = false;
  let rawAnswerText = '';
  let userDraggedPosition = null;
  let copyTimer = null;
  let hideTimer = null;
  let dragState = null;

  const callbacks = {
    onRegenerate: null,
    onScanScreen: null,
    onOpenSettings: null,
    onClose: null,
  };

  function buildDom() {
    // Remove any orphaned duplicate host before creating the singleton.
    const existing = document.getElementById(HOST_ID);
    if (existing) {
      existing.remove();
    }

    hostEl = document.createElement('div');
    hostEl.id = HOST_ID;
    hostEl.setAttribute('data-theme', 'system');
    shadow = hostEl.attachShadow({ mode: 'open' });

    // Prevent clicks/double-clicks inside popup from triggering page listeners
    hostEl.addEventListener('dblclick', (e) => e.stopPropagation());

    const cssLink = document.createElement('link');
    cssLink.rel = 'stylesheet';
    cssLink.href = chrome.runtime.getURL('src/content/popup.css');
    shadow.appendChild(cssLink);

    const panel = document.createElement('div');
    panel.className = 'panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Multi-AI Instant Answer');
    panel.hidden = true;

    // Header
    const header = document.createElement('div');
    header.className = 'header';

    const brand = document.createElement('div');
    brand.className = 'brand';
    const logo = document.createElement('span');
    logo.className = 'logo';
    logo.appendChild(ICONS.sparkle());
    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = 'AI Instant Answer';
    brand.append(logo, title);

    const actions = document.createElement('div');
    actions.className = 'header-actions';

    const scanBtn = document.createElement('button');
    scanBtn.type = 'button';
    scanBtn.className = 'icon-btn';
    scanBtn.title = 'Scan screen (Alt+Shift+Q)';
    scanBtn.setAttribute('aria-label', 'Scan screen');
    scanBtn.appendChild(ICONS.scan());

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'icon-btn';
    copyBtn.title = 'Copy answer';
    copyBtn.setAttribute('aria-label', 'Copy answer');
    copyBtn.appendChild(ICONS.copy());
    copyBtn.disabled = true;

    const regenBtn = document.createElement('button');
    regenBtn.type = 'button';
    regenBtn.className = 'icon-btn';
    regenBtn.title = 'Regenerate answer';
    regenBtn.setAttribute('aria-label', 'Regenerate answer');
    regenBtn.appendChild(ICONS.refresh());
    regenBtn.disabled = true;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'icon-btn';
    closeBtn.title = 'Close (Esc)';
    closeBtn.setAttribute('aria-label', 'Close popup');
    closeBtn.appendChild(ICONS.close());

    actions.append(scanBtn, copyBtn, regenBtn, closeBtn);
    header.append(brand, actions);

    // Body
    const body = document.createElement('div');
    body.className = 'body';

    const questionBox = document.createElement('div');
    questionBox.className = 'question-box';
    const qLabel = document.createElement('span');
    qLabel.className = 'section-label';
    qLabel.textContent = 'Question';
    const qText = document.createElement('p');
    qText.className = 'question-text';
    const optionsList = document.createElement('ul');
    optionsList.className = 'options-list';
    optionsList.hidden = true;
    questionBox.append(qLabel, qText, optionsList);

    const loading = document.createElement('div');
    loading.className = 'loading';
    loading.hidden = true;
    const sk1 = document.createElement('div');
    sk1.className = 'skeleton-line w-92';
    const sk2 = document.createElement('div');
    sk2.className = 'skeleton-line w-80';
    const sk3 = document.createElement('div');
    sk3.className = 'skeleton-line w-60';
    const loadingCaption = document.createElement('div');
    loadingCaption.className = 'loading-caption';
    const dot = document.createElement('span');
    dot.className = 'pulse-dot';
    const loadingText = document.createElement('span');
    loadingText.textContent = 'Generating answer…';
    loadingCaption.append(dot, loadingText);
    loading.append(sk1, sk2, sk3, loadingCaption);

    const headlineBox = document.createElement('div');
    headlineBox.className = 'headline-box';
    headlineBox.hidden = true;
    const headlineLabel = document.createElement('span');
    headlineLabel.className = 'headline-label';
    headlineLabel.textContent = 'Correct Option';
    const headlineValue = document.createElement('div');
    headlineValue.className = 'headline-value';
    headlineBox.append(headlineLabel, headlineValue);

    const answer = document.createElement('div');
    answer.className = 'answer';
    answer.hidden = true;

    const errorBox = document.createElement('div');
    errorBox.className = 'error-box';
    errorBox.hidden = true;
    const errorText = document.createElement('div');
    const ctaBtn = document.createElement('button');
    ctaBtn.type = 'button';
    ctaBtn.className = 'empty-cta';
    ctaBtn.textContent = 'Open Settings';
    ctaBtn.hidden = true;
    errorBox.append(errorText, ctaBtn);

    body.append(questionBox, loading, headlineBox, answer, errorBox);

    // Footer
    const footer = document.createElement('div');
    footer.className = 'footer';
    const metaLeft = document.createElement('div');
    metaLeft.className = 'meta-left';
    const providerPill = document.createElement('span');
    providerPill.className = 'provider-pill';
    providerPill.textContent = 'Ready';
    const modeBadge = document.createElement('span');
    modeBadge.className = 'mode-badge';
    modeBadge.hidden = true;
    const switchBadge = document.createElement('span');
    switchBadge.className = 'switch-badge';
    switchBadge.hidden = true;
    metaLeft.append(providerPill, modeBadge, switchBadge);

    const hint = document.createElement('span');
    hint.className = 'shortcut-hint';
    const kbd = document.createElement('kbd');
    kbd.textContent = 'Esc';
    hint.append(kbd, document.createTextNode(' to close'));

    footer.append(metaLeft, hint);

    panel.append(header, body, footer);
    shadow.appendChild(panel);

    const mountTarget = document.documentElement || document.body;
    mountTarget.appendChild(hostEl);

    els = {
      panel,
      header,
      scanBtn,
      copyBtn,
      regenBtn,
      closeBtn,
      qText,
      optionsList,
      loading,
      loadingText,
      headlineBox,
      headlineLabel,
      headlineValue,
      answer,
      errorBox,
      errorText,
      ctaBtn,
      providerPill,
      modeBadge,
      switchBadge,
    };

    bindEvents();
  }

  function ensureMounted() {
    if (!hostEl || !hostEl.isConnected) {
      buildDom();
    }
  }

  function setPosition(left, top) {
    if (!els?.panel) return;
    els.panel.style.left = `${Math.round(left)}px`;
    els.panel.style.top = `${Math.round(top)}px`;
  }

  function clampCurrentPosition() {
    if (!els?.panel || !isVisible) return;
    const rect = els.panel.getBoundingClientRect();
    const vp = getViewportSize();
    const currentLeft = parseFloat(els.panel.style.left) || rect.left || 20;
    const currentTop = parseFloat(els.panel.style.top) || rect.top || 20;
    const width = rect.width || Math.min(410, vp.width - 24);
    const height = rect.height || 180;
    const clamped = clampPosition(currentLeft, currentTop, width, height, vp.width, vp.height);
    setPosition(clamped.left, clamped.top);
    if (userDraggedPosition) {
      userDraggedPosition = clamped;
    }
  }

  function onPointerDown(event) {
    if (!event || event.button !== 0) return;
    if (event.target?.closest?.('button')) return;

    const rect = els.panel.getBoundingClientRect();
    dragState = {
      pointerId: event.pointerId,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      width: rect.width,
      height: rect.height,
    };
    els.panel.classList.add('dragging');
    els.header.setPointerCapture?.(event.pointerId);
  }

  function onPointerMove(event) {
    if (!dragState || event.pointerId !== dragState.pointerId) return;
    const vp = getViewportSize();
    const next = clampPosition(
      event.clientX - dragState.offsetX,
      event.clientY - dragState.offsetY,
      dragState.width,
      dragState.height,
      vp.width,
      vp.height
    );
    setPosition(next.left, next.top);
    userDraggedPosition = next;
  }

  function onPointerUp(event) {
    if (!dragState || event.pointerId !== dragState.pointerId) return;
    els.header.releasePointerCapture?.(event.pointerId);
    els.panel.classList.remove('dragging');
    dragState = null;
  }

  function onKeyDown(event) {
    if (event?.key === 'Escape' && isVisible) {
      event.stopPropagation();
      close();
    }
  }

  function onResize() {
    clampCurrentPosition();
  }

  function resetCopyButton() {
    if (copyTimer) {
      clearTimeout(copyTimer);
      copyTimer = null;
    }
    if (!els?.copyBtn) return;
    els.copyBtn.classList.remove('copied');
    els.copyBtn.title = 'Copy answer';
    els.copyBtn.setAttribute('aria-label', 'Copy answer');
    els.copyBtn.textContent = '';
    els.copyBtn.appendChild(ICONS.copy());
  }

  async function copyAnswer() {
    if (!rawAnswerText) return;
    let copied = false;

    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(rawAnswerText);
        copied = true;
      }
    } catch {
      copied = false;
    }

    if (!copied && document.execCommand) {
      const ta = document.createElement('textarea');
      ta.value = rawAnswerText;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        copied = document.execCommand('copy');
      } catch {
        copied = false;
      }
      ta.remove();
    }

    if (copied && els?.copyBtn) {
      els.copyBtn.classList.add('copied');
      els.copyBtn.title = 'Copied';
      els.copyBtn.setAttribute('aria-label', 'Answer copied');
      els.copyBtn.textContent = '';
      els.copyBtn.appendChild(ICONS.check());
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(resetCopyButton, 1600);
    }
  }

  function bindEvents() {
    els.scanBtn.addEventListener('click', () => {
      if (typeof callbacks.onScanScreen === 'function') {
        callbacks.onScanScreen();
      }
    });
    els.closeBtn.addEventListener('click', () => close());
    els.copyBtn.addEventListener('click', () => void copyAnswer());
    els.regenBtn.addEventListener('click', () => {
      if (typeof callbacks.onRegenerate === 'function') {
        callbacks.onRegenerate();
      }
    });
    els.ctaBtn.addEventListener('click', () => {
      if (typeof callbacks.onOpenSettings === 'function') {
        callbacks.onOpenSettings();
      }
    });

    els.header.addEventListener('pointerdown', onPointerDown);
    els.header.addEventListener('pointermove', onPointerMove);
    els.header.addEventListener('pointerup', onPointerUp);
    els.header.addEventListener('pointercancel', onPointerUp);
  }

  function updateProviderMeta({ providerLabel, model, switchedFrom, mode } = {}) {
    if (!els) return;
    if (providerLabel && model) {
      els.providerPill.textContent = `${providerLabel} · ${model}`;
    } else if (providerLabel) {
      els.providerPill.textContent = providerLabel;
    } else if (model) {
      els.providerPill.textContent = model;
    }

    if (els.modeBadge) {
      if (mode === 'vision') {
        els.modeBadge.textContent = 'Window Vision';
        els.modeBadge.hidden = false;
      } else {
        els.modeBadge.textContent = '';
        els.modeBadge.hidden = true;
      }
    }

    if (switchedFrom) {
      els.switchBadge.textContent = `Switched from ${switchedFrom}`;
      els.switchBadge.hidden = false;
    } else {
      els.switchBadge.textContent = '';
      els.switchBadge.hidden = true;
    }
  }

  function setTheme(theme) {
    const valid = theme === 'light' || theme === 'dark' ? theme : 'system';
    if (hostEl) {
      hostEl.setAttribute('data-theme', valid);
    }
  }

  function openPanel(anchorRect) {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }

    const wasVisible = isVisible;
    els.panel.hidden = false;
    isVisible = true;

    const vp = getViewportSize();
    const estWidth = Math.min(410, vp.width - 24);
    const estHeight = els.panel.getBoundingClientRect().height || 220;

    if (userDraggedPosition) {
      const clamped = clampPosition(userDraggedPosition.left, userDraggedPosition.top, estWidth, estHeight, vp.width, vp.height);
      setPosition(clamped.left, clamped.top);
    } else {
      const pos = computeInitialPosition(anchorRect, estWidth, estHeight, vp.width, vp.height);
      setPosition(pos.left, pos.top);
    }

    if (!wasVisible) {
      globalThis.addEventListener?.('keydown', onKeyDown, true);
      globalThis.addEventListener?.('resize', onResize, { passive: true });
      const show = () => els?.panel?.classList.add('visible');
      if (typeof globalThis.requestAnimationFrame === 'function') {
        globalThis.requestAnimationFrame(show);
      } else {
        show();
      }
    }
  }

  function renderOptions(options) {
    if (!els?.optionsList) return;
    els.optionsList.textContent = '';

    if (!Array.isArray(options) || options.length < 2) {
      els.optionsList.hidden = true;
      return;
    }

    for (const opt of options) {
      const li = document.createElement('li');
      li.className = 'option-item';

      const badge = document.createElement('span');
      badge.className = 'option-badge';
      badge.textContent = String(opt?.label || '');

      const text = document.createElement('span');
      text.className = 'option-text';
      text.textContent = String(opt?.text || '');

      li.append(badge, text);
      els.optionsList.appendChild(li);
    }

    els.optionsList.hidden = false;
  }

  function extractHeadline(answerText) {
    const text = String(answerText || '').trim();
    if (!text) return null;
    const firstLine = text.split('\n').map((l) => l.trim()).find(Boolean) || '';
    const match = firstLine.match(/^\*{0,2}(Correct Options?|Answer)\s*:\s*(.+?)\*{0,2}$/i);
    if (!match) return null;
    return {
      label: match[1].replace(/\s+/g, ' ').trim(),
      value: match[2].replace(/\*{2}/g, '').trim(),
    };
  }

  function showLoading({
    question = '',
    options = [],
    providerLabel = 'Connecting…',
    model = '',
    switchedFrom = '',
    mode = 'text',
    anchorRect = null,
    theme = 'system',
    caption = 'Generating answer…',
  } = {}) {
    ensureMounted();
    setTheme(theme);
    resetCopyButton();
    rawAnswerText = '';

    els.qText.textContent = question;
    renderOptions(options);
    els.loadingText.textContent =
      mode === 'vision' && caption === 'Generating answer…'
        ? 'Capturing window & checking answer…'
        : Array.isArray(options) && options.length >= 2 && caption === 'Generating answer…'
          ? 'Checking options…'
          : caption;
    els.loading.hidden = false;
    if (els.headlineBox) els.headlineBox.hidden = true;
    els.answer.hidden = true;
    els.answer.textContent = '';
    els.errorBox.hidden = true;
    els.ctaBtn.hidden = true;
    els.copyBtn.disabled = true;
    els.regenBtn.disabled = true;

    updateProviderMeta({ providerLabel, model, switchedFrom, mode });
    openPanel(anchorRect);
  }

  function showAnswer({
    answer = '',
    providerLabel = 'AI Provider',
    model = '',
    switchedFrom = '',
    mode = 'text',
    theme = null,
    question = null,
  } = {}) {
    ensureMounted();
    if (theme) setTheme(theme);
    if (question && !els.qText.textContent.trim()) {
      els.qText.textContent = question;
    }
    rawAnswerText = String(answer ?? '');

    els.loading.hidden = true;
    els.errorBox.hidden = true;
    els.ctaBtn.hidden = true;

    const headline = extractHeadline(rawAnswerText);
    if (headline && els.headlineBox) {
      els.headlineBox.hidden = false;
      els.headlineLabel.textContent = headline.label;
      els.headlineValue.textContent = headline.value;
      const lines = rawAnswerText.split('\n');
      const firstNonEmptyIdx = lines.findIndex((l) => l.trim().length > 0);
      const rest = lines.slice(firstNonEmptyIdx + 1).join('\n').trim();
      if (rest) {
        els.answer.hidden = false;
        renderSafeMarkdown(els.answer, rest);
      } else {
        els.answer.textContent = '';
        els.answer.hidden = true;
      }
    } else {
      if (els.headlineBox) els.headlineBox.hidden = true;
      els.answer.hidden = false;
      renderSafeMarkdown(els.answer, rawAnswerText);
    }

    els.copyBtn.disabled = rawAnswerText.trim().length === 0;
    els.regenBtn.disabled = false;

    updateProviderMeta({ providerLabel, model, switchedFrom, mode });
    if (!isVisible) {
      openPanel(null);
    } else {
      clampCurrentPosition();
    }
  }

  function showError({
    message = 'Unable to generate an answer.',
    providerLabel = 'Unavailable',
    model = '',
    switchedFrom = '',
    mode = 'text',
    neutral = false,
    showSettingsButton = false,
    canRegenerate = true,
    theme = null,
  } = {}) {
    ensureMounted();
    if (theme) setTheme(theme);
    rawAnswerText = '';

    els.loading.hidden = true;
    if (els.headlineBox) els.headlineBox.hidden = true;
    els.answer.hidden = true;
    els.answer.textContent = '';
    els.errorBox.hidden = false;
    els.errorBox.className = neutral ? 'error-box neutral' : 'error-box';
    els.errorText.textContent = message;
    els.ctaBtn.hidden = !showSettingsButton;
    els.copyBtn.disabled = true;
    els.regenBtn.disabled = !canRegenerate;

    updateProviderMeta({ providerLabel, model, switchedFrom, mode });
    if (!isVisible) {
      openPanel(null);
    } else {
      clampCurrentPosition();
    }
  }

  function hideForCapture() {
    if (hostEl && isVisible) {
      hostEl.style.visibility = 'hidden';
    }
  }

  function restoreAfterCapture() {
    if (hostEl) {
      hostEl.style.visibility = '';
    }
  }

  function close() {
    if (!isVisible || !els?.panel) return;
    isVisible = false;
    els.panel.classList.remove('visible');
    globalThis.removeEventListener?.('keydown', onKeyDown, true);
    globalThis.removeEventListener?.('resize', onResize);

    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (!isVisible && els?.panel) {
        els.panel.hidden = true;
      }
    }, 170);

    if (typeof callbacks.onClose === 'function') {
      callbacks.onClose();
    }
  }

  function setHandlers({ onRegenerate, onScanScreen, onOpenSettings, onClose } = {}) {
    if (onRegenerate !== undefined) callbacks.onRegenerate = onRegenerate;
    if (onScanScreen !== undefined) callbacks.onScanScreen = onScanScreen;
    if (onOpenSettings !== undefined) callbacks.onOpenSettings = onOpenSettings;
    if (onClose !== undefined) callbacks.onClose = onClose;
  }

  globalThis.MultiAIAnswerPopup = Object.freeze({
    HOST_ID,
    showLoading,
    showAnswer,
    showError,
    hideForCapture,
    restoreAfterCapture,
    setTheme,
    setHandlers,
    close,
    isOpen: () => isVisible,
    renderSafeMarkdown,
    clampPosition,
    computeInitialPosition,
  });
})();
