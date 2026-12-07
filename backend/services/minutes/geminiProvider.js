/**
 * ============================================================
 * Minutes provider — Google Gemini API
 * ============================================================
 * Calls the Gemini REST API (generateContent) with a JSON response schema, so
 * the reply is a minutes object rather than prose to parse.
 *
 * Config (backend/.env): GEMINI_API_KEY, GEMINI_MODEL. The free tier works;
 * note that Google may use free-tier prompts to improve its products, so do
 * not use it for confidential meetings.
 *
 * Every provider exports the same shape:
 *   name, isConfigured(), generate({ title, language, languageLabel, lines })
 *     → { summary, keyPoints[], decisions[], actionItems[{task, owner, dueDate}], openQuestions[] }
 * Errors carry `retryable` so the minutes service knows whether to retry.
 * ============================================================
 */

const config = require('../../config/environment');

const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';
const REQUEST_TIMEOUT_MS = 120_000;

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    summary: { type: 'STRING' },
    keyPoints: { type: 'ARRAY', items: { type: 'STRING' } },
    decisions: { type: 'ARRAY', items: { type: 'STRING' } },
    actionItems: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          task: { type: 'STRING' },
          owner: { type: 'STRING', nullable: true },
          dueDate: { type: 'STRING', nullable: true },
        },
        required: ['task'],
      },
    },
    openQuestions: { type: 'ARRAY', items: { type: 'STRING' } },
  },
  required: ['summary', 'keyPoints', 'decisions', 'actionItems', 'openQuestions'],
};

const instructions = (languageLabel) =>
  [
    'You write meeting minutes from a transcript.',
    `Write every field in ${languageLabel}.`,
    'Use ONLY what is said in the transcript. Never invent facts, decisions, owners or dates.',
    'summary: a short paragraph covering what the meeting was about and its outcome.',
    'keyPoints: the main points discussed.',
    'decisions: only things the participants clearly agreed or decided; empty if none.',
    'actionItems: tasks someone committed to. owner is the speaker name responsible, or null if unclear; ' +
      'dueDate is the deadline exactly as stated, or null if none was given.',
    'openQuestions: questions raised but not answered.',
    'Lines look like "[mm:ss] Name: sentence". Speakers can overlap; keep their points separate.',
  ].join('\n');

const providerError = (message, retryable) => Object.assign(new Error(message), { retryable });

const isConfigured = () => Boolean(config.GEMINI_API_KEY);

const generate = async ({ title, languageLabel, lines }, { fetchFn = fetch, model = config.GEMINI_MODEL } = {}) => {
  if (!isConfigured()) throw providerError('GEMINI_API_KEY is not set.', false);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let res;
  try {
    res = await fetchFn(`${ENDPOINT}/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.GEMINI_API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: instructions(languageLabel) }] },
        contents: [
          {
            role: 'user',
            parts: [{ text: `Meeting title: ${title || 'Untitled meeting'}\n\nTranscript:\n${lines.join('\n')}` }],
          },
        ],
        generationConfig: {
          responseMimeType: 'application/json',
          responseSchema: RESPONSE_SCHEMA,
          temperature: 0.2,
        },
      }),
      signal: controller.signal,
    });
  } catch (err) {
    throw providerError(`Gemini request failed: ${err.message}`, true);
  } finally {
    clearTimeout(timer);
  }

  let body = null;
  try {
    body = await res.json();
  } catch {
    /* fall through with null */
  }
  if (!res.ok) {
    const detail = body?.error?.message || `HTTP ${res.status}`;
    throw providerError(
      `Gemini error: ${detail}`,
      res.status === 429 || res.status === 500 || res.status === 503
    );
  }

  const candidate = body?.candidates?.[0];
  const text = (candidate?.content?.parts || []).map((p) => p.text || '').join('');
  if (!text) {
    const reason = candidate?.finishReason || body?.promptFeedback?.blockReason || 'empty response';
    throw providerError(`Gemini returned no minutes (${reason}).`, false);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw providerError('Gemini returned minutes that were not valid JSON.', true);
  }
};

module.exports = { name: 'gemini', model: (override) => override || config.GEMINI_MODEL, isConfigured, generate };
