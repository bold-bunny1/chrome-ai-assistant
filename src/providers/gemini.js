/**
 * Google Gemini API provider adapter.
 *
 * Docs verified:
 * - Endpoint: POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent
 * - Auth header: x-goog-api-key (keeps API key out of URLs and server logs)
 * - Free-tier availability varies by Google AI Studio project and model lifecycle;
 *   never assume a model is permanently free—users can change the model ID in Settings.
 */

import {
  ERROR_CODES,
  ProviderError,
  buildScreenVisionSystemPrompt,
  buildScreenVisionUserPrompt,
  buildSystemPrompt,
  buildUserPrompt,
  classifyHttpError,
  fetchWithTimeout,
  parseImageDataUrl,
} from '../utils/error-handler.js';

export const GEMINI_META = Object.freeze({
  id: 'gemini',
  name: 'Google Gemini',
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  defaultModel: 'gemini-2.5-flash',
  visionModel: 'gemini-2.5-flash',
  supportsVision: true,
  suggestedModels: Object.freeze([
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
  ]),
  suggestedVisionModels: Object.freeze([
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
  ]),
  docsUrl: 'https://ai.google.dev/gemini-api/docs',
});

const MODEL_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._\-]{0,127}$/;

function validateModel(model) {
  const candidate = (typeof model === 'string' && model.trim()) || GEMINI_META.defaultModel;
  if (!MODEL_SLUG_RE.test(candidate)) {
    throw new ProviderError({
      providerId: GEMINI_META.id,
      code: ERROR_CODES.INVALID_MODEL,
      message: 'Invalid Gemini model ID format.',
      shouldSwitchProvider: true,
    });
  }
  return candidate;
}

function validateApiKey(apiKey) {
  const trimmed = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!trimmed) {
    throw new ProviderError({
      providerId: GEMINI_META.id,
      code: ERROR_CODES.INVALID_API_KEY,
      message: 'Google Gemini API key is missing.',
      shouldSwitchProvider: true,
    });
  }
  return trimmed;
}

function extractResponseText(data) {
  const candidate = data?.candidates?.[0];
  if (!candidate) {
    const blockReason = data?.promptFeedback?.blockReason;
    if (blockReason) {
      throw new ProviderError({
        providerId: GEMINI_META.id,
        code: ERROR_CODES.EMPTY_RESPONSE,
        message: `Gemini declined to answer (${blockReason}).`,
        shouldSwitchProvider: false,
      });
    }
    throw new ProviderError({
      providerId: GEMINI_META.id,
      code: ERROR_CODES.EMPTY_RESPONSE,
      message: 'Gemini returned no answer candidates.',
      shouldSwitchProvider: true,
      cooldownMs: 10_000,
    });
  }

  const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
  const text = parts
    .filter((part) => typeof part?.text === 'string' && !part?.thought)
    .map((part) => part.text)
    .join('')
    .trim();

  if (!text) {
    const finishReason = candidate?.finishReason;
    throw new ProviderError({
      providerId: GEMINI_META.id,
      code: ERROR_CODES.EMPTY_RESPONSE,
      message: finishReason
        ? `Gemini returned an empty answer (${finishReason}).`
        : 'Gemini returned an empty answer.',
      shouldSwitchProvider: true,
      cooldownMs: 10_000,
    });
  }

  return text;
}

/**
 * Generates an answer using Google Gemini REST API.
 */
export async function generateAnswer({
  question = '',
  options = [],
  imageDataUrl = null,
  sourceLabel = '',
  apiKey,
  model,
  style = 'short',
  maxTokens = 2048,
  timeoutMs = 30_000,
}) {
  const key = validateApiKey(apiKey);
  const resolvedModel = validateModel(model);
  const endpoint = `${GEMINI_META.baseUrl}/models/${encodeURIComponent(resolvedModel)}:generateContent`;

  const requestedTokens = Math.max(64, Math.min(Number(maxTokens) || 2048, 8192));
  const isGemini25Flash = /^gemini-2\.5-flash/i.test(resolvedModel);
  const safeMaxTokens = isGemini25Flash ? Math.max(requestedTokens, 2048) : requestedTokens;

  const parsedImage = imageDataUrl ? parseImageDataUrl(imageDataUrl) : null;
  if (imageDataUrl && !parsedImage) {
    throw new ProviderError({
      providerId: GEMINI_META.id,
      code: ERROR_CODES.BAD_REQUEST,
      message: 'Captured screenshot format is invalid.',
      shouldSwitchProvider: false,
    });
  }

  const hasOptions = Array.isArray(options) && options.length >= 2;
  const userParts = parsedImage
    ? [
        {
          inline_data: {
            mime_type: parsedImage.mimeType,
            data: parsedImage.base64,
          },
        },
        { text: buildScreenVisionUserPrompt({ questionHint: question, options, sourceLabel }) },
      ]
    : [{ text: buildUserPrompt(question, options) }];

  const systemText = parsedImage
    ? buildScreenVisionSystemPrompt(style)
    : buildSystemPrompt(style, hasOptions);

  const generationConfig = {
    maxOutputTokens: safeMaxTokens,
    temperature: hasOptions || parsedImage ? 0.1 : 0.3,
  };
  if (isGemini25Flash) {
    // Bound internal reasoning tokens so Gemini 2.5 Flash double-checks MCQs/math
    // while always reserving generous budget for the actual answer.
    generationConfig.thinkingConfig = { thinkingBudget: parsedImage || hasOptions ? 512 : 256 };
  }

  const body = {
    systemInstruction: {
      parts: [{ text: systemText }],
    },
    contents: [
      {
        role: 'user',
        parts: userParts,
      },
    ],
    generationConfig,
  };

  const response = await fetchWithTimeout(
    GEMINI_META.id,
    endpoint,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': key,
      },
      body: JSON.stringify(body),
    },
    timeoutMs
  );

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw classifyHttpError(GEMINI_META.id, response.status, errText, response.headers);
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new ProviderError({
      providerId: GEMINI_META.id,
      code: ERROR_CODES.EMPTY_RESPONSE,
      message: 'Received malformed JSON from Google Gemini.',
      shouldSwitchProvider: true,
      cooldownMs: 10_000,
    });
  }

  const answer = extractResponseText(data);
  return {
    providerId: GEMINI_META.id,
    providerLabel: GEMINI_META.name,
    model: resolvedModel,
    answer,
  };
}

/**
 * Lightweight connectivity test for the configured Gemini API key & model.
 */
export async function testConnection({ apiKey, model, timeoutMs = 15_000 }) {
  const startedAt = Date.now();
  const result = await generateAnswer({
    question: 'Reply with the single word: OK',
    apiKey,
    model,
    style: 'short',
    maxTokens: 64,
    timeoutMs,
  });
  return {
    ok: true,
    providerId: result.providerId,
    providerLabel: result.providerLabel,
    model: result.model,
    latencyMs: Math.max(1, Date.now() - startedAt),
  };
}
