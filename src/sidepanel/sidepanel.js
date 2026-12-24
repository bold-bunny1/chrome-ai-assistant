/**
 * Multi-AI Instant Answer — Window Capture Side Panel & Detached Window.
 *
 * Uses navigator.mediaDevices.getDisplayMedia() directly from this visible
 * extension page so the user can share:
 *  - Entire Screen (all monitors / Chrome windows / apps / PDFs)
 *  - Window (complete Chrome window or any app window)
 *  - Chrome Tab (any open tab, stays live across tab switches)
 *
 * Once started, pressing Alt+Shift+Q from ANY tab or Chrome window immediately
 * grabs a fresh high-res frame from the live stream via GRAB_STREAM_FRAME.
 * All AI output is rendered strictly with safe DOM nodes (never innerHTML).
 */

import { extractAnswerHeadline } from '../utils/error-handler.js';

const els = {
  statusDot: document.getElementById('status-dot'),
  statusText: document.getElementById('status-text'),
  settingsBtn: document.getElementById('settings-btn'),
  primaryBtn: document.getElementById('primary-action-btn'),
  primaryLabel: document.getElementById('primary-action-label'),
  shortcutHint: document.getElementById('shortcut-hint'),
  liveControls: document.getElementById('live-controls'),
  switchSourceBtn: document.getElementById('switch-source-btn'),
  stopCaptureBtn: document.getElementById('stop-capture-btn'),
  scanTabBtn: document.getElementById('scan-tab-btn'),
  sourcePill: document.getElementById('capture-source-pill'),
  providerPill: document.getElementById('provider-pill'),
  captureError: document.getElementById('capture-error'),
  previewMeta: document.getElementById('preview-meta'),
  togglePreviewBtn: document.getElementById('toggle-preview-btn'),
  previewBody: document.getElementById('preview-body'),
  previewPlaceholder: document.getElementById('preview-placeholder'),
  liveVideo: document.getElementById('live-video'),
  capturedImg: document.getElementById('captured-img'),
  previewTabs: document.getElementById('preview-tabs'),
  viewLiveBtn: document.getElementById('view-live-btn'),
  viewSnapBtn: document.getElementById('view-snap-btn'),
  answerProviderMeta: document.getElementById('answer-provider-meta'),
  answerActions: document.getElementById('answer-actions'),
  copyBtn: document.getElementById('copy-btn'),
  retryBtn: document.getElementById('retry-btn'),
  switchBanner: document.getElementById('switch-banner'),
  loadingBox: document.getElementById('loading-box'),
  loadingText: document.getElementById('loading-text'),
  headlineBox: document.getElementById('headline-box'),
  headlineLabel: document.getElementById('headline-label'),
  headlineValue: document.getElementById('headline-value'),
  answerBody: document.getElementById('answer-body'),
  answerErrorBox: document.getElementById('answer-error-box'),
  answerErrorText: document.getElementById('answer-error-text'),
  errorSettingsBtn: document.getElementById('error-settings-btn'),
  inpagePopupToggle: document.getElementById('inpage-popup-toggle'),
  canvas: document.getElementById('capture-canvas'),
};

const state = {
  stream: null,
  sourceLabel: '',
  previewMode: 'live', // 'live' | 'snap'
  previewCollapsed: false,
  lastAnswerText: '',
  lastCaptureMethod: 'auto',
  captureQuality: 0.92,
  captureMaxWidth: 1920,
  busy: false,
  showingSetupError: false,
};

function setCaptureError(msg = '') {
  if (!msg) {
    els.captureError.hidden = true;
    els.captureError.textContent = '';
    return;
  }
  els.captureError.hidden = false;
  els.captureError.textContent = msg;
}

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

