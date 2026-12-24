/**
 * Multi-AI Instant Answer — Background Service Worker (Manifest V3).
 *
 * Full Window / Screen / Tab Capture + Multi-AI Failover Architecture:
 * - Coordinates live complete-window/screen/tab capture hosted in the persistent
 *   Side Panel or detached Capture Window (via getDisplayMedia).
 * - Falls back seamlessly to high-quality chrome.tabs.captureVisibleTab()
 *   when no live stream is active.
 * - Routes captured images across all enabled vision-capable providers in
 *   priority order with persistent cooldowns and automatic failover.
 * - Falls back to text providers if vision fails and extracted DOM text exists.
 * - Temporarily hides our own in-page floating popup before grabbing frames.
 * - Never stores screenshots, never logs base64 data, and never exposes API keys.
 */

import {
  DEFAULT_PROVIDER_ORDER,
  STORAGE_KEYS,
  createLogger,
  ensureDefaults,
  getSanitizedStatus,
  getStorage,
  setStorage,
} from '../utils/storage.js';
import { ERROR_CODES, ProviderError } from '../utils/error-handler.js';
import { getProvider, getProviderMetadataMap, listProviderIds } from '../providers/registry.js';

const log = createLogger('ServiceWorker');

export const STAGE_INFO = Object.freeze({
  stage: 6,
  label: 'Window Capture & Multi-AI Failover',
});

const WORKER_DEDUPE_WINDOW_MS = 1000;
const ALLOWED_STYLES = new Set(['short', 'detailed', 'step-by-step', 'bullet-points']);
const ALLOWED_THEMES = new Set(['system', 'light', 'dark']);

let lastAcceptedQuestion = { key: '', timestamp: 0, requestId: null };
let requestCounter = 0;

function nextRequestId() {
  requestCounter += 1;
  return `req_${Date.now()}_${requestCounter}`;
}

async function initialize(reason) {
  try {
    const initializedKeys = await ensureDefaults();
    if (initializedKeys.length > 0) {
      log.info(`Initialized storage (${reason}):`, initializedKeys.join(', '));
    } else {
      log.info(`Storage ready (${reason}).`);
    }
  } catch (error) {
    log.error(`Failed to initialize storage (${reason}):`, error);
  }
}

async function recordStats({ providerId, success, switched = false }) {
  try {
    const data = await getStorage([STORAGE_KEYS.STATS]);
    const stats = data[STORAGE_KEYS.STATS] || {
      totalRequests: 0,
      successfulRequests: 0,
      failedRequests: 0,
      failoverSwitches: 0,
      byProvider: {},
      lastRequestAt: null,
    };

    const nextByProvider = { ...(stats.byProvider || {}) };
    if (providerId) {
      const prev = nextByProvider[providerId] || { requests: 0, successes: 0, failures: 0 };
      nextByProvider[providerId] = {
        requests: prev.requests + 1,
        successes: prev.successes + (success ? 1 : 0),
        failures: prev.failures + (success ? 0 : 1),
      };
    }

    await setStorage({
      [STORAGE_KEYS.STATS]: {
        ...stats,
        totalRequests: (stats.totalRequests || 0) + 1,
        successfulRequests: (stats.successfulRequests || 0) + (success ? 1 : 0),
        failedRequests: (stats.failedRequests || 0) + (success ? 0 : 1),
        failoverSwitches: (stats.failoverSwitches || 0) + (switched ? 1 : 0),
        byProvider: nextByProvider,
        lastRequestAt: Date.now(),
      },
    });
  } catch (error) {
    log.warn('Failed to update stats:', error);
  }
}

const PROVIDER_LEVEL_ERRORS = new Set([
  ERROR_CODES.INVALID_API_KEY,
  ERROR_CODES.ACCESS_DENIED,
]);

function modelCooldownKey(providerId, model) {
  return `${providerId}::${model}`;
}

async function updateCooldown(key, cooldownMs) {
  if (!key) return;
  try {
    const data = await getStorage([STORAGE_KEYS.COOLDOWNS]);
    const cooldowns = { ...(data[STORAGE_KEYS.COOLDOWNS] || {}) };
    if (cooldownMs > 0) {
      cooldowns[key] = Date.now() + Math.min(cooldownMs, 15 * 60_000);
    } else if (key in cooldowns) {
      delete cooldowns[key];
    }
    await setStorage({ [STORAGE_KEYS.COOLDOWNS]: cooldowns });
  } catch (error) {
    log.warn('Failed to update cooldowns:', error);
  }
}

