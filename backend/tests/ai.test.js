/**
 * ============================================================
 * /api/ai — AWS translation and capability probe
 * ============================================================
 * These endpoints spend money and use AWS credentials, so the tests
 * below lock down the things that would be expensive or dangerous to get
 * wrong:
 *
 *   - every route requires authentication
 *   - an UNCONFIGURED deployment degrades to a clean 503, never a crash,
 *     and never leaks a key or a region
 *   - language codes are validated against the supported list
 *   - non-string bodies are rejected as 4xx, not 500
 *   - translation is a pure pass-through: only the translated text comes back
 *   - same-language requests short-circuit without calling the provider
 * ============================================================
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers");

let user;
const runtimeConfig = require("../config/environment");
const savedTranslationConfig = {
  aws: runtimeConfig.AWS_REGION,
  google: runtimeConfig.GOOGLE_TRANSLATE_API_KEY,
};
runtimeConfig.AWS_REGION = null;
runtimeConfig.GOOGLE_TRANSLATE_API_KEY = null;
test.before(async () => {
  await h.startServer();
  user = await h.makeUser();
});
test.after(async () => {
  await h.cleanupFixtures();
  await h.stopServer();
  runtimeConfig.AWS_REGION = savedTranslationConfig.aws;
  runtimeConfig.GOOGLE_TRANSLATE_API_KEY = savedTranslationConfig.google;
});

/** Replace the translation service's provider call for one test. */
function stubTranslation(impl) {
  const service = require("../services/translationService");
  const original = {
    isConfigured: service.isConfigured,
    translateText: service.translateText,
  };
  service.isConfigured = () => true;
  service.translateText = impl;
  return () => Object.assign(service, original);
}

// ── authentication ────────────────────────────────────────────

test("every AI route requires authentication", async () => {
  for (const [path, method] of [
    ["/api/ai/config", "GET"],
    ["/api/ai/translate", "POST"],
  ]) {
    const res = await h.api(path, { method });
    assert.equal(
      res.status,
      401,
      `${method} ${path} should reject anonymous callers`,
    );
  }
});

// ── capability probe ──────────────────────────────────────────

test("config reports capabilities and the language list, and never leaks secrets", async () => {
  const service = require("../services/translationService");
  const original = service.getSupportedLanguages;
  service.getSupportedLanguages = async () => [
    { code: "en", label: "English", rtl: false, transcriptionSupported: true, speechSynthesisSupported: true, targetSupported: true },
  ];
  let res;
  try {
    res = await h.api("/api/ai/config", { token: user.token });
  } finally {
    service.getSupportedLanguages = original;
  }
  assert.equal(res.status, 200);

  const data = res.body.data;
  assert.equal(typeof data.speechEnabled, "boolean");
  assert.equal(typeof data.translationEnabled, "boolean");
  assert.ok(Array.isArray(data.languages) && data.languages.length > 0);

  // Only capability fields are exposed; AWS credentials and region stay private.
  for (const lang of data.languages) {
    assert.deepEqual(Object.keys(lang).sort(), [
      "code",
      "label",
      "rtl",
      "speechSynthesisSupported",
      "transcriptionSupported",
      "translationSupported",
    ]);
  }
  const serialised = JSON.stringify(res.body);
  assert.ok(!/key|secret|region|accessKey/i.test(serialised), "config must not leak credentials");
  assert.equal(typeof data.agentIdentityPrefix, "string");
});

// ── unconfigured deployment ───────────────────────────────────

test("unconfigured translation returns a clean 503, not a crash", async () => {
  const config = require("../config/environment");
  const saved = {
    aws: config.AWS_REGION,
    google: config.GOOGLE_TRANSLATE_API_KEY,
  };
  config.AWS_REGION = null;
  config.GOOGLE_TRANSLATE_API_KEY = null;
  try {
    const res = await h.api("/api/ai/translate", {
      method: "POST",
      token: user.token,
      body: { text: "Hello", sourceLanguage: "en", targetLanguage: "ur" },
    });
    assert.equal(res.status, 503);
    assert.equal(res.body.code, "TRANSLATION_NOT_CONFIGURED");
  } finally {
    config.AWS_REGION = saved.aws;
    config.GOOGLE_TRANSLATE_API_KEY = saved.google;
  }
});