function renderSafeMarkdown(container, rawText) {
  container.textContent = '';
  const text = String(rawText ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) return;

  const lines = text.split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line.trim())) {
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1;
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = codeLines.join('\n');
      pre.appendChild(code);
      container.appendChild(pre);
      continue;
    }

    if (!line.trim()) {
      i += 1;
      continue;
    }

    const headingMatch = line.match(/^#{1,4}\s+(.+)$/);
    if (headingMatch) {
      const p = document.createElement('p');
      p.className = 'md-heading';
      appendInlineMarkdown(p, headingMatch[1].trim());
      container.appendChild(p);
      i += 1;
      continue;
    }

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

function humanSourceLabel(surface) {
  switch (surface) {
    case 'monitor':
      return 'full screen';
    case 'window':
      return 'window';
    case 'browser':
      return 'browser tab';
    default:
      return 'window';
  }
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  return `${Math.round(bytes / 1024)} KB`;
}

function updatePreviewMeta(meta) {
  if (!meta) {
    els.previewMeta.textContent = '';
    return;
  }
  const bits = [];
  if (meta.width && meta.height) bits.push(`${meta.width}×${meta.height}`);
  if (meta.sourceLabel) bits.push(meta.sourceLabel);
  if (meta.bytes) bits.push(formatBytes(meta.bytes));
  els.previewMeta.textContent = bits.join(' · ');
}

function updateStreamUI() {
  const isLive = Boolean(state.stream?.getVideoTracks?.().some((t) => t.readyState === 'live'));

  if (isLive) {
    els.statusDot.className = 'dot live';
    els.statusText.textContent = `Live · Capturing ${state.sourceLabel}`;
    els.primaryLabel.textContent = 'Capture & Solve';
    els.primaryBtn.classList.add('has-kbd');
    els.shortcutHint.classList.remove('kbd-hidden');
    els.liveControls.hidden = false;
    els.sourcePill.textContent = `Source: ${state.sourceLabel}`;
    els.sourcePill.classList.add('ok');
    els.previewPlaceholder.hidden = true;
    els.previewTabs.hidden = false;
  } else {
    els.statusDot.className = 'dot';
    els.statusText.textContent = 'Ready · Share window or scan tab';
    els.primaryLabel.textContent = 'Start Window Capture';
    els.primaryBtn.classList.remove('has-kbd');
    els.shortcutHint.classList.add('kbd-hidden');
    els.liveControls.hidden = true;
    els.sourcePill.textContent = 'Source: Not sharing';
    els.sourcePill.classList.remove('ok');
    els.liveVideo.hidden = true;
    if (!els.capturedImg.getAttribute('src')) {
      els.previewPlaceholder.hidden = false;
      els.previewTabs.hidden = true;
    }
  }

  refreshPreviewVisibility(isLive);
}

function refreshPreviewVisibility(isLive = hasLiveStream()) {
  const hasSnap = Boolean(els.capturedImg.getAttribute('src'));
  if (!isLive && !hasSnap) {
    els.previewPlaceholder.hidden = false;
    els.liveVideo.hidden = true;
    els.capturedImg.hidden = true;
    return;
  }
  els.previewPlaceholder.hidden = true;
  const showSnap = hasSnap && (state.previewMode === 'snap' || !isLive);
  els.liveVideo.hidden = showSnap || !isLive;
  els.capturedImg.hidden = !showSnap;
  els.viewLiveBtn.classList.toggle('active', !showSnap);
  els.viewLiveBtn.disabled = !isLive;
  els.viewSnapBtn.classList.toggle('active', showSnap);
  els.viewSnapBtn.disabled = !hasSnap;
}

function hasLiveStream() {
  return Boolean(state.stream?.getVideoTracks?.().some((t) => t.readyState === 'live'));
}

function stopStream() {
  if (state.stream) {
    for (const track of state.stream.getTracks()) {
      track.onended = null;
      track.stop();
    }
    state.stream = null;
  }
  state.sourceLabel = '';
  els.liveVideo.srcObject = null;
  updateStreamUI();
}

async function waitForVideoFrame(video) {
  if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
    return true;
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(video.videoWidth > 0), 2500);
    const done = () => {
      clearTimeout(timer);
      video.removeEventListener('loadeddata', done);
      video.removeEventListener('playing', done);
      resolve(video.videoWidth > 0 && video.videoHeight > 0);
    };
    video.addEventListener('loadeddata', done, { once: true });
    video.addEventListener('playing', done, { once: true });
  });
}

async function startCapture() {
  setCaptureError('');
  if (!navigator.mediaDevices?.getDisplayMedia) {
    setCaptureError('Window capture is not supported in this browser context.');
    return false;
  }

  let newStream;
  try {
    newStream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        cursor: 'never',
        width: { ideal: 1920, max: 3840 },
        height: { ideal: 1080, max: 2160 },
        frameRate: { ideal: 5, max: 15 },
      },
      audio: false,
      preferCurrentTab: false,
    });
  } catch (error) {
    if (error?.name !== 'AbortError' && error?.name !== 'NotAllowedError') {
      setCaptureError(`Could not start capture: ${error.message || error}`);
    }
    return false;
  }

  stopStream();
  state.stream = newStream;
  const track = newStream.getVideoTracks()[0];
  const settings = track?.getSettings?.() || {};
  state.sourceLabel = humanSourceLabel(settings.displaySurface);

  track.onended = () => {
    stopStream();
  };

  els.liveVideo.srcObject = newStream;
  await els.liveVideo.play().catch(() => {});
  await waitForVideoFrame(els.liveVideo);

  state.previewMode = 'live';
  updateStreamUI();
  updatePreviewMeta({
    width: els.liveVideo.videoWidth,
    height: els.liveVideo.videoHeight,
    sourceLabel: state.sourceLabel,
  });
  return true;
}