async function clearProviderCooldowns(providerId) {
  if (!providerId) return;
  try {
    const data = await getStorage([STORAGE_KEYS.COOLDOWNS]);
    const cooldowns = { ...(data[STORAGE_KEYS.COOLDOWNS] || {}) };
    const prefix = `${providerId}::`;
    let changed = false;
    if (providerId in cooldowns) {
      delete cooldowns[providerId];
      changed = true;
    }
    for (const k of Object.keys(cooldowns)) {
      if (k.startsWith(prefix)) {
        delete cooldowns[k];
        changed = true;
      }
    }
    if (changed) {
      await setStorage({ [STORAGE_KEYS.COOLDOWNS]: cooldowns });
    }
  } catch (error) {
    log.warn('Failed to clear provider cooldowns:', error);
  }
}

async function syncProviderCooldownIfExhausted(providerId, models) {
  if (!providerId || !Array.isArray(models) || models.length === 0) return;
  try {
    const data = await getStorage([STORAGE_KEYS.COOLDOWNS]);
    const cooldowns = { ...(data[STORAGE_KEYS.COOLDOWNS] || {}) };
    const now = Date.now();
    let minExpiry = Infinity;
    for (const model of models) {
      const until = cooldowns[modelCooldownKey(providerId, model)];
      if (typeof until !== 'number' || until <= now) {
        return; // At least one model for this provider is still ready.
      }
      if (until < minExpiry) minExpiry = until;
    }
    if (Number.isFinite(minExpiry)) {
      cooldowns[providerId] = minExpiry;
      await setStorage({ [STORAGE_KEYS.COOLDOWNS]: cooldowns });
    }
  } catch (error) {
    log.warn('Failed to sync provider cooldown:', error);
  }
}

function parseModelList(raw) {
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
}

function getModelFallbackChain(adapter, config, useVision) {
  const configured = useVision
    ? parseModelList(config.visionModel)
    : parseModelList(config.model);

  const metaFallbacks = useVision
    ? Array.isArray(adapter.meta.suggestedVisionModels) && adapter.meta.suggestedVisionModels.length > 0
      ? adapter.meta.suggestedVisionModels
      : [adapter.meta.visionModel || adapter.meta.defaultModel]
    : Array.isArray(adapter.meta.suggestedModels) && adapter.meta.suggestedModels.length > 0
      ? adapter.meta.suggestedModels
      : [adapter.meta.defaultModel];

  const models = [];
  const seen = new Set();
  for (const m of [...configured, ...metaFallbacks]) {
    const trimmed = typeof m === 'string' ? m.trim() : '';
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    models.push(trimmed);
  }
  return models;
}

function sanitizeOptions(rawOptions) {
  if (!Array.isArray(rawOptions)) return [];
  const cleaned = [];
  for (let i = 0; i < rawOptions.length && cleaned.length < 8; i += 1) {
    const item = rawOptions[i];
    const text = typeof item?.text === 'string' ? item.text.trim().slice(0, 240) : '';
    const label = typeof item?.label === 'string' ? item.label.trim().slice(0, 8) : '';
    if (!text) continue;
    cleaned.push({ label: label || String.fromCharCode(65 + cleaned.length), text });
  }
  return cleaned.length >= 2 ? cleaned : [];
}

function getEligibleProviders(providers, order, { requireVision = false } = {}) {
  const list = [];
  const seen = new Set();
  const fullOrder = [...order, ...DEFAULT_PROVIDER_ORDER];
  for (const id of fullOrder) {
    if (seen.has(id)) continue;
    seen.add(id);
    const config = providers[id];
    const adapter = getProvider(id);
    if (
      !adapter ||
      !config?.enabled ||
      typeof config.apiKey !== 'string' ||
      config.apiKey.trim().length === 0
    ) {
      continue;
    }
    if (requireVision && !adapter.meta.supportsVision) {
      continue;
    }
    list.push({ adapter, config });
  }
  return list;
}

function expandModelCandidates(eligible, { useVision = false, autoSwitch = true } = {}) {
  const candidates = [];
  for (const { adapter, config } of eligible) {
    const models = getModelFallbackChain(adapter, config, useVision);
    for (const model of models) {
      candidates.push({
        adapter,
        config,
        providerId: adapter.meta.id,
        model,
        providerModels: models,
        cooldownKey: modelCooldownKey(adapter.meta.id, model),
      });
      if (!autoSwitch) break;
    }
    if (!autoSwitch) break;
  }
  return candidates;
}

