/**
 * Shared adapter for OpenAI-compatible Chat Completions APIs
 * (used by Groq, Cerebras, and OpenRouter).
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

// Allows vendor/model slugs and suffixes like ":free", while blocking traversal/whitespace.
const OPENAI_MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._\-/:]{0,160}$/;

function validateModel(providerId, model, defaultModel) {
  const candidate = (typeof model === 'string' && model.trim()) || defaultModel;
  if (!OPENAI_MODEL_RE.test(candidate) || candidate.includes('..')) {
    throw new ProviderError({
      providerId,
      code: ERROR_CODES.INVALID_MODEL,
      message: `Invalid model ID format for ${providerId}.`,
      shouldSwitchProvider: true,
    });
  }
  return candidate;
}

function validateApiKey(providerId, providerName, apiKey) {
  const trimmed = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!trimmed) {
    throw new ProviderError({
      providerId,
      code: ERROR_CODES.INVALID_API_KEY,
      message: `${providerName} API key is missing.`,
      shouldSwitchProvider: true,
    });
  }
  return trimmed;
}

function extractAssistantText(providerId, providerName, data) {
  const choice = data?.choices?.[0];
  if (!choice) {
    throw new ProviderError({
      providerId,
      code: ERROR_CODES.EMPTY_RESPONSE,
      message: `${providerName} returned no completion choices.`,
      shouldSwitchProvider: true,
      cooldownMs: 10_000,
    });
  }

  const content = choice?.message?.content;
  let text = '';
  if (typeof content === 'string') {
    text = content.trim();
  } else if (Array.isArray(content)) {
    text = content
      .filter((part) => typeof part?.text === 'string')
      .map((part) => part.text)
      .join('')
      .trim();
  }

  if (!text) {
    const finishReason = choice?.finish_reason;
    throw new ProviderError({
      providerId,
      code: ERROR_CODES.EMPTY_RESPONSE,
      message: finishReason
        ? `${providerName} returned an empty response (${finishReason}).`
        : `${providerName} returned an empty response.`,
      shouldSwitchProvider: true,
      cooldownMs: 10_000,
    });
  }

  return text;
}

export function createOpenAICompatibleProvider(meta) {
  const { id, name, endpoint, defaultModel, extraHeaders = {} } = meta;

  async function generateAnswer({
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
    const key = validateApiKey(id, name, apiKey);
    const resolvedModel = validateModel(id, model, defaultModel);
    const safeMaxTokens = Math.max(64, Math.min(Number(maxTokens) || 2048, 8192));
    const hasOptions = Array.isArray(options) && options.length >= 2;

    const parsedImage = imageDataUrl ? parseImageDataUrl(imageDataUrl) : null;
    if (imageDataUrl && !parsedImage) {
      throw new ProviderError({
        providerId: id,
        code: ERROR_CODES.BAD_REQUEST,
        message: 'Captured screenshot format is invalid.',
        shouldSwitchProvider: false,
      });
    }

    if (parsedImage && !meta.supportsVision) {
      throw new ProviderError({
        providerId: id,
        code: ERROR_CODES.INVALID_MODEL,
        message: `${name} does not support screen image inputs.`,
        shouldSwitchProvider: true,
      });
    }

    const systemText = parsedImage
      ? buildScreenVisionSystemPrompt(style)
      : buildSystemPrompt(style, hasOptions);

    const userContent = parsedImage
      ? [
          {
            type: 'text',
            text: buildScreenVisionUserPrompt({ questionHint: question, options, sourceLabel }),
          },
          {
            type: 'image_url',
            image_url: { url: parsedImage.dataUrl },
          },
        ]
      : buildUserPrompt(question, options);

    const body = {
      model: resolvedModel,
      messages: [
        { role: 'system', content: systemText },
        { role: 'user', content: userContent },
      ],
      max_tokens: safeMaxTokens,
      temperature: hasOptions || parsedImage ? 0.1 : 0.3,
    };

    const response = await fetchWithTimeout(
      id,
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`,
          ...extraHeaders,
        },
        body: JSON.stringify(body),
      },
      timeoutMs
    );

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw classifyHttpError(id, response.status, errText, response.headers);
    }

    let data;
    try {
      data = await response.json();
    } catch {
      throw new ProviderError({
        providerId: id,
        code: ERROR_CODES.EMPTY_RESPONSE,
        message: `Received malformed JSON from ${name}.`,
        shouldSwitchProvider: true,
        cooldownMs: 10_000,
      });
    }

    const answer = extractAssistantText(id, name, data);
    // OpenRouter may return the actual routed model in data.model (useful for openrouter/free).
    const actualModel =
      typeof data?.model === 'string' && data.model.trim() ? data.model.trim() : resolvedModel;

    return {
      providerId: id,
      providerLabel: name,
      model: actualModel,
      answer,
    };
  }

  async function testConnection({ apiKey, model, timeoutMs = 15_000 }) {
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

  return Object.freeze({
    meta,
    generateAnswer,
    testConnection,
  });
}