function grabFrameFromLiveVideo() {
  if (!hasLiveStream()) return null;
  const video = els.liveVideo;
  const srcW = video.videoWidth;
  const srcH = video.videoHeight;
  if (!srcW || !srcH) return null;

  const maxW = Math.max(640, Math.min(3840, Number(state.captureMaxWidth) || 1920));
  const scale = srcW > maxW ? maxW / srcW : 1;
  const outW = Math.max(1, Math.round(srcW * scale));
  const outH = Math.max(1, Math.round(srcH * scale));

  const canvas = els.canvas;
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return null;
  ctx.drawImage(video, 0, 0, outW, outH);

  const quality = Math.max(0.7, Math.min(0.98, Number(state.captureQuality) || 0.92));
  const dataUrl = canvas.toDataURL('image/jpeg', quality);
  return {
    ok: true,
    dataUrl,
    width: outW,
    height: outH,
    sourceLabel: state.sourceLabel || 'window',
  };
}

function showLoadingState(text = 'Capturing and solving…') {
  state.busy = true;
  els.primaryBtn.disabled = true;
  els.scanTabBtn.disabled = true;
  els.retryBtn.disabled = true;
  els.loadingBox.hidden = false;
  els.loadingText.textContent = text;
  els.answerErrorBox.hidden = true;
  els.switchBanner.hidden = true;
  els.headlineBox.hidden = true;
}

function clearLoadingState() {
  state.busy = false;
  els.primaryBtn.disabled = false;
  els.scanTabBtn.disabled = false;
  els.retryBtn.disabled = false;
  els.loadingBox.hidden = true;
}

function showResult(result = {}, { previewDataUrl = '', previewMeta = null } = {}) {
  clearLoadingState();

  if (previewDataUrl && previewDataUrl.startsWith('data:image/')) {
    els.capturedImg.src = previewDataUrl;
    state.previewMode = 'snap';
    els.previewTabs.hidden = false;
    refreshPreviewVisibility();
  }
  if (previewMeta) {
    updatePreviewMeta(previewMeta);
  }

  if (!result.ok) {
    els.answerActions.hidden = false;
    els.answerBody.textContent = '';
    els.headlineBox.hidden = true;
    els.switchBanner.hidden = true;
    els.answerProviderMeta.textContent = result.providerLabel || 'Error';
    els.answerErrorBox.hidden = false;
    els.answerErrorText.textContent = result.error || 'Could not analyze this capture.';
    els.errorSettingsBtn.hidden = !(
      result.errorCode === 'INVALID_API_KEY' ||
      result.errorCode === 'ACCESS_DENIED' ||
      result.errorCode === 'INVALID_MODEL'
    );
    return;
  }

  if (!result.providerConfigured) {
    state.showingSetupError = true;
    els.answerActions.hidden = false;
    els.answerBody.textContent = '';
    els.headlineBox.hidden = true;
    els.switchBanner.hidden = true;
    els.answerProviderMeta.textContent = 'Setup required';
    els.answerErrorBox.hidden = false;
    els.answerErrorText.textContent =
      result.message || 'Enable a vision AI provider in Settings (Gemini, Groq, or OpenRouter).';
    els.errorSettingsBtn.hidden = false;
    return;
  }

  state.showingSetupError = false;

  const answerText = String(result.answer || '').trim();
  state.lastAnswerText = answerText;
  els.answerErrorBox.hidden = true;
  els.answerActions.hidden = false;

  const metaParts = [result.providerLabel || 'AI Vision'];
  if (result.model) metaParts.push(result.model);
  els.answerProviderMeta.textContent = metaParts.join(' · ');

  if (result.switchedFrom) {
    els.switchBanner.hidden = false;
    els.switchBanner.textContent = `Auto-switched from ${result.switchedFrom} → ${result.providerLabel}`;
  } else {
    els.switchBanner.hidden = true;
  }

  const headline = extractAnswerHeadline(answerText);
  if (headline) {
    els.headlineBox.hidden = false;
    els.headlineLabel.textContent = headline.label;
    els.headlineValue.textContent = headline.value;
    const lines = answerText.split('\n');
    const firstNonEmptyIdx = lines.findIndex((l) => l.trim().length > 0);
    const rest = lines.slice(firstNonEmptyIdx + 1).join('\n').trim();
    if (rest) {
      renderSafeMarkdown(els.answerBody, rest);
    } else {
      els.answerBody.textContent = '';
    }
  } else {
    els.headlineBox.hidden = true;
    renderSafeMarkdown(els.answerBody, answerText);
  }
}

