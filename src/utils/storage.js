/**
 * Chrome storage wrapper, schema defaults, and safe logging utilities.
 *
 * Security rules:
 * - Never hardcode API keys in source code.
 * - Never log raw API keys or Authorization headers.
 * - Only expose sanitized metadata to UI status views or content scripts.
 */

export const STORAGE_KEYS = Object.freeze({
  SETTINGS: 'settings',
  PROVIDERS: 'providers',
  PROVIDER_ORDER: 'providerOrder',
  COOLDOWNS: 'cooldowns',
  STATS: 'stats',
});

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  doubleClickEnabled: true,
  screenVisionEnabled: true,
  showInPagePopup: true,
  autoSwitch: true,
  captureQuality: 92,
  captureMaxWidth: 1920,
  theme: 'system', // 'system' | 'light' | 'dark'
  answerStyle: 'short', // 'short' | 'detailed' | 'step-by-step' | 'bullet-points'
  maxResponseTokens: 2048,
  minSelectionLength: 8,
  requestTimeoutMs: 30000,
  debugMode: false,
});

export const DEFAULT_PROVIDER_ORDER = Object.freeze([
  'gemini',
  'groq',
  'cerebras',
  'openrouter',
]);

/**
 * Provider configuration slots.
 * API keys are always user-supplied and stored in chrome.storage.local.
 * Default model IDs are verified against official provider documentation
 * when each integration is implemented in Stages 4 and 5.
 */
export const DEFAULT_PROVIDERS = Object.freeze({
  gemini: Object.freeze({
    id: 'gemini',
    name: 'Google Gemini',
    enabled: false,
    apiKey: '',
    model: 'gemini-2.5-flash',
    visionModel: 'gemini-2.5-flash',
  }),
  groq: Object.freeze({
    id: 'groq',
    name: 'Groq',
    enabled: false,
    apiKey: '',
    model: 'openai/gpt-oss-20b',
    visionModel: 'qwen/qwen3.8-27b',
  }),
  cerebras: Object.freeze({
    id: 'cerebras',
    name: 'Cerebras',
    enabled: false,
    apiKey: '',
    model: 'gpt-oss-120b',
    visionModel: '',
  }),
  openrouter: Object.freeze({
    id: 'openrouter',
    name: 'OpenRouter',
    enabled: false,
    apiKey: '',
    model: 'openrouter/free',
    visionModel: 'openrouter/free',
  }),
});

export const DEFAULT_STATS = Object.freeze({
  totalRequests: 0,
  successfulRequests: 0,
  failedRequests: 0,
  failoverSwitches: 0,
  byProvider: Object.freeze({}),
  lastRequestAt: null,
});

const SECRET_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._\-]+/gi,
  /AIza[0-9A-Za-z_\-]{10,}/g,
  /gsk_[0-9A-Za-z_\-]{10,}/g,
  /csk-[0-9A-Za-z_\-]{10,}/g,
  /sk-or-[0-9A-Za-z_\-]{10,}/g,
  /sk-[0-9A-Za-z_\-]{16,}/g,
];

function cloneValue(value) {
  return JSON.parse(JSON.stringify(value));
}

