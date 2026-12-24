/**
 * Groq API provider adapter (OpenAI-compatible).
 *
 * Docs verified:
 * - Endpoint: POST https://api.groq.com/openai/v1/chat/completions
 * - Auth header: Authorization: Bearer <GROQ_API_KEY>
 * - Note: Groq rotates its free-tier model lineup (older Llama IDs such as
 *   llama-3.3-70b-versatile were deprecated on free tier). Check console.groq.com
 *   for current active models and RPM/RPD limits.
 */

import { createOpenAICompatibleProvider } from './openai-compatible.js';

export const GROQ_META = Object.freeze({
  id: 'groq',
  name: 'Groq',
  endpoint: 'https://api.groq.com/openai/v1/chat/completions',
  defaultModel: 'openai/gpt-oss-20b',
  visionModel: 'qwen/qwen3.8-27b',
  supportsVision: true,
  suggestedModels: Object.freeze([
    'openai/gpt-oss-20b',
    'openai/gpt-oss-120b',
    'qwen/qwen3.8-27b',
  ]),
  suggestedVisionModels: Object.freeze([
    'qwen/qwen3.8-27b',
  ]),
  docsUrl: 'https://console.groq.com/docs/models',
  tierNote: 'Free tier available (RPM/RPD limits). Vision uses qwen/qwen3.8-27b.',
});

const provider = createOpenAICompatibleProvider(GROQ_META);

export const generateAnswer = provider.generateAnswer;
export const testConnection = provider.testConnection;