async function captureAndSolveFromStream() {
  setCaptureError('');
  if (!hasLiveStream()) {
    const started = await startCapture();
    if (!started) return;
    // Wait briefly so the user sees the selected source frame stabilize.
    await new Promise((resolve) => setTimeout(resolve, 180));
  }

  // Briefly hide any floating answer popup on the active tab so it never covers the question.
  const prep = await chrome.runtime.sendMessage({ type: 'HIDE_ACTIVE_POPUP' }).catch(() => null);
  const frame = grabFrameFromLiveVideo();
  if (!frame) {
    setCaptureError('Could not read a video frame from the shared source. Try switching source.');
    return;
  }

  state.lastCaptureMethod = 'stream';
  showLoadingState(`Analyzing ${frame.sourceLabel} capture…`);

  try {
    const res = await chrome.runtime.sendMessage({
      type: 'ANALYZE_FRAME',
      dataUrl: frame.dataUrl,
      sourceLabel: frame.sourceLabel,
      width: frame.width,
      height: frame.height,
      questionHint: prep?.question || '',
      options: prep?.options || [],
      source: 'sidepanel',
      showInPage: Boolean(els.inpagePopupToggle.checked),
    });
    if (!res) {
      throw new Error('No response from extension service worker.');
    }
    if (res.error === 'INVALID_IMAGE_DATA') {
      throw new Error('Captured frame could not be processed.');
    }
    // CAPTURE_RESULT message normally updates UI; ensure spinner clears if not already.
    if (state.busy) {
      showResult(
        {
          ok: Boolean(res.ok),
          providerConfigured: res.providerConfigured !== false,
          message: res.message || '',
          answer: res.answer,
          providerLabel: res.providerLabel,
          model: res.model,
          switchedFrom: res.switchedFrom,
          error: res.error,
          errorCode: res.errorCode,
        },
        { previewDataUrl: frame.dataUrl, previewMeta: res.previewMeta }
      );
    }
  } catch (error) {
    showResult({ ok: false, providerLabel: 'Capture error', error: error.message || 'Scan failed.' });
  }
}

async function scanVisibleTabFallback() {
  setCaptureError('');
  state.lastCaptureMethod = 'tab';
  showLoadingState('Capturing visible Chrome tab…');
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'CAPTURE_AND_SOLVE',
      preferredCapture: 'tab',
      source: 'sidepanel-tab-fallback',
      showInPage: Boolean(els.inpagePopupToggle.checked),
    });
    if (state.busy) {
      showResult(
        res?.ok
          ? {
              ok: true,
              providerConfigured: res.providerConfigured !== false,
              message: res.message || '',
              answer: res.answer,
              providerLabel: res.providerLabel,
              model: res.model,
              switchedFrom: res.switchedFrom,
            }
          : {
              ok: false,
              providerConfigured: res?.providerConfigured !== false,
              providerLabel: 'Tab capture',
              error: res?.message || res?.error || 'Could not capture the visible tab.',
            }
      );
    }
  } catch (error) {
    showResult({ ok: false, providerLabel: 'Tab capture', error: error.message || 'Scan failed.' });
  }
}

function applyTheme(theme) {
  if (theme === 'light' || theme === 'dark') {
    document.documentElement.setAttribute('data-theme', theme);
  } else {
    document.documentElement.removeAttribute('data-theme');
  }
}