function orderCandidatesByCooldown(candidates, cooldowns = {}, autoSwitch = true) {
  if (!autoSwitch || candidates.length <= 1) return candidates;
  const now = Date.now();
  const ready = [];
  const cooling = [];

  for (const entry of candidates) {
    const providerUntil = typeof cooldowns[entry.providerId] === 'number'
      ? cooldowns[entry.providerId]
      : 0;
    const modelUntil = typeof cooldowns[entry.cooldownKey] === 'number'
      ? cooldowns[entry.cooldownKey]
      : 0;
    const until = Math.max(providerUntil, modelUntil);

    if (until > now) {
      cooling.push({ entry, until });
    } else {
      ready.push(entry);
    }
  }

  cooling.sort((a, b) => a.until - b.until);

  if (ready.length > 0) {
    return [...ready, ...cooling.map((item) => item.entry)];
  }

  // Every model on every provider is cooling — try the soonest expiring one first.
  return cooling.map((item) => item.entry);
}

async function sendTabMessageSafe(tabId, message) {
  if (!tabId || typeof chrome?.tabs?.sendMessage !== 'function') {
    return null;
  }
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch {
    return null;
  }
}

async function sendExtensionMessageSafe(message) {
  if (typeof chrome?.runtime?.sendMessage !== 'function') {
    return null;
  }
  try {
    return await chrome.runtime.sendMessage(message);
  } catch {
    return null;
  }
}

async function grabLiveStreamFrame() {
  const res = await sendExtensionMessageSafe({ type: 'GRAB_STREAM_FRAME' });
  if (res?.ok && typeof res.dataUrl === 'string' && res.dataUrl.startsWith('data:image/')) {
    return {
      dataUrl: res.dataUrl,
      sourceLabel: res.sourceLabel || 'window',
      width: res.width || 0,
      height: res.height || 0,
      captureMethod: 'stream',
    };
  }
  return null;
}

async function captureVisibleScreen(tab, settings = {}) {
  if (typeof chrome?.tabs?.captureVisibleTab !== 'function') {
    return null;
  }
  try {
    const windowId = typeof tab?.windowId === 'number' ? tab.windowId : null;
    const rawQuality = Number(settings.captureQuality);
    const quality = Number.isFinite(rawQuality) ? Math.max(70, Math.min(98, Math.round(rawQuality))) : 92;
    const dataUrl = await chrome.tabs.captureVisibleTab(windowId, {
      format: 'jpeg',
      quality,
    });
    if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/')) {
      return {
        dataUrl,
        sourceLabel: 'visible tab',
        width: 0,
        height: 0,
        captureMethod: 'tab',
      };
    }
    return null;
  } catch (error) {
    // Expected when activeTab isn't currently granted or on restricted pages (chrome://, etc.).
    log.warn('Visible tab capture unavailable:', error?.message || error);
    return null;
  }
}

async function getActiveTabSafe() {
  if (typeof chrome?.tabs?.query !== 'function') return null;
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.id) return tab;
    const [fallback] = await chrome.tabs.query({ active: true, currentWindow: true });
    return fallback ?? null;
  } catch {
    return null;
  }
}