export function maskApiKey(key) {
  if (typeof key !== 'string' || key.trim().length === 0) {
    return '';
  }
  const trimmed = key.trim();
  if (trimmed.length <= 8) {
    return '••••';
  }
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

export function redactSecrets(input) {
  const text = typeof input === 'string' ? input : String(input ?? '');
  return SECRET_PATTERNS.reduce(
    (sanitized, pattern) => sanitized.replace(pattern, '[REDACTED]'),
    text
  );
}

export function createLogger(scope) {
  const prefix = `[Multi-AI:${scope}]`;
  const format = (args) =>
    args.map((item) => {
      if (item instanceof Error) {
        return redactSecrets(item.message);
      }
      if (typeof item === 'object' && item !== null) {
        try {
          return redactSecrets(JSON.stringify(item));
        } catch {
          return '[UnserializableObject]';
        }
      }
      return redactSecrets(item);
    });

  return {
    info: (...args) => console.info(prefix, ...format(args)),
    warn: (...args) => console.warn(prefix, ...format(args)),
    error: (...args) => console.error(prefix, ...format(args)),
  };
}

export async function getStorage(keys = null) {
  return chrome.storage.local.get(keys);
}

export async function setStorage(items) {
  return chrome.storage.local.set(items);
}

/**
 * Ensures all required top-level keys exist in chrome.storage.local
 * without overwriting existing user configuration.
 */
export async function ensureDefaults() {
  const existing = await getStorage(Object.values(STORAGE_KEYS));
  const updates = {};

  if (!existing[STORAGE_KEYS.SETTINGS] || typeof existing[STORAGE_KEYS.SETTINGS] !== 'object') {
    updates[STORAGE_KEYS.SETTINGS] = cloneValue(DEFAULT_SETTINGS);
  } else {
    const mergedSettings = {
      ...cloneValue(DEFAULT_SETTINGS),
      ...existing[STORAGE_KEYS.SETTINGS],
    };
    if (Object.keys(mergedSettings).length !== Object.keys(existing[STORAGE_KEYS.SETTINGS]).length) {
      updates[STORAGE_KEYS.SETTINGS] = mergedSettings;
    }
  }

  if (!existing[STORAGE_KEYS.PROVIDERS] || typeof existing[STORAGE_KEYS.PROVIDERS] !== 'object') {
    updates[STORAGE_KEYS.PROVIDERS] = cloneValue(DEFAULT_PROVIDERS);
  } else {
    const mergedProviders = { ...existing[STORAGE_KEYS.PROVIDERS] };
    let changed = false;
    for (const [id, defaults] of Object.entries(DEFAULT_PROVIDERS)) {
      if (!mergedProviders[id] || typeof mergedProviders[id] !== 'object') {
        mergedProviders[id] = cloneValue(defaults);
        changed = true;
      } else {
        const nextEntry = { ...mergedProviders[id] };
        let entryChanged = false;
        if (!nextEntry.model && defaults.model) {
          nextEntry.model = defaults.model;
          entryChanged = true;
        }
        if (nextEntry.visionModel === undefined) {
          nextEntry.visionModel = defaults.visionModel || '';
          entryChanged = true;
        }
        if (entryChanged) {
          mergedProviders[id] = nextEntry;
          changed = true;
        }
      }
    }
    if (changed) {
      updates[STORAGE_KEYS.PROVIDERS] = mergedProviders;
    }
  }

  if (
    !Array.isArray(existing[STORAGE_KEYS.PROVIDER_ORDER]) ||
    existing[STORAGE_KEYS.PROVIDER_ORDER].length === 0
  ) {
    updates[STORAGE_KEYS.PROVIDER_ORDER] = cloneValue(DEFAULT_PROVIDER_ORDER);
  }

  if (!existing[STORAGE_KEYS.COOLDOWNS] || typeof existing[STORAGE_KEYS.COOLDOWNS] !== 'object') {
    updates[STORAGE_KEYS.COOLDOWNS] = {};
  }

  if (!existing[STORAGE_KEYS.STATS] || typeof existing[STORAGE_KEYS.STATS] !== 'object') {
    updates[STORAGE_KEYS.STATS] = cloneValue(DEFAULT_STATS);
  }

  if (Object.keys(updates).length > 0) {
    await setStorage(updates);
  }

  return Object.keys(updates);
}

/**
 * Returns non-sensitive status metadata safe for UI inspection and diagnostics.
 * Never includes raw API keys.
 */
export async function getSanitizedStatus() {
  await ensureDefaults();
  const data = await getStorage([
    STORAGE_KEYS.SETTINGS,
    STORAGE_KEYS.PROVIDERS,
    STORAGE_KEYS.PROVIDER_ORDER,
    STORAGE_KEYS.COOLDOWNS,
    STORAGE_KEYS.STATS,
  ]);

  const providers = data[STORAGE_KEYS.PROVIDERS] || {};
  const order = Array.isArray(data[STORAGE_KEYS.PROVIDER_ORDER])
    ? data[STORAGE_KEYS.PROVIDER_ORDER]
    : [...DEFAULT_PROVIDER_ORDER];
  const now = Date.now();
  const cooldowns = data[STORAGE_KEYS.COOLDOWNS] || {};

  const providerSummaries = order
    .filter((id) => Boolean(providers[id]))
    .map((id) => {
      const p = providers[id];
      const cooldownUntil = typeof cooldowns[id] === 'number' ? cooldowns[id] : 0;
      const modelPrefix = `${id}::`;
      const coolingModels = [];
      for (const [k, until] of Object.entries(cooldowns)) {
        if (k.startsWith(modelPrefix) && typeof until === 'number' && until > now) {
          coolingModels.push({ model: k.slice(modelPrefix.length), cooldownUntil: until });
        }
      }
      return {
        id: p.id,
        name: p.name,
        enabled: Boolean(p.enabled),
        hasApiKey: typeof p.apiKey === 'string' && p.apiKey.trim().length > 0,
        keyPreview: maskApiKey(p.apiKey),
        model: p.model || '',
        visionModel: p.visionModel || '',
        inCooldown: cooldownUntil > now,
        cooldownUntil: cooldownUntil > now ? cooldownUntil : null,
        coolingModels,
      };
    });

  return {
    settings: data[STORAGE_KEYS.SETTINGS],
    providerOrder: order,
    providers: providerSummaries,
    stats: data[STORAGE_KEYS.STATS],
  };
}
