/**
 * Shared provider error classification, timeout-aware fetch helper,
 * and answer-style prompt builder.
 */

import { redactSecrets } from './storage.js';

export const ERROR_CODES = Object.freeze({
  INVALID_API_KEY: 'INVALID_API_KEY',
  ACCESS_DENIED: 'ACCESS_DENIED',
  RATE_LIMITED: 'RATE_LIMITED',
  SERVER_ERROR: 'SERVER_ERROR',
  TIMEOUT: 'TIMEOUT',
  NETWORK_ERROR: 'NETWORK_ERROR',
  INVALID_MODEL: 'INVALID_MODEL',
  BAD_REQUEST: 'BAD_REQUEST',
  EMPTY_RESPONSE: 'EMPTY_RESPONSE',
  NO_PROVIDER_CONFIGURED: 'NO_PROVIDER_CONFIGURED',
  UNKNOWN_ERROR: 'UNKNOWN_ERROR',
});

const DEFAULT_COOLDOWNS_MS = Object.freeze({
  [ERROR_CODES.RATE_LIMITED]: 60_000,
  [ERROR_CODES.SERVER_ERROR]: 30_000,
  [ERROR_CODES.TIMEOUT]: 20_000,
  [ERROR_CODES.NETWORK_ERROR]: 15_000,
  [ERROR_CODES.INVALID_MODEL]: 10 * 60_000,
  [ERROR_CODES.INVALID_API_KEY]: 5 * 60_000,
  [ERROR_CODES.ACCESS_DENIED]: 5 * 60_000,
});

export class ProviderError extends Error {
  constructor({
    message,
    code = ERROR_CODES.UNKNOWN_ERROR,
    status = null,
    providerId = 'unknown',
    retryable = false,
    shouldSwitchProvider = false,
    cooldownMs = 0,
    retryAfterMs = null,
  }) {
    super(redactSecrets(message || 'Provider request failed.'));
    this.name = 'ProviderError';
    this.code = code;
    this.status = status;
    this.providerId = providerId;
    this.retryable = Boolean(retryable);
    this.shouldSwitchProvider = Boolean(shouldSwitchProvider);
    this.cooldownMs = Math.max(0, Number(cooldownMs) || 0);
    this.retryAfterMs = typeof retryAfterMs === 'number' && retryAfterMs > 0 ? retryAfterMs : null;
  }

  toJSON() {
    return {
      code: this.code,
      status: this.status,
      providerId: this.providerId,
      message: this.message,
      retryable: this.retryable,
      shouldSwitchProvider: this.shouldSwitchProvider,
      cooldownMs: this.cooldownMs,
    };
  }
}

export function parseRetryAfterMs(headers) {
  if (!headers || typeof headers.get !== 'function') {
    return null;
  }
  const raw = headers.get('retry-after');
  if (!raw) return null;

  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.round(seconds * 1000), 15 * 60_000);
  }

  const parsedDate = Date.parse(raw);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - Date.now();
    return delta > 0 ? Math.min(delta, 15 * 60_000) : null;
  }

  return null;
}

function extractApiErrorMessage(bodyText) {
  if (!bodyText) return '';
  try {
    const parsed = JSON.parse(bodyText);
    const candidate =
      parsed?.error?.message ||
      parsed?.message ||
      (typeof parsed?.error === 'string' ? parsed.error : '');
    return redactSecrets(String(candidate || '')).slice(0, 240);
  } catch {
    return redactSecrets(String(bodyText)).slice(0, 180);
  }
}