async function generateWithProviders({
  question = '',
  options = [],
  imageDataUrl = null,
  sourceLabel = '',
  requestId,
}) {
  await ensureDefaults();
  const data = await getStorage([
    STORAGE_KEYS.SETTINGS,
    STORAGE_KEYS.PROVIDERS,
    STORAGE_KEYS.PROVIDER_ORDER,
    STORAGE_KEYS.COOLDOWNS,
  ]);
  const settings = data[STORAGE_KEYS.SETTINGS] || {};
  const providers = data[STORAGE_KEYS.PROVIDERS] || {};
  const order = Array.isArray(data[STORAGE_KEYS.PROVIDER_ORDER])
    ? data[STORAGE_KEYS.PROVIDER_ORDER]
    : [...DEFAULT_PROVIDER_ORDER];
  const cooldowns = data[STORAGE_KEYS.COOLDOWNS] || {};
  const autoSwitch = settings.autoSwitch !== false;

  const useVision = Boolean(imageDataUrl);
  const eligible = getEligibleProviders(providers, order, { requireVision: useVision });

  if (eligible.length === 0) {
    // If vision was requested with no vision-capable provider configured, check if text fallback exists.
    if (useVision && question.trim()) {
      return generateWithProviders({ question, options, imageDataUrl: null, requestId });
    }
    return {
      ok: true,
      accepted: true,
      providerConfigured: false,
      mode: useVision ? 'vision' : 'text',
      requestId,
      stage: STAGE_INFO.stage,
      message: useVision
        ? 'No vision-capable AI provider is enabled. Open Settings to enable Google Gemini, Groq, or OpenRouter.'
        : 'No AI provider is configured yet. Open Settings to add an API key and enable a provider.',
    };
  }

  const rawCandidates = expandModelCandidates(eligible, { useVision, autoSwitch });
  const candidates = orderCandidatesByCooldown(rawCandidates, cooldowns, autoSwitch);
  const failedAttempts = [];
  const failedProviderIds = new Set();
  let lastError = null;
  let lastAdapter = null;
  let lastModel = '';

  for (let i = 0; i < candidates.length; i += 1) {
    const { adapter, config, providerId, model: resolvedModel, providerModels, cooldownKey } =
      candidates[i];

    // If an earlier model on this same provider failed with an auth/key error, skip all its models.
    if (failedProviderIds.has(providerId)) {
      continue;
    }

    lastAdapter = adapter;
    lastModel = resolvedModel;

    try {
      const result = await adapter.generateAnswer({
        question,
        options,
        imageDataUrl,
        sourceLabel,
        apiKey: config.apiKey,
        model: resolvedModel,
        style: settings.answerStyle || 'short',
        maxTokens: settings.maxResponseTokens || 2048,
        timeoutMs: settings.requestTimeoutMs || 30_000,
      });

      await updateCooldown(cooldownKey, 0);
      await updateCooldown(providerId, 0);
      await recordStats({
        providerId: result.providerId,
        success: true,
        switched: failedAttempts.length > 0,
      });

      return {
        ok: true,
        accepted: true,
        providerConfigured: true,
        mode: useVision ? 'vision' : 'text',
        sourceLabel: sourceLabel || '',
        requestId,
        stage: STAGE_INFO.stage,
        providerId: result.providerId,
        providerLabel: result.providerLabel,
        model: result.model,
        answer: result.answer,
        switchedFrom: failedAttempts.length > 0 ? failedAttempts.join(', ') : '',
      };
    } catch (error) {
      const normalized =
        error instanceof ProviderError
          ? error
          : new ProviderError({
              providerId,
              code: ERROR_CODES.UNKNOWN_ERROR,
              message: `Failed to generate an answer from ${adapter.meta.name} (${resolvedModel}).`,
              shouldSwitchProvider: true,
              cooldownMs: 15_000,
            });

      lastError = normalized;
      await recordStats({ providerId, success: false });

      if (PROVIDER_LEVEL_ERRORS.has(normalized.code)) {
        failedProviderIds.add(providerId);
        if (normalized.cooldownMs > 0) {
          await updateCooldown(providerId, normalized.cooldownMs);
        }
      } else if (normalized.cooldownMs > 0) {
        await updateCooldown(cooldownKey, normalized.cooldownMs);
        await syncProviderCooldownIfExhausted(providerId, providerModels);
      }

      const hasMoreCandidates = candidates
        .slice(i + 1)
        .some((c) => !failedProviderIds.has(c.providerId));

      log.warn('Model/Provider error:', {
        requestId,
        providerId: normalized.providerId,
        model: resolvedModel,
        code: normalized.code,
        status: normalized.status,
        mode: useVision ? 'vision' : 'text',
        willSwitch: Boolean(autoSwitch && normalized.shouldSwitchProvider && hasMoreCandidates),
      });

      if (autoSwitch && normalized.shouldSwitchProvider && hasMoreCandidates) {
        failedAttempts.push(`${adapter.meta.name} (${resolvedModel})`);
        continue;
      }
      break;
    }
  }

  // If all vision models/providers failed and we have extracted DOM text, try text-only fallback.
  if (useVision && autoSwitch && question.trim()) {
    const textOnly = getEligibleProviders(providers, order, { requireVision: false }).filter(
      (entry) => !entry.adapter.meta.supportsVision
    );
    if (textOnly.length > 0) {
      const fallbackResult = await generateWithProviders({
        question,
        options,
        imageDataUrl: null,
        requestId,
      });
      if (fallbackResult.ok && fallbackResult.answer) {
        const lastLabel = lastAdapter ? `${lastAdapter.meta.name} (${lastModel})` : '';
        return {
          ...fallbackResult,
          switchedFrom: [...failedAttempts, ...(lastLabel ? [lastLabel] : [])].join(', '),
        };
      }
    }
  }

  return {
    ok: false,
    accepted: true,
    providerConfigured: true,
    mode: useVision ? 'vision' : 'text',
    sourceLabel: sourceLabel || '',
    requestId,
    providerId: lastAdapter?.meta.id || 'unknown',
    providerLabel: lastAdapter?.meta.name || 'AI Provider',
    model: lastModel,
    errorCode: lastError?.code || ERROR_CODES.UNKNOWN_ERROR,
    error: lastError?.message || 'All configured AI providers failed to respond.',
  };
}

