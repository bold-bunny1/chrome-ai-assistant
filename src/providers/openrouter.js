/**
 * OpenRouter API provider adapter (OpenAI-compatible).
 *
 * Docs verified:
 * - Endpoint: POST https://openrouter.ai/api/v1/chat/completions
 * - Auth header: Authorization: Bearer <OPENROUTER_API_KEY>
 * - Default model: openrouter/free (automatically routes to an available free model).
 *   Specific models ending with ":free" can also be entered in Settings.
 */

import { createOpenAICompatibleProvider } from './openai-compatible.js';

export const OPENROUTER_META = Object.freeze({
  id: 'openrouter',
  name: 'OpenRouter',
  endpoint: 'https://openrouter.ai/api/v1/chat/completions',
  defaultModel: 'openrouter/free',
  visionModel: 'openrouter/free',
  supportsVision: true,
  suggestedModels: Object.freeze([
    'openrouter/free',
  ]),
  suggestedVisionModels: Object.freeze([
    'openrouter/free',
  ]),
  extraHeaders: Object.freeze({
    'X-Title': 'Multi-AI Instant Answer',
  }),
  docsUrl: 'https://openrouter.ai/docs',
  tierNote: 'openrouter/free auto-routes to active free text or vision models.',
});

const provider = createOpenAICompatibleProvider(OPENROUTER_META);

export const generateAnswer = provider.generateAnswer;
export const testConnection = provider.testConnection;