async function loadInitialStatus() {
  try {
    const [status, commands] = await Promise.all([
      chrome.runtime.sendMessage({ type: 'GET_STATUS' }),
      chrome.commands.getAll().catch(() => []),
    ]);

    const trigger = commands.find((c) => c.name === 'trigger-question');
    if (trigger?.shortcut) {
      els.shortcutHint.textContent = trigger.shortcut;
    }

    if (status?.ok) {
      const settings = status.settings || {};
      applyTheme(settings.theme);
      els.inpagePopupToggle.checked = settings.showInPagePopup !== false;
      if (Number.isFinite(Number(settings.captureQuality))) {
        state.captureQuality = Math.max(0.7, Math.min(0.98, Number(settings.captureQuality) / 100));
      }
      if (Number.isFinite(Number(settings.captureMaxWidth))) {
        state.captureMaxWidth = Number(settings.captureMaxWidth);
      }

      const readyVision = (status.providers || []).filter(
        (p) => p.enabled && p.hasApiKey && status.providerMeta?.[p.id]?.supportsVision
      );
      if (readyVision.length > 0) {
        const names = readyVision.map((p) => p.name).join(' → ');
        els.providerPill.textContent = `Vision: ${names}`;
        els.providerPill.classList.add('ok');
        if (state.showingSetupError) {
          state.showingSetupError = false;
          els.answerErrorBox.hidden = true;
          els.answerProviderMeta.textContent = 'Ready';
          els.answerBody.textContent = '';
          const readyP = document.createElement('p');
          readyP.className = 'muted-empty';
          readyP.textContent = `${names} is ready! Switch to your question tab and click Capture & Solve (or press Alt+Shift+Q).`;
          els.answerBody.appendChild(readyP);
        }
      } else {
        els.providerPill.textContent = 'Vision: Add API key in Settings';
        els.providerPill.classList.remove('ok');
      }
    }
  } catch {
    els.providerPill.textContent = 'Extension ready';
  }
}

// Listen for global Alt+Shift+Q frame requests and result broadcasts from service worker.
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;

  switch (message.type) {
    case 'GET_CAPTURE_STATUS':
      sendResponse({
        ok: true,
        active: hasLiveStream(),
        sourceLabel: state.sourceLabel,
      });
      return false;

    case 'GRAB_STREAM_FRAME': {
      const frame = grabFrameFromLiveVideo();
      if (frame) {
        sendResponse(frame);
      } else {
        sendResponse({ ok: false, error: 'NO_LIVE_STREAM' });
      }
      return false;
    }

    case 'CAPTURE_LOADING':
      showLoadingState(message.question || 'Analyzing window capture…');
      if (message.previewMeta) updatePreviewMeta(message.previewMeta);
      return false;

    case 'CAPTURE_RESULT':
      showResult(message.result || {}, {
        previewDataUrl: message.previewDataUrl || '',
        previewMeta: message.previewMeta || null,
      });
      return false;

    default:
      return false;
  }
});

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  if (changes.settings?.newValue) {
    applyTheme(changes.settings.newValue.theme);
    els.inpagePopupToggle.checked = changes.settings.newValue.showInPagePopup !== false;
    if (Number.isFinite(Number(changes.settings.newValue.captureQuality))) {
      state.captureQuality = Math.max(
        0.7,
        Math.min(0.98, Number(changes.settings.newValue.captureQuality) / 100)
      );
    }
  }
  if (changes.providers || changes.providerOrder) {
    void loadInitialStatus();
  }
});

els.primaryBtn.addEventListener('click', () => void captureAndSolveFromStream());
els.switchSourceBtn.addEventListener('click', () => void startCapture());
els.stopCaptureBtn.addEventListener('click', () => stopStream());
els.scanTabBtn.addEventListener('click', () => void scanVisibleTabFallback());

els.togglePreviewBtn.addEventListener('click', () => {
  state.previewCollapsed = !state.previewCollapsed;
  els.previewBody.hidden = state.previewCollapsed;
  els.togglePreviewBtn.textContent = state.previewCollapsed ? 'Show' : 'Hide';
});

els.viewLiveBtn.addEventListener('click', () => {
  state.previewMode = 'live';
  refreshPreviewVisibility();
});

els.viewSnapBtn.addEventListener('click', () => {
  state.previewMode = 'snap';
  refreshPreviewVisibility();
});

els.copyBtn.addEventListener('click', async () => {
  if (!state.lastAnswerText) return;
  try {
    await navigator.clipboard.writeText(state.lastAnswerText);
    const prev = els.copyBtn.textContent;
    els.copyBtn.textContent = 'Copied!';
    setTimeout(() => {
      els.copyBtn.textContent = prev;
    }, 1200);
  } catch {
    els.copyBtn.textContent = 'Copy failed';
  }
});

els.retryBtn.addEventListener('click', () => {
  if (state.lastCaptureMethod === 'tab' && !hasLiveStream()) {
    void scanVisibleTabFallback();
  } else {
    void captureAndSolveFromStream();
  }
});

els.settingsBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'OPEN_SETTINGS' });
});

els.errorSettingsBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'OPEN_SETTINGS' });
});

els.inpagePopupToggle.addEventListener('change', async () => {
  await chrome.runtime.sendMessage({
    type: 'UPDATE_SETTINGS',
    settings: { showInPagePopup: Boolean(els.inpagePopupToggle.checked) },
  });
});

window.addEventListener('beforeunload', () => stopStream());

updateStreamUI();
void loadInitialStatus();