function estimateDataUrlBytes(dataUrl) {
  if (typeof dataUrl !== 'string') return 0;
  const idx = dataUrl.indexOf(',');
  if (idx === -1) return 0;
  return Math.round(((dataUrl.length - idx - 1) * 3) / 4);
}

async function analyzeCapturedFrame({
  capture,
  tab = null,
  questionHint = '',
  options = [],
  source = 'window-capture',
  showInPage = true,
  requestId = nextRequestId(),
}) {
  const settingsData = await getStorage([STORAGE_KEYS.SETTINGS]);
  const settings = settingsData[STORAGE_KEYS.SETTINGS] || {};
  const allowInPage = Boolean(showInPage && tab?.id && settings.showInPagePopup !== false);

  const previewMeta = capture
    ? {
        sourceLabel: capture.sourceLabel || 'window',
        captureMethod: capture.captureMethod || 'stream',
        width: capture.width || 0,
        height: capture.height || 0,
        bytes: estimateDataUrlBytes(capture.dataUrl),
      }
    : null;

  const loadingPayload = {
    question: questionHint || `Analyzing ${capture?.sourceLabel || 'window'}…`,
    options,
    mode: capture ? 'vision' : 'text',
    previewMeta,
    requestId,
  };

  await sendExtensionMessageSafe({ type: 'CAPTURE_LOADING', ...loadingPayload });

  if (allowInPage) {
    await sendTabMessageSafe(tab.id, {
      type: 'SHOW_VISION_LOADING',
      question: loadingPayload.question,
      options,
      mode: loadingPayload.mode,
      theme: null,
    });
  }

  const result = await generateWithProviders({
    question: questionHint,
    options,
    imageDataUrl: capture?.dataUrl || null,
    sourceLabel: capture?.sourceLabel || '',
    requestId,
  });

  log.info('Capture analysis completed', {
    requestId,
    source,
    ok: result.ok,
    mode: result.mode,
    captureMethod: capture?.captureMethod || 'none',
    sourceLabel: capture?.sourceLabel || '',
    switchedFrom: result.switchedFrom || '',
    hasHint: Boolean(questionHint),
    optionCount: options.length,
    tabId: tab?.id ?? null,
  });

  // Never keep raw base64 in storage; only pass ephemeral thumbnail directly to open UI panel.
  await sendExtensionMessageSafe({
    type: 'CAPTURE_RESULT',
    requestId,
    question: questionHint || 'Window capture',
    options,
    previewMeta,
    previewDataUrl: capture?.dataUrl || '',
    result,
  });

  if (allowInPage) {
    await sendTabMessageSafe(tab.id, {
      type: 'SHOW_VISION_RESULT',
      question: questionHint || 'Window capture',
      options,
      result,
    });
  }

  return {
    ok: Boolean(result.ok),
    providerConfigured: result.providerConfigured !== false,
    message: result.message || '',
    mode: result.mode,
    requestId,
    answer: result.answer,
    providerId: result.providerId,
    providerLabel: result.providerLabel,
    model: result.model,
    switchedFrom: result.switchedFrom || '',
    error: result.error,
    errorCode: result.errorCode,
    captureMethod: capture?.captureMethod || 'none',
    sourceLabel: capture?.sourceLabel || '',
    previewMeta,
  };
}

export async function runScreenVisionScan(
  tab,
  { source = 'screen-scan', preferredCapture = 'auto', showInPage = true } = {}
) {
  const requestId = nextRequestId();
  const targetTab = tab?.id ? tab : await getActiveTabSafe();

  const settingsData = await getStorage([STORAGE_KEYS.SETTINGS]);
  const settings = settingsData[STORAGE_KEYS.SETTINGS] || {};

  // Hide our in-page popup briefly and grab any optional selected text hint.
  let hintQuestion = '';
  let hintOptions = [];
  if (targetTab?.id) {
    const prep = await sendTabMessageSafe(targetTab.id, { type: 'HIDE_FOR_CAPTURE' });
    hintQuestion = typeof prep?.question === 'string' ? prep.question.trim() : '';
    hintOptions = sanitizeOptions(prep?.options);
    // Allow Chrome to repaint without the popup overlay before grabbing the frame.
    await new Promise((resolve) => setTimeout(resolve, 80));
  }

  let capture = null;

  // Priority 1: Live Window / Screen / Tab MediaStream hosted in Side Panel or Capture Window.
  if (preferredCapture !== 'tab') {
    capture = await grabLiveStreamFrame();
  }

  // Priority 2: High-quality visible tab capture fallback.
  if (!capture && targetTab?.id && preferredCapture !== 'stream') {
    capture = await captureVisibleScreen(targetTab, settings);
  }

  if (!capture && !hintQuestion) {
    const errorMsg =
      preferredCapture === 'stream'
        ? 'No active window capture stream. Click "Start Window Capture" and choose Entire Screen, a Chrome Window, or a Tab.'
        : 'Could not capture this window or page. Open the Window Capture Panel and click "Start Window Capture" to share any Chrome window, screen, PDF, or restricted tab.';

    const failResult = {
      ok: false,
      mode: 'vision',
      providerLabel: 'Window capture',
      error: errorMsg,
      errorCode: 'CAPTURE_FAILED',
    };

    await sendExtensionMessageSafe({
      type: 'CAPTURE_RESULT',
      requestId,
      question: 'Window capture',
      result: failResult,
    });

    if (targetTab?.id && showInPage) {
      await sendTabMessageSafe(targetTab.id, {
        type: 'SHOW_VISION_RESULT',
        result: failResult,
        question: 'Window capture',
      });
    }
    return { ok: false, error: 'CAPTURE_FAILED', message: errorMsg };
  }

  return analyzeCapturedFrame({
    capture,
    tab: targetTab,
    questionHint: hintQuestion,
    options: hintOptions,
    source,
    showInPage,
    requestId,
  });
}