export function classifyHttpError(providerId, status, bodyText = '', headers = null) {
  const detail = extractApiErrorMessage(bodyText);
  const lower = `${detail} ${bodyText}`.toLowerCase();
  const retryAfterMs = parseRetryAfterMs(headers);

  // Google Gemini often reports invalid keys via HTTP 400 with API_KEY_INVALID.
  if (
    status === 401 ||
    (status === 400 &&
      (lower.includes('api_key_invalid') ||
        lower.includes('invalid api key') ||
        lower.includes('api key not valid')))
  ) {
    return new ProviderError({
      providerId,
      status,
      code: ERROR_CODES.INVALID_API_KEY,
      message: `Invalid API key for ${providerId}. Check your key in Settings.`,
      retryable: false,
      shouldSwitchProvider: true,
      cooldownMs: DEFAULT_COOLDOWNS_MS[ERROR_CODES.INVALID_API_KEY],
    });
  }

  if (status === 403) {
    return new ProviderError({
      providerId,
      status,
      code: ERROR_CODES.ACCESS_DENIED,
      message: detail || `Access denied by ${providerId}. Verify key permissions or region availability.`,
      retryable: false,
      shouldSwitchProvider: true,
      cooldownMs: DEFAULT_COOLDOWNS_MS[ERROR_CODES.ACCESS_DENIED],
    });
  }

  if (status === 429) {
    const cooldown = retryAfterMs ?? DEFAULT_COOLDOWNS_MS[ERROR_CODES.RATE_LIMITED];
    return new ProviderError({
      providerId,
      status,
      code: ERROR_CODES.RATE_LIMITED,
      message: detail || `Rate limit or quota exceeded on ${providerId}.`,
      retryable: true,
      shouldSwitchProvider: true,
      cooldownMs: cooldown,
      retryAfterMs,
    });
  }

  if (
    status === 404 ||
    (status === 400 &&
      (lower.includes('model not found') ||
        lower.includes('unknown model') ||
        lower.includes('invalid model') ||
        lower.includes('is not supported for generatecontent') ||
        lower.includes('model_not_found') ||
        lower.includes('does not support image') ||
        lower.includes('vision is not supported') ||
        lower.includes('multimodal')))
  ) {
    return new ProviderError({
      providerId,
      status,
      code: ERROR_CODES.INVALID_MODEL,
      message: detail || `Configured model is unavailable on ${providerId}.`,
      retryable: false,
      shouldSwitchProvider: true,
      cooldownMs: DEFAULT_COOLDOWNS_MS[ERROR_CODES.INVALID_MODEL],
    });
  }

  if (status === 500 || status === 502 || status === 503 || status === 504) {
    return new ProviderError({
      providerId,
      status,
      code: ERROR_CODES.SERVER_ERROR,
      message: detail || `${providerId} is experiencing temporary server issues (HTTP ${status}).`,
      retryable: true,
      shouldSwitchProvider: true,
      cooldownMs: retryAfterMs ?? DEFAULT_COOLDOWNS_MS[ERROR_CODES.SERVER_ERROR],
      retryAfterMs,
    });
  }

  if (status >= 400 && status < 500) {
    return new ProviderError({
      providerId,
      status,
      code: ERROR_CODES.BAD_REQUEST,
      message: detail || `Request rejected by ${providerId} (HTTP ${status}).`,
      retryable: false,
      shouldSwitchProvider: false,
      cooldownMs: 0,
    });
  }

  return new ProviderError({
    providerId,
    status,
    code: ERROR_CODES.UNKNOWN_ERROR,
    message: detail || `Unexpected error from ${providerId} (HTTP ${status}).`,
    retryable: false,
    shouldSwitchProvider: true,
    cooldownMs: 15_000,
  });
}

export async function fetchWithTimeout(providerId, url, options = {}, timeoutMs = 20_000) {
  const controller = new AbortController();
  const safeTimeout = Math.max(2000, Math.min(Number(timeoutMs) || 20_000, 60_000));
  const timer = setTimeout(() => controller.abort(), safeTimeout);

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new ProviderError({
        providerId,
        code: ERROR_CODES.TIMEOUT,
        message: `${providerId} timed out after ${Math.round(safeTimeout / 1000)}s.`,
        retryable: true,
        shouldSwitchProvider: true,
        cooldownMs: DEFAULT_COOLDOWNS_MS[ERROR_CODES.TIMEOUT],
      });
    }
    throw new ProviderError({
      providerId,
      code: ERROR_CODES.NETWORK_ERROR,
      message: `Network error reaching ${providerId}. Check your internet connection.`,
      retryable: true,
      shouldSwitchProvider: true,
      cooldownMs: DEFAULT_COOLDOWNS_MS[ERROR_CODES.NETWORK_ERROR],
    });
  } finally {
    clearTimeout(timer);
  }
}

export function buildSystemPrompt(style = 'short', hasOptions = false) {
  const base =
    'You are a concise, accurate instant-answer assistant displayed in a compact webpage popup. Answer directly without meta commentary or repeating the question.';

  let styleRule;
  switch (style) {
    case 'detailed':
      styleRule =
        'Provide a thorough, well-structured explanation with key context and a brief example when helpful.';
      break;
    case 'step-by-step':
      styleRule =
        'Present your answer as clear, numbered step-by-step reasoning leading directly to the final answer.';
      break;
    case 'bullet-points':
      styleRule =
        'Format your answer as crisp, scannable bullet points covering the core answer and key takeaways.';
      break;
    case 'short':
    default:
      styleRule = 'Give a direct, accurate answer in 1–4 short sentences.';
      break;
  }

  if (hasOptions) {
    return `${base} This is a multiple-choice question. Carefully check every provided option before choosing. Start on the first line with **Correct Option: <label>) <exact option text>**. Then add a brief explanation following this style: ${styleRule}`;
  }

  return `${base} ${styleRule}`;
}

