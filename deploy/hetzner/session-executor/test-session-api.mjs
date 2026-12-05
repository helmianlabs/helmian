import { answerViaApi, geminiEndpoint, API_ENDPOINTS, API_MODELS } from './session-api.mjs';

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`); if (!cond) failures += 1; };

function fakeFetch(handler) {
  return async (url, options) => handler(String(url), options ?? {});
}

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, async text() { return JSON.stringify(body); } };
}

{
  const seen = [];
  const text = await answerViaApi({
    provider: 'openai',
    apiKey: 'sk-test',
    prompt: 'hello',
    fetchImpl: fakeFetch((url, options) => {
      seen.push({ url, headers: options.headers, body: JSON.parse(options.body) });
      return jsonResponse(200, { choices: [{ message: { content: 'Hi from ChatGPT' } }] });
    }),
  });
  check('openai: posts to the OpenAI chat completions URL', seen[0].url === API_ENDPOINTS.openai);
  check('openai: uses the default model and returns the message text', seen[0].body.model === API_MODELS.openai && text === 'Hi from ChatGPT');
  check('openai: authorization is bearer and the body has the prompt', seen[0].headers.authorization === 'Bearer sk-test' && seen[0].body.messages[0].content === 'hello');
}

{
  const seen = [];
  const text = await answerViaApi({
    provider: 'claude',
    apiKey: 'sk-ant-test',
    prompt: 'hello',
    fetchImpl: fakeFetch((url, options) => {
      seen.push({ url, headers: options.headers, body: JSON.parse(options.body) });
      return jsonResponse(200, { content: [{ type: 'text', text: 'Hi from Claude' }] });
    }),
  });
  check('claude: posts to the Anthropic messages URL', seen[0].url === API_ENDPOINTS.claude);
  check('claude: uses x-api-key, never a query string', seen[0].headers['x-api-key'] === 'sk-ant-test' && !seen[0].url.includes('sk-ant'));
  check('claude: returns joined text blocks', text === 'Hi from Claude' && seen[0].body.model === API_MODELS.claude);
}

{
  const seen = [];
  const text = await answerViaApi({
    provider: 'gemini',
    apiKey: 'g-test',
    prompt: 'hello',
    fetchImpl: fakeFetch((url, options) => {
      seen.push({ url, headers: options.headers, body: JSON.parse(options.body) });
      return jsonResponse(200, { candidates: [{ content: { parts: [{ text: 'Hi from Gemini' }] } }] });
    }),
  });
  check('gemini: posts to the model endpoint with no key in the URL', seen[0].url === geminiEndpoint(API_MODELS.gemini) && !seen[0].url.includes('g-test'));
  check('gemini: uses the x-goog-api-key header', seen[0].headers['x-goog-api-key'] === 'g-test' && text === 'Hi from Gemini');
}

{
  const seen = [];
  await answerViaApi({
    provider: 'grok',
    apiKey: 'xai-test',
    prompt: 'hello',
    fetchImpl: fakeFetch((url, options) => {
      seen.push({ url, body: JSON.parse(options.body) });
      return jsonResponse(200, { choices: [{ message: { content: 'ok' } }] });
    }),
  });
  check('grok: posts to the xAI URL with the grok default model', seen[0].url === API_ENDPOINTS.grok && seen[0].body.model === API_MODELS.grok);
}

{
  let threw = null;
  try {
    await answerViaApi({
      provider: 'mistral',
      apiKey: 'ms-test',
      prompt: 'hello',
      fetchImpl: fakeFetch(() => jsonResponse(401, { error: { message: 'unauthorized' } })),
    });
  } catch (err) { threw = err; }
  check('mistral: a 401 throws without echoing the key', threw instanceof Error && /api_answer_failed status=401/.test(threw.message) && !String(threw.message).includes('ms-test'));
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