export async function handleMessage(message, sender) {
  if (!message || typeof message.type !== 'string') {
    return { ok: false, error: 'INVALID_MESSAGE' };
  }

  switch (message.type) {
    case 'PING': {
      await ensureDefaults();
      const manifest = chrome.runtime.getManifest();
      return {
        ok: true,
        stage: STAGE_INFO.stage,
        stageLabel: STAGE_INFO.label,
        version: manifest.version,
        timestamp: Date.now(),
        fromTabId: sender?.tab?.id ?? null,
      };
    }

    case 'GET_STATUS': {
      const manifest = chrome.runtime.getManifest();
      const status = await getSanitizedStatus();
      return {
        ok: true,
        stage: STAGE_INFO.stage,
        stageLabel: STAGE_INFO.label,
        version: manifest.version,
        providerMeta: getProviderMetadataMap(),
        ...status,
      };
    }

    case 'HIDE_ACTIVE_POPUP': {
      const targetTab = sender?.tab?.id ? sender.tab : await getActiveTabSafe();
      if (targetTab?.id) {
        const prep = await sendTabMessageSafe(targetTab.id, { type: 'HIDE_FOR_CAPTURE' });
        await new Promise((resolve) => setTimeout(resolve, 80));
        return {
          ok: true,
          question: typeof prep?.question === 'string' ? prep.question.trim() : '',
          options: sanitizeOptions(prep?.options),
        };
      }
      return { ok: true, question: '', options: [] };
    }

    case 'OPEN_SIDE_PANEL': {
      if (typeof chrome?.sidePanel?.open === 'function') {
        try {
          const targetTab = sender?.tab?.id ? sender.tab : await getActiveTabSafe();
          const windowId = targetTab?.windowId ?? sender?.tab?.windowId;
          if (typeof windowId === 'number') {
            await chrome.sidePanel.open({ windowId });
            return { ok: true };
          }
        } catch (error) {
          log.warn('Could not open side panel directly:', error?.message || error);
        }
      }
      return { ok: false, error: 'SIDE_PANEL_UNAVAILABLE' };
    }

    case 'SCAN_SCREEN':
    case 'CAPTURE_AND_SOLVE': {
      let targetTab = sender?.tab ?? null;
      if (!targetTab?.id) {
        targetTab = await getActiveTabSafe();
      }
      return runScreenVisionScan(targetTab, {
        source: message.source || 'scan-button',
        preferredCapture: message.preferredCapture || 'auto',
        showInPage: message.showInPage !== false,
      });
    }

    case 'ANALYZE_FRAME': {
      const dataUrl = typeof message.dataUrl === 'string' ? message.dataUrl : '';
      if (!dataUrl.startsWith('data:image/')) {
        return { ok: false, error: 'INVALID_IMAGE_DATA' };
      }
      const targetTab = await getActiveTabSafe();
      const capture = {
        dataUrl,
        sourceLabel: typeof message.sourceLabel === 'string' ? message.sourceLabel.slice(0, 40) : 'window',
        width: Number(message.width) || 0,
        height: Number(message.height) || 0,
        captureMethod: 'stream',
      };
      return analyzeCapturedFrame({
        capture,
        tab: targetTab,
        questionHint: typeof message.questionHint === 'string' ? message.questionHint.trim() : '',
        options: sanitizeOptions(message.options),
        source: message.source || 'sidepanel-capture',
        showInPage: message.showInPage !== false,
      });
    }

    case 'QUESTION_DETECTED': {
      const rawQuestion = typeof message.question === 'string' ? message.question.trim() : '';
      if (!rawQuestion) {
        return { ok: false, accepted: false, error: 'EMPTY_QUESTION' };
      }

      const options = sanitizeOptions(message.options);
      const forceRegenerate = Boolean(message.forceRegenerate);
      const now = Date.now();
      const dedupeKey = `${sender?.tab?.id ?? 'unknown'}::${rawQuestion.toLowerCase()}::${options.length}`;

      if (
        !forceRegenerate &&
        dedupeKey === lastAcceptedQuestion.key &&
        now - lastAcceptedQuestion.timestamp < WORKER_DEDUPE_WINDOW_MS
      ) {
        return {
          ok: true,
          accepted: false,
          duplicate: true,
          requestId: lastAcceptedQuestion.requestId,
        };
      }

      const requestId = nextRequestId();
      lastAcceptedQuestion = { key: dedupeKey, timestamp: now, requestId };

      // Check whether Screen Vision is enabled and whether a live stream or activeTab capture is available.
      const settingsData = await getStorage([STORAGE_KEYS.SETTINGS]);
      const settings = settingsData[STORAGE_KEYS.SETTINGS] || {};
      const visionEnabled = settings.screenVisionEnabled !== false;
      let capture = null;
      if (visionEnabled) {
        if (sender?.tab) {
          capture = await captureVisibleScreen(sender.tab, settings);
        }
      }

      log.info('Question received', {
        requestId,
        source: message.source || 'unknown',
        length: rawQuestion.length,
        expanded: Boolean(message.expanded),
        optionCount: options.length,
        mode: capture ? 'vision' : 'text',
        regenerate: forceRegenerate,
        tabId: sender?.tab?.id ?? null,
      });

      return generateWithProviders({
        question: rawQuestion,
        options,
        imageDataUrl: capture?.dataUrl || null,
        sourceLabel: capture?.sourceLabel || '',
        requestId,
      });
    }

    case 'UPDATE_SETTINGS': {
      await ensureDefaults();
      const data = await getStorage([STORAGE_KEYS.SETTINGS]);
      const current = { ...(data[STORAGE_KEYS.SETTINGS] || {}) };
      const patch = message.settings || {};

      if (typeof patch.enabled === 'boolean') current.enabled = patch.enabled;
      if (typeof patch.doubleClickEnabled === 'boolean') {
        current.doubleClickEnabled = patch.doubleClickEnabled;
      }
      if (typeof patch.screenVisionEnabled === 'boolean') {
        current.screenVisionEnabled = patch.screenVisionEnabled;
      }
      if (typeof patch.showInPagePopup === 'boolean') {
        current.showInPagePopup = patch.showInPagePopup;
      }
      if (typeof patch.autoSwitch === 'boolean') current.autoSwitch = patch.autoSwitch;
      if (ALLOWED_STYLES.has(patch.answerStyle)) current.answerStyle = patch.answerStyle;
      if (ALLOWED_THEMES.has(patch.theme)) current.theme = patch.theme;
      if (Number.isFinite(Number(patch.captureQuality))) {
        current.captureQuality = Math.max(70, Math.min(98, Math.round(Number(patch.captureQuality))));
      }
      if (Number.isFinite(Number(patch.maxResponseTokens))) {
        current.maxResponseTokens = Math.max(
          256,
          Math.min(8192, Math.round(Number(patch.maxResponseTokens)))
        );
      }

      await setStorage({ [STORAGE_KEYS.SETTINGS]: current });
      return { ok: true, settings: current };
    }

    case 'SAVE_PROVIDER_ORDER': {
      const validIds = new Set(listProviderIds());
      const incoming = Array.isArray(message.order) ? message.order : [];
      const cleaned = [];
      for (const id of incoming) {
        if (validIds.has(id) && !cleaned.includes(id)) {
          cleaned.push(id);
        }
      }
      for (const id of DEFAULT_PROVIDER_ORDER) {
        if (validIds.has(id) && !cleaned.includes(id)) {
          cleaned.push(id);
        }
      }
      await setStorage({ [STORAGE_KEYS.PROVIDER_ORDER]: cleaned });
      const status = await getSanitizedStatus();
      return { ok: true, providerOrder: status.providerOrder, providers: status.providers };
    }

    case 'CLEAR_COOLDOWNS': {
      await setStorage({ [STORAGE_KEYS.COOLDOWNS]: {} });
      const status = await getSanitizedStatus();
      return { ok: true, providers: status.providers };
    }

    case 'SAVE_PROVIDER_CONFIG': {
      const providerId = message.providerId;
      const adapter = getProvider(providerId);
      if (!adapter) {
        return { ok: false, error: `UNSUPPORTED_PROVIDER:${providerId}` };
      }

      await ensureDefaults();
      const data = await getStorage([STORAGE_KEYS.PROVIDERS]);
      const providers = { ...(data[STORAGE_KEYS.PROVIDERS] || {}) };
      const current = providers[providerId] || {
        id: adapter.meta.id,
        name: adapter.meta.name,
        enabled: false,
        apiKey: '',
        model: adapter.meta.defaultModel,
        visionModel: adapter.meta.visionModel || '',
      };

      const nextApiKey =
        message.clearApiKey === true
          ? ''
          : typeof message.apiKey === 'string' && message.apiKey.trim().length > 0
            ? message.apiKey.trim()
            : current.apiKey;

      const nextModel =
        typeof message.model === 'string' && message.model.trim().length > 0
          ? message.model.trim()
          : current.model || adapter.meta.defaultModel;

      const nextVisionModel =
        typeof message.visionModel === 'string'
          ? message.visionModel.trim()
          : current.visionModel ?? adapter.meta.visionModel ?? '';

      providers[providerId] = {
        ...current,
        id: adapter.meta.id,
        name: adapter.meta.name,
        enabled: Boolean(message.enabled),
        apiKey: nextApiKey,
        model: nextModel,
        visionModel: nextVisionModel,
      };

      await setStorage({ [STORAGE_KEYS.PROVIDERS]: providers });
      // Clear provider & per-model cooldowns when user updates key/model config.
      await clearProviderCooldowns(providerId);
      const status = await getSanitizedStatus();
      return { ok: true, providers: status.providers };
    }

    case 'TEST_PROVIDER': {
      const providerId = message.providerId;
      const adapter = getProvider(providerId);
      if (!adapter) {
        return { ok: false, error: `UNSUPPORTED_PROVIDER:${providerId}` };
      }

      await ensureDefaults();
      const data = await getStorage([STORAGE_KEYS.SETTINGS, STORAGE_KEYS.PROVIDERS]);
      const storedConfig = data[STORAGE_KEYS.PROVIDERS]?.[providerId];
      const apiKey =
        typeof message.apiKey === 'string' && message.apiKey.trim().length > 0
          ? message.apiKey.trim()
          : storedConfig?.apiKey;
      const rawModel =
        typeof message.model === 'string' && message.model.trim().length > 0
          ? message.model.trim()
          : storedConfig?.model || adapter.meta.defaultModel;
      const model = parseModelList(rawModel)[0] || adapter.meta.defaultModel;

      try {
        return await adapter.testConnection({
          apiKey,
          model,
          timeoutMs: data[STORAGE_KEYS.SETTINGS]?.requestTimeoutMs || 15_000,
        });
      } catch (error) {
        const normalized =
          error instanceof ProviderError
            ? error
            : new ProviderError({
                providerId: adapter.meta.id,
                code: ERROR_CODES.UNKNOWN_ERROR,
                message: `Connection test failed for ${adapter.meta.name}.`,
              });
        return {
          ok: false,
          providerId: adapter.meta.id,
          errorCode: normalized.code,
          error: normalized.message,
        };
      }
    }

    case 'OPEN_SETTINGS': {
      await chrome.runtime.openOptionsPage();
      return { ok: true };
    }

    default:
      return { ok: false, error: `UNKNOWN_MESSAGE_TYPE:${message.type}` };
  }
}

async function handleCommand(command) {
  if (command !== 'trigger-question') {
    return;
  }

  try {
    const activeTab = await getActiveTabSafe();
    await runScreenVisionScan(activeTab, { source: 'keyboard-shortcut' });
  } catch (error) {
    log.warn('Could not scan window:', error);
  }
}

chrome.runtime.onInstalled.addListener((details) => {
  void initialize(`onInstalled:${details?.reason ?? 'unknown'}`);
});

chrome.runtime.onStartup.addListener(() => {
  void initialize('onStartup');
});

chrome.commands.onCommand.addListener((command) => {
  void handleCommand(command);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Ignore messages intended exclusively for the Side Panel / Capture Window hosts.
  if (
    message?.type === 'GRAB_STREAM_FRAME' ||
    message?.type === 'GET_CAPTURE_STATUS' ||
    message?.type === 'CAPTURE_LOADING' ||
    message?.type === 'CAPTURE_RESULT'
  ) {
    return false;
  }

  handleMessage(message, sender)
    .then((response) => sendResponse(response))
    .catch((error) => {
      log.error('Message handler error:', error);
      sendResponse({ ok: false, error: 'INTERNAL_ERROR' });
    });
  return true;
});
