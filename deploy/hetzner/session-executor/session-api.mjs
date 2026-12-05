// API-key answers for the box session executor.
// The key is used only for the HTTP call and must never be logged, stored
// in the owned map, or included in a thrown message.
// Default models match src/agent/providers.mjs.

export const API_ENDPOINTS = Object.freeze({
  openai: 'https://api.openai.com/v1/chat/completions',
  grok: 'https://api.x.ai/v1/chat/completions',
  mistral: 'https://api.mistral.ai/v1/chat/completions',
  claude: 'https://api.anthropic.com/v1/messages',
});

export const API_MODELS = Object.freeze({
  openai: 'gpt-5.6-terra',
  grok: 'grok-4.3',
  mistral: 'mistral-large-latest',
  claude: 'claude-sonnet-5',
  gemini: 'gemini-flash-latest',
});

const GEMINI_URL_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const CALL_TIMEOUT_MS = 60_000;

function safeError(status, bodyText) {
  const excerpt = String(bodyText ?? '').replace(/\s+/g, ' ').slice(0, 180);
  return new Error(`api_answer_failed status=${status} ${excerpt}`);
}

function extractOpenAiText(payload) {
  const text = payload?.choices?.[0]?.message?.content;
  return typeof text === 'string' ? text : '';
}

function extractClaudeText(payload) {
  const parts = Array.isArray(payload?.content) ? payload.content : [];
  return parts.filter((p) => p?.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n');
}

function extractGeminiText(payload) {
  const parts = payload?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('');
}

export function geminiEndpoint(model) {
  return `${GEMINI_URL_BASE}/${model}:generateContent`;
}

export async function answerViaApi({ provider, apiKey, prompt, fetchImpl = globalThis.fetch, model } = {}) {
  if (!apiKey) throw new Error('api_answer_failed: missing api key');
  const id = String(provider ?? '');
  const resolvedModel = model || API_MODELS[id];
  if (!resolvedModel) throw new Error(`api_answer_failed: unsupported provider ${id}`);
  const signal = AbortSignal.timeout(CALL_TIMEOUT_MS);

  if (id === 'openai' || id === 'grok' || id === 'mistral') {
    const url = API_ENDPOINTS[id];
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: resolvedModel, messages: [{ role: 'user', content: String(prompt ?? '') }] }),
      signal,
    });
    const text = await response.text();
    if (!response.ok) throw safeError(response.status, text);
    let payload = {};
    try { payload = JSON.parse(text); } catch { throw safeError(response.status, 'non-json'); }
    return extractOpenAiText(payload);
  }

  if (id === 'claude') {
    const response = await fetchImpl(API_ENDPOINTS.claude, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: resolvedModel,
        max_tokens: 1024,
        messages: [{ role: 'user', content: String(prompt ?? '') }],
      }),
      signal,
    });
    const text = await response.text();
    if (!response.ok) throw safeError(response.status, text);
    let payload = {};
    try { payload = JSON.parse(text); } catch { throw safeError(response.status, 'non-json'); }
    return extractClaudeText(payload);
  }

  if (id === 'gemini') {
    const response = await fetchImpl(geminiEndpoint(resolvedModel), {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: String(prompt ?? '') }] }] }),
      signal,
    });
    const text = await response.text();
    if (!response.ok) throw safeError(response.status, text);
    let payload = {};
    try { payload = JSON.parse(text); } catch { throw safeError(response.status, 'non-json'); }
    return extractGeminiText(payload);
  }

  throw new Error(`api_answer_failed: unsupported provider ${id}`);
}