// ── validation ────────────────────────────────────────────────

test("unsupported language codes are rejected before any provider call", async () => {
  let called = false;
  const restore = stubTranslation(async () => {
    called = true;
    return "should not happen";
  });
  try {
    for (const body of [
      { text: "Hi", sourceLanguage: "en", targetLanguage: "klingon" },
      { text: "Hi", sourceLanguage: "xx", targetLanguage: "ur" },
    ]) {
      const res = await h.api("/api/ai/translate", {
        method: "POST",
        token: user.token,
        body,
      });
      assert.equal(
        res.status,
        422,
        "bad language should be a validation failure",
      );
    }
    assert.equal(
      called,
      false,
      "the provider must not be called for an invalid language",
    );
  } finally {
    restore();
  }
});

test("non-string and oversized fields are 4xx, never 500", async () => {
  const restore = stubTranslation(async () => "x");
  try {
    const bodies = [
      { text: { a: 1 }, sourceLanguage: "en", targetLanguage: "ur" },
      { text: ["a"], sourceLanguage: "en", targetLanguage: "ur" },
      { text: 42, sourceLanguage: "en", targetLanguage: "ur" },
      { text: "", sourceLanguage: "en", targetLanguage: "ur" },
      { text: "a".repeat(1001), sourceLanguage: "en", targetLanguage: "ur" },
      { sourceLanguage: "en", targetLanguage: "ur" },
      { text: "hi" },
    ];
    for (const body of bodies) {
      const res = await h.api("/api/ai/translate", {
        method: "POST",
        token: user.token,
        body,
      });
      assert.ok(
        res.status >= 400 && res.status < 500,
        `expected 4xx for ${JSON.stringify(body).slice(0, 40)}, got ${res.status}`,
      );
    }
  } finally {
    restore();
  }
});

// ── happy path ────────────────────────────────────────────────

test("translate returns only the translated text", async () => {
  const restore = stubTranslation(async (text, from, to) => {
    assert.equal(text, "How are you today?");
    assert.equal(from, "en");
    assert.equal(to, "ur");
    return "آپ آج کیسے ہیں؟";
  });
  try {
    const res = await h.api("/api/ai/translate", {
      method: "POST",
      token: user.token,
      body: {
        text: "How are you today?",
        sourceLanguage: "en",
        targetLanguage: "ur",
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.translatedText, "آپ آج کیسے ہیں؟");
    // The response carries the translation and the language pair — nothing else.
    assert.deepEqual(Object.keys(res.body.data).sort(), [
      "sourceLanguage",
      "targetLanguage",
      "translatedText",
    ]);
  } finally {
    restore();
  }
});

// ── service-level behaviour ───────────────────────────────────

test("same source and target short-circuits without calling a provider", async () => {
  const service = require("../services/translationService");
  const config = require("../config/environment");
  const savedRegion = config.AWS_REGION;
  config.AWS_REGION = "ap-southeast-2";
  const originalSend = service._client.send;
  let called = false;
  service._client.send = async () => {
    called = true;
    throw new Error("AWS Translate should not have been called");
  };

  try {
    const out = await service.translateText("unchanged", "en", "en");
    assert.equal(out, "unchanged");
    assert.equal(
      called,
      false,
      "identical languages must not cost an API call",
    );
  } finally {
    service._client.send = originalSend;
    config.AWS_REGION = savedRegion;
  }
});

test("the language table is internally consistent", () => {
  const { LANGUAGES } = require("../config/languages");
  const seen = new Set();
  for (const l of LANGUAGES) {
    assert.ok(
      l.code && l.label && l.translator,
      `${l.code} is incomplete`,
    );
    assert.ok(!seen.has(l.code), `duplicate language code ${l.code}`);
    seen.add(l.code);
    assert.equal(Boolean(l.speech), Boolean(l.voice));
  }
  const urdu = LANGUAGES.find((language) => language.code === "ur");
  assert.equal(urdu.speech, null);
  assert.equal(urdu.voice, null);
});
