/**
 * Cerebras API provider adapter (OpenAI-compatible).
 *
 * Docs verified:
 * - Endpoint: POST https://api.cerebras.ai/v1/chat/completions
 * - Auth header: Authorization: Bearer <CEREBRAS_API_KEY>
 * - Note: Older llama3.1-8b / llama-3.3-70B models were retired from Shared Inference.
 *   Cerebras offers expiring free-trial credits rather than a permanent free tier;
 *   verify active models and account tier at inference-docs.cerebras.ai.
 */

import { createOpenAICompatibleProvider } from './openai-compatible.js';

export const CEREBRAS_META = Object.freeze({
  id: 'cerebras',
  name: 'Cerebras',
  endpoint: 'https://api.cerebras.ai/v1/chat/completions',
  defaultModel: 'gpt-oss-120b',
  visionModel: '',
  supportsVision: false,
  suggestedModels: Object.freeze([
    'gpt-oss-120b',
    'qwen-3.8-27b',
    'inkling-2-small',
  ]),
  docsUrl: 'https://inference-docs.cerebras.ai/',
  tierNote: 'Free trial credits (text fallback; check account tier/expiration).',
});

const provider = createOpenAICompatibleProvider(CEREBRAS_META);

export const generateAnswer = provider.generateAnswer;
export const testConnection = provider.testConnection;