export function buildUserPrompt(question, options = []) {
  const cleanQuestion = String(question || '').trim();
  if (!Array.isArray(options) || options.length < 2) {
    return cleanQuestion;
  }

  const formattedOptions = options
    .map((opt) => `${opt.label}) ${opt.text}`)
    .join('\n');

  return `Question: ${cleanQuestion}\n\nOptions:\n${formattedOptions}\n\nEvaluate each option and return the correct option.`;
}

export function buildScreenVisionSystemPrompt(style = 'short') {
  const base =
    'You are a high-accuracy screen-reading assistant. You are given a capture of the user\'s complete browser window, screen, or tab. Carefully inspect the entire image, ignoring browser chrome (tab bar, address bar, bookmarks bar, window buttons), OS taskbar, and any "Multi-AI Instant Answer" / "Window Capture" assistant side panel or popup if visible.';

  let styleRule;
  switch (style) {
    case 'detailed':
      styleRule = 'Provide a thorough, clear explanation with key context or a brief example.';
      break;
    case 'step-by-step':
      styleRule = 'Give clear numbered step-by-step reasoning leading to the final answer.';
      break;
    case 'bullet-points':
      styleRule = 'Format the explanation as concise bullet points.';
      break;
    case 'short':
    default:
      styleRule = 'Keep the explanation direct and concise (1–4 short sentences).';
      break;
  }

  return `${base}

Accuracy rules:
1. Read the full question text, every symbol/subscript/unit, code snippet, table, diagram, and every answer option carefully before answering.
2. Double-check your reasoning, math, signs, logic, and edge cases internally so your chosen answer is strictly correct.
3. For a single-choice MCQ (letters A/B/C/D, numbers 1/2/3/4, radio buttons, or option cards), put this on the very first line:
**Correct Option: <label>) <exact option text>**
4. For a multi-select question (checkboxes / "select all that apply"), put all correct options on the very first line:
**Correct Options: <label1>) <text1>; <label2>) <text2>**
5. For non-MCQ questions (math, coding, output prediction, true/false, fill-in-the-blank, short answer), put the exact final answer on the very first line:
**Answer: <exact final answer>**
6. If multiple distinct questions are visible in the captured window, answer the main/centered/active one first, then clearly answer each additional visible question numbered (Q2, Q3, ...).
7. Do not repeat unnecessary boilerplate or meta commentary. If no question is visible anywhere in the image, state that briefly.

Explanation style: ${styleRule}`;
}

export function buildScreenVisionUserPrompt({
  questionHint = '',
  options = [],
  sourceLabel = '',
} = {}) {
  const parts = [
    sourceLabel
      ? `Analyze this ${sourceLabel} capture and provide the exact correct answer to the visible question(s).`
      : 'Analyze this complete window/screen capture and provide the exact correct answer to the visible question(s).',
  ];
  const hint = String(questionHint || '').trim();
  if (hint) {
    parts.push(`Optional focus hint from selected text: "${hint}".`);
  }
  if (Array.isArray(options) && options.length >= 2) {
    parts.push(
      'Detected options (verify visually against the screenshot):\n' +
        options.map((opt) => `${opt.label}) ${opt.text}`).join('\n')
    );
  }
  return parts.join('\n\n');
}

export function extractAnswerHeadline(answerText) {
  const text = String(answerText || '').trim();
  if (!text) return null;
  const firstLine = text.split('\n').map((l) => l.trim()).find(Boolean) || '';
  const match = firstLine.match(
    /^\*{0,2}(Correct Options?|Answer)\s*:\s*(.+?)\*{0,2}$/i
  );
  if (!match) return null;
  return {
    label: match[1].replace(/\s+/g, ' ').trim(),
    value: match[2].replace(/\*{2}/g, '').trim(),
  };
}

export function parseImageDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl) return null;
  const match = dataUrl.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return null;
  const mimeType = match[1] === 'image/jpg' ? 'image/jpeg' : match[1];
  return { mimeType, base64: match[2], dataUrl: `data:${mimeType};base64,${match[2]}` };
}
