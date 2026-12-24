/**
 * Modular AI provider registry.
 * Add or remove provider integrations here without touching service-worker logic.
 */

import {
  GEMINI_META,
  generateAnswer as generateGemini,
  testConnection as testGemini,
} from './gemini.js';
import {
  GROQ_META,
  generateAnswer as generateGroq,
  testConnection as testGroq,
} from './groq.js';
import {
  CEREBRAS_META,
  generateAnswer as generateCerebras,
  testConnection as testCerebras,
} from './cerebras.js';
import {
  OPENROUTER_META,
  generateAnswer as generateOpenRouter,
  testConnection as testOpenRouter,
} from './openrouter.js';

const PROVIDERS = Object.freeze({
  gemini: Object.freeze({
    meta: {
      ...GEMINI_META,
      tierNote: 'Free tier per Google AI Studio project; quotas vary by model.',
    },
    generateAnswer: generateGemini,
    testConnection: testGemini,
  }),
  groq: Object.freeze({
    meta: GROQ_META,
    generateAnswer: generateGroq,
    testConnection: testGroq,
  }),
  cerebras: Object.freeze({
    meta: CEREBRAS_META,
    generateAnswer: generateCerebras,
    testConnection: testCerebras,
  }),
  openrouter: Object.freeze({
    meta: OPENROUTER_META,
    generateAnswer: generateOpenRouter,
    testConnection: testOpenRouter,
  }),
});

export function getProvider(providerId) {
  return PROVIDERS[providerId] ?? null;
}

export function listProviderIds() {
  return Object.keys(PROVIDERS);
}

export function getProviderMetadataMap() {
  const map = {};
  for (const [id, entry] of Object.entries(PROVIDERS)) {
    map[id] = {
      id: entry.meta.id,
      name: entry.meta.name,
      defaultModel: entry.meta.defaultModel,
      visionModel: entry.meta.visionModel || '',
      supportsVision: Boolean(entry.meta.supportsVision),
      suggestedModels: [...entry.meta.suggestedModels],
      suggestedVisionModels: Array.isArray(entry.meta.suggestedVisionModels)
        ? [...entry.meta.suggestedVisionModels]
        : entry.meta.visionModel
          ? [entry.meta.visionModel]
          : [],
      docsUrl: entry.meta.docsUrl,
      tierNote: entry.meta.tierNote || '',
    };
  }
  return map;
}
