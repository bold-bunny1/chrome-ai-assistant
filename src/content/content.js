/**
 * Multi-AI Instant Answer — Content Script (Manifest V3).
 *
 * Stage 3 responsibilities:
 * - Guard against duplicate script injection on the same document.
 * - Sync non-sensitive settings (enabled, doubleClickEnabled, minSelectionLength,
 *   theme, debugMode) from chrome.storage.local (never reads API keys).
 * - Detect double-click events (including dynamically rendered DOM) and keyboard shortcuts.
 * - Extract complete questions via MultiAIQuestionDetector and prevent duplicate triggers.
 * - Open the isolated Shadow DOM popup (MultiAIAnswerPopup) cleanly in-page.
 * - Forward detected questions to the background service worker.
 */

(() => {
  const GUARD_KEY = '__MULTI_AI_INSTANT_ANSWER_LOADED__';
  if (globalThis[GUARD_KEY]) {
    return;
  }
  globalThis[GUARD_KEY] = true;

  const detector = globalThis.MultiAIQuestionDetector;
  const popup = globalThis.MultiAIAnswerPopup;

  if (!detector) {
    console.warn('[Multi-AI:Content] Question detector module missing.');
    return;
  }

  const triggerGuard = detector.createTriggerGuard();
  const state = {
    enabled: true,
    doubleClickEnabled: true,
    minSelectionLength: detector.DEFAULT_MIN_LENGTH,
    theme: 'system',
    debugMode: false,
  };

  let lastRequest = null;
  let lastMode = 'text';

  function debugLog(...args) {
    if (state.debugMode) {
      console.info('[Multi-AI:Content]', ...args);
    }
  }

  function applySettings(settings) {
    if (!settings || typeof settings !== 'object') return;
    if (typeof settings.enabled === 'boolean') {
      state.enabled = settings.enabled;
    }
    if (typeof settings.doubleClickEnabled === 'boolean') {
      state.doubleClickEnabled = settings.doubleClickEnabled;
    }
    if (typeof settings.minSelectionLength === 'number' && Number.isFinite(settings.minSelectionLength)) {
      state.minSelectionLength = Math.max(3, Math.round(settings.minSelectionLength));
    }
    if (settings.theme === 'light' || settings.theme === 'dark' || settings.theme === 'system') {
      state.theme = settings.theme;
      popup?.setTheme(state.theme);
    }
    if (typeof settings.debugMode === 'boolean') {
      state.debugMode = settings.debugMode;
    }
  }

  async function loadSettings() {
    try {
      if (!chrome?.storage?.local) return;
      const result = await chrome.storage.local.get('settings');
      applySettings(result?.settings);
    } catch (error) {
      debugLog('Could not load settings:', error?.message || error);
    }
  }

  function getSelectionAnchorRect(selection) {
    try {
      if (!selection || selection.rangeCount === 0) return null;
      const range = selection.getRangeAt(0);
      const rect = range?.getBoundingClientRect?.();
      if (!rect) return null;
      return {
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        width: rect.width,
        height: rect.height,
      };
    } catch {
      return null;
    }
  }

  function dispatchDetectedEvent(payload) {
    if (typeof globalThis.CustomEvent === 'function' && typeof globalThis.document?.dispatchEvent === 'function') {
      globalThis.document.dispatchEvent(
        new globalThis.CustomEvent('multi-ai:question-detected', {
          detail: payload,
        })
      );
    }
  }

  async function sendQuestionToWorker(payload, { forceRegenerate = false } = {}) {
    lastRequest = payload;
    lastMode = 'text';

    popup?.showLoading({
      question: payload.question,
      options: payload.options || [],
      providerLabel: forceRegenerate ? 'Regenerating…' : 'Generating…',
      anchorRect: payload.anchorRect ?? null,
      theme: state.theme,
      caption: forceRegenerate ? 'Regenerating answer…' : 'Generating answer…',
    });

    try {
      const response = await chrome.runtime.sendMessage({
        type: 'QUESTION_DETECTED',
        question: payload.question,
        options: payload.options || [],
        isMultipleChoice: Boolean(payload.isMultipleChoice),
        selectedText: payload.selectedText,
        source: payload.source,
        expanded: payload.expanded,
        truncated: payload.truncated,
        isQuestionMark: payload.isQuestionMark,
        pageUrl: payload.pageUrl,
        pageTitle: payload.pageTitle,
        timestamp: payload.timestamp,
        forceRegenerate,
      });

      if (response?.duplicate) {
        return { ok: true, handled: false, reason: 'DUPLICATE_TRIGGER', requestId: response.requestId ?? null };
      }

      if (!response?.ok) {
        popup?.showError({
          message: response?.error || 'Could not generate an answer right now.',
          providerLabel: response?.providerLabel || 'Connection issue',
          model: response?.model || '',
          mode: response?.mode || 'text',
          showSettingsButton:
            response?.errorCode === 'INVALID_API_KEY' ||
            response?.errorCode === 'ACCESS_DENIED' ||
            response?.errorCode === 'INVALID_MODEL',
          canRegenerate: true,
        });
        return {
          ok: false,
          handled: false,
          reason: response?.errorCode || response?.error || 'WORKER_ERROR',
        };
      }

      lastMode = response.mode || 'text';

      if (!response.providerConfigured) {
        popup?.showError({
          message:
            response.message ||
            'No AI provider is configured yet. Open Settings to add an API key and enable a provider.',
          providerLabel: 'Setup required',
          mode: lastMode,
          neutral: true,
          showSettingsButton: true,
          canRegenerate: true,
        });
      } else {
        popup?.showAnswer({
          answer: response.answer,
          providerLabel: response.providerLabel || 'AI Provider',
          model: response.model || '',
          switchedFrom: response.switchedFrom || '',
          mode: lastMode,
        });
      }

      return {
        ok: true,
        handled: Boolean(response.accepted),
        question: payload.question,
        source: payload.source,
        expanded: payload.expanded,
        requestId: response.requestId ?? null,
      };
    } catch (error) {
      debugLog('Failed to send question to service worker:', error?.message || error);
      popup?.showError({
        message: 'Extension service worker is unavailable. Try refreshing the page.',
        providerLabel: 'Offline',
      });
      return {
        ok: false,
        handled: false,
        reason: 'SERVICE_WORKER_UNAVAILABLE',
      };
    }
  }

  async function processQuestionTrigger(source, eventTarget = null) {
    if (!state.enabled) {
      return { ok: true, handled: false, reason: 'EXTENSION_DISABLED' };
    }

    if (source === 'double-click' && !state.doubleClickEnabled) {
      return { ok: true, handled: false, reason: 'DOUBLE_CLICK_DISABLED' };
    }

    const selection = globalThis.getSelection?.() ?? null;
    const anchorRect = getSelectionAnchorRect(selection);

    const extracted = detector.extractQuestion({
      source,
      selection,
      eventTarget,
      minLength: state.minSelectionLength,
    });

    if (!extracted.valid) {
      debugLog(`Ignored ${source}:`, extracted.reason);
      return { ok: true, handled: false, reason: extracted.reason };
    }

    if (!triggerGuard.shouldAllow(extracted.text, source)) {
      debugLog(`Suppressed duplicate ${source} trigger.`);
      return { ok: true, handled: false, reason: 'DUPLICATE_TRIGGER' };
    }

    const payload = {
      type: 'QUESTION_DETECTED',
      question: extracted.text,
      options: extracted.options || [],
      isMultipleChoice: Boolean(extracted.isMultipleChoice),
      selectedText: extracted.selectedText,
      source: extracted.source,
      expanded: extracted.expanded,
      truncated: extracted.truncated,
      isQuestionMark: extracted.isQuestionMark,
      pageUrl: globalThis.location?.origin ? `${globalThis.location.origin}${globalThis.location.pathname}` : '',
      pageTitle: globalThis.document?.title ?? '',
      timestamp: Date.now(),
      anchorRect,
    };

    debugLog('Question detected:', {
      source: payload.source,
      length: payload.question.length,
      expanded: payload.expanded,
      truncated: payload.truncated,
      optionCount: payload.options.length,
    });

    dispatchDetectedEvent(payload);
    return sendQuestionToWorker(payload);
  }

  function onDoubleClick(event) {
    if (!event || event.button !== 0 || event.detail !== 2) {
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
      return;
    }
    void processQuestionTrigger('double-click', event.target);
  }

  function onMessage(message, _sender, sendResponse) {
    if (!message || typeof message.type !== 'string') {
      return false;
    }

    switch (message.type) {
      case 'PING':
        sendResponse({
          ok: true,
          context: 'content-script',
          stage: 5,
          popupOpen: Boolean(popup?.isOpen?.()),
          url: globalThis.location?.origin ?? '',
        });
        return false;

      case 'HIDE_FOR_CAPTURE': {
        popup?.hideForCapture?.();
        const selection = globalThis.getSelection?.() ?? null;
        const extracted = detector.extractQuestion({
          source: 'keyboard-shortcut',
          selection,
          eventTarget: globalThis.document?.activeElement ?? null,
          minLength: state.minSelectionLength,
        });
        sendResponse({
          ok: true,
          question: extracted.valid ? extracted.text : '',
          options: extracted.valid ? extracted.options || [] : [],
        });
        return false;
      }

      case 'SHOW_VISION_LOADING': {
        popup?.restoreAfterCapture?.();
        lastMode = message.mode || 'vision';
        popup?.showLoading({
          question: message.question || 'Analyzing visible screen…',
          options: message.options || [],
          providerLabel: message.mode === 'vision' ? 'Scanning screen…' : 'Generating…',
          mode: lastMode,
          theme: state.theme,
        });
        sendResponse({ ok: true });
        return false;
      }

      case 'SHOW_VISION_RESULT': {
        popup?.restoreAfterCapture?.();
        const res = message.result || {};
        lastMode = res.mode || 'vision';

        if (!res.ok) {
          popup?.showError({
            message: res.error || 'Could not analyze the captured window.',
            providerLabel: res.providerLabel || 'Capture error',
            model: res.model || '',
            mode: lastMode,
            theme: state.theme,
            showSettingsButton:
              res.errorCode === 'INVALID_API_KEY' ||
              res.errorCode === 'ACCESS_DENIED' ||
              res.errorCode === 'INVALID_MODEL',
            canRegenerate: true,
          });
        } else if (!res.providerConfigured) {
          popup?.showError({
            message:
              res.message ||
              'No vision-capable AI provider is enabled. Open Settings to configure Gemini, Groq, or OpenRouter.',
            providerLabel: 'Setup required',
            mode: lastMode,
            theme: state.theme,
            neutral: true,
            showSettingsButton: true,
            canRegenerate: true,
          });
        } else {
          popup?.showAnswer({
            answer: res.answer,
            providerLabel: res.providerLabel || 'AI Vision',
            model: res.model || '',
            switchedFrom: res.switchedFrom || '',
            mode: lastMode,
            theme: state.theme,
            question: message.question || 'Window capture',
          });
        }
        sendResponse({ ok: true });
        return false;
      }

      case 'TRIGGER_QUESTION':
        processQuestionTrigger('keyboard-shortcut', globalThis.document?.activeElement ?? null)
          .then((result) => sendResponse(result))
          .catch(() => sendResponse({ ok: false, handled: false, reason: 'INTERNAL_ERROR' }));
        return true;

      default:
        return false;
    }
  }

  popup?.setHandlers({
    onRegenerate: () => {
      if (lastMode === 'vision') {
        chrome.runtime.sendMessage({ type: 'SCAN_SCREEN', source: 'popup-regenerate' }).catch((error) => {
          debugLog('Could not rescan screen:', error?.message || error);
        });
        return;
      }
      if (lastRequest) {
        void sendQuestionToWorker(
          { ...lastRequest, timestamp: Date.now() },
          { forceRegenerate: true }
        );
      }
    },
    onScanScreen: () => {
      chrome.runtime.sendMessage({ type: 'SCAN_SCREEN', source: 'popup-scan-button' }).catch((error) => {
        debugLog('Could not scan screen:', error?.message || error);
      });
    },
    onOpenSettings: () => {
      chrome.runtime.sendMessage({ type: 'OPEN_SETTINGS' }).catch((error) => {
        debugLog('Could not open settings:', error?.message || error);
      });
    },
  });

  if (chrome?.storage?.onChanged?.addListener) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === 'local' && changes.settings?.newValue) {
        applySettings(changes.settings.newValue);
      }
    });
  }

  void loadSettings();

  if (globalThis.document?.addEventListener) {
    globalThis.document.addEventListener('dblclick', onDoubleClick, { passive: true });
  }

  chrome.runtime.onMessage.addListener(onMessage);
})();
