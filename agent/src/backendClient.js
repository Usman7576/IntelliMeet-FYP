/**
 * ============================================================
 * Backend client — transcript settings and sentence upload
 * ============================================================
 * Talks to the backend's /api/internal routes with AGENT_INTERNAL_SECRET.
 *
 *  fetchTranscriptConfig(room)   → { enabled, language, supportedLanguages }
 *  createTranscriptUploader(room) → { add(sentence), flush(), close() }
 *
 * Sentences are batched (every FLUSH_MS or BATCH_SIZE) and retried on
 * failure, so a brief backend restart loses nothing. Each sentence carries a
 * clientId, and the backend ignores duplicates, so a retry is always safe.
 * ============================================================
 */

const config = require('./config');

const FLUSH_MS = 2000;
const BATCH_SIZE = 20;
const MAX_BUFFER = 1000;
const REQUEST_TIMEOUT_MS = 8000;

const stamp = () => new Date().toISOString().slice(11, 23);

const request = async (path, { method = 'GET', body, fetchFn = fetch } = {}) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetchFn(`${config.BACKEND_INTERNAL_URL}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${config.AGENT_INTERNAL_SECRET}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* non-JSON error page */
    }
    return { status: res.status, ok: res.ok, json };
  } finally {
    clearTimeout(timer);
  }
};

/** Whether this meeting is being transcribed, and in which language. */
const fetchTranscriptConfig = async (roomName, { fetchFn } = {}) => {
  if (!config.AGENT_INTERNAL_SECRET) {
    return { enabled: false, language: null, supportedLanguages: [], reason: 'no AGENT_INTERNAL_SECRET' };
  }
  try {
    const { ok, status, json } = await request(`/internal/meetings/${encodeURIComponent(roomName)}`, { fetchFn });
    if (!ok) return { enabled: false, language: null, supportedLanguages: [], reason: `HTTP ${status}` };
    const data = (json && json.data) || {};
    const t = data.transcript || {};
    return {
      enabled: t.enabled === true,
      language: t.language || null,
      supportedLanguages: Array.isArray(data.supportedLanguages)
        ? data.supportedLanguages.filter((code) => typeof code === 'string')
        : [],
    };
  } catch (err) {
    return { enabled: false, language: null, supportedLanguages: [], reason: err.message };
  }
};

/** Batches sentences and posts them to the backend. */
const createTranscriptUploader = (roomName, { fetchFn, flushMs = FLUSH_MS } = {}) => {
  let buffer = [];
  let sending = null;
  let closed = false;

  const send = async () => {
    if (sending || buffer.length === 0 || !config.AGENT_INTERNAL_SECRET) return;
    const batch = buffer.slice(0, BATCH_SIZE);
    sending = (async () => {
      try {
        const { ok, status } = await request(
          `/internal/meetings/${encodeURIComponent(roomName)}/transcript`,
          { method: 'POST', body: { segments: batch }, fetchFn }
        );
        // Delivered, or permanently refused (bad request / meeting over):
        // either way, retrying would not help.
        if (ok || (status >= 400 && status < 500 && status !== 429)) {
          buffer = buffer.slice(batch.length);
          if (!ok) console.warn(`[agent] ${stamp()} transcript batch refused (HTTP ${status}); dropped ${batch.length}`);
        }
      } catch (err) {
        console.warn(`[agent] ${stamp()} transcript upload failed, will retry: ${err.message}`);
      } finally {
        sending = null;
      }
    })();
    await sending;
  };

  const timer = setInterval(() => void send(), flushMs);
  if (typeof timer.unref === 'function') timer.unref();

  return {
    add(sentence) {
      if (closed) return;
      buffer.push(sentence);
      if (buffer.length > MAX_BUFFER) buffer = buffer.slice(-MAX_BUFFER); // backend down for long: keep the newest
      if (buffer.length >= BATCH_SIZE) void send();
    },
    /** Send everything still buffered (a few attempts), e.g. before exiting. */
    async flush(attempts = 3) {
      for (let i = 0; i < attempts && buffer.length; i += 1) {
        if (sending) await sending;
        const before = buffer.length;
        await send();
        if (buffer.length >= before) break; // not making progress (backend down)
      }
    },
    async close() {
      closed = true;
      clearInterval(timer);
      await this.flush();
    },
    get pending() {
      return buffer.length;
    },
  };
};

module.exports = { fetchTranscriptConfig, createTranscriptUploader };
