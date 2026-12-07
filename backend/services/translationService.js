/**
 * Translation service backed by AWS Translate, with Google as an optional
 * fallback. AWS credentials are resolved by the SDK's default credential chain
 * and never leave the server.
 */

const {
  TranslateClient,
  TranslateTextCommand,
  ListLanguagesCommand,
} = require('@aws-sdk/client-translate');
const config = require('../config/environment');
const ApiError = require('../utils/ApiError');
const { LANGUAGES, getLanguage } = require('../config/languages');

const client = new TranslateClient({ region: config.AWS_REGION || undefined });

/** A translation is worthless if it arrives after the conversation moved on. */
const REQUEST_TIMEOUT_MS = 8000;

/**
 * Matches the 10kb express.json limit on the way in, and keeps a runaway
 * recogniser from turning into an expensive request.
 */
const MAX_INPUT_CHARS = 1000;
const LANGUAGE_CACHE_MS = 60 * 60 * 1000;
let languageCache = null;
let languageCacheKey = null;
let languageCacheExpiresAt = 0;
let languageRequest = null;

const rtlCodes = new Set(['ar', 'arc', 'ckb', 'dv', 'fa', 'he', 'ku', 'ps', 'ur', 'yi']);

/** Which provider this deployment will use, or null when none is configured. */
const provider = () => {
  if (config.AWS_REGION) return 'aws';
  if (config.GOOGLE_TRANSLATE_API_KEY) return 'google';
  return null;
};

/** True when some translation provider is usable. */
const isConfigured = () => provider() !== null;

const staticLanguages = () =>
  LANGUAGES.map(({ code, label, rtl, speech, voice, translator }) => ({
    code,
    label,
    rtl,
    sourceSupported: true,
    targetSupported: true,
    transcriptionSupported: Boolean(speech),
    speechSynthesisSupported: Boolean(voice),
    translator,
  }));

/** AWS Translate's catalog is deployment-specific; cache it to avoid a call on every page load. */
const getSupportedLanguages = async () => {
  if (provider() !== 'aws') return staticLanguages();

  const cacheKey = config.AWS_REGION || '';
  if (languageCache && languageCacheKey === cacheKey && Date.now() < languageCacheExpiresAt) {
    return languageCache;
  }
  if (languageRequest && languageCacheKey === cacheKey) return languageRequest;

  languageCacheKey = cacheKey;
  languageRequest = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const awsLanguages = [];
      let nextToken;
      do {
        const response = await client.send(
          new ListLanguagesCommand({
            DisplayLanguageCode: 'en',
            ...(nextToken ? { NextToken: nextToken } : {}),
          }),
          { abortSignal: controller.signal }
        );
        awsLanguages.push(...(response.Languages || []));
        nextToken = response.NextToken;
      } while (nextToken);

      const knownLanguages = new Map(
        LANGUAGES.map((language) => [language.code.toLowerCase(), language])
      );
      const languages = awsLanguages
        .filter((language) => language.LanguageCode && language.LanguageName)
        .map((language) => {
          const code = language.LanguageCode;
          const known = knownLanguages.get(code.toLowerCase());
          return {
            code,
            label: language.LanguageName,
            rtl: known?.rtl ?? rtlCodes.has(code.split('-')[0].toLowerCase()),
            sourceSupported: true,
            targetSupported: true,
            transcriptionSupported: Boolean(known?.speech),
            speechSynthesisSupported: Boolean(known?.voice),
            translator: code,
          };
        })
        .sort((a, b) => a.label.localeCompare(b.label));

      if (!languages.length) throw unavailable();
      languageCache = languages;
      languageCacheExpiresAt = Date.now() + LANGUAGE_CACHE_MS;
      return languages;
    } catch (err) {
      if (err && err.code === 'TRANSLATION_UNAVAILABLE') throw err;
      console.error(`[AI] AWS Translate language lookup failed: ${err && err.name ? err.name : 'unknown error'}`);
      throw unavailable();
    } finally {
      clearTimeout(timer);
      languageRequest = null;
    }
  })();
  return languageRequest;
};

const isLanguageSupported = async (code, direction = 'target') => {
  if (typeof code !== 'string') return false;
  const canonicalCode = getLanguage(code)?.code || code.trim();
  const language = (await getSupportedLanguages()).find(
    (candidate) => candidate.code === canonicalCode
  );
  return Boolean(language && (direction === 'source' ? language.sourceSupported : language.targetSupported));
};

const findSupportedLanguage = async (code, direction) => {
  if (typeof code !== 'string') return null;
  const canonicalCode = getLanguage(code)?.code || code.trim();
  const language = (await getSupportedLanguages()).find(
    (candidate) => candidate.code === canonicalCode
  );
  if (!language || !(direction === 'source' ? language.sourceSupported : language.targetSupported)) return null;
  return language;
};

const notConfigured = () =>
  ApiError.of(
    503,
    'TRANSLATION_NOT_CONFIGURED',
    'Translation is not configured. Set AWS_REGION and AWS credentials, or GOOGLE_TRANSLATE_API_KEY.'
  );

/** Shared failure for anything that goes wrong at the provider. */
const unavailable = () =>
  ApiError.of(503, 'TRANSLATION_UNAVAILABLE', 'Translation is temporarily unavailable.');

/** fetch with a hard deadline, so a hung provider cannot hold the request open. */
const fetchWithTimeout = async (url, options) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch {
    throw unavailable();
  } finally {
    clearTimeout(timer);
  }
};

/** AWS Translate SDK call with a hard deadline. */
const translateWithAws = async (text, from, to) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await client.send(
      new TranslateTextCommand({
        Text: text,
        SourceLanguageCode: from,
        TargetLanguageCode: to,
      }),
      { abortSignal: controller.signal }
    );
    if (typeof response.TranslatedText !== 'string') throw unavailable();
    return response.TranslatedText;
  } catch (err) {
    if (err && err.code === 'TRANSLATION_UNAVAILABLE') throw err;
    console.error(`[AI] AWS Translate failed: ${err && err.name ? err.name : 'unknown error'}`);
    throw unavailable();
  } finally {
    clearTimeout(timer);
  }
};

/** Google Cloud Translation v2, key as a query parameter. */
const translateWithGoogle = async (text, from, to) => {
  const url = `https://translation.googleapis.com/language/translate/v2?key=${encodeURIComponent(
    config.GOOGLE_TRANSLATE_API_KEY
  )}`;

  const response = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: text, source: from, target: to, format: 'text' }),
  });

  if (!response.ok) {
    console.error(`[AI] Google Translate failed with HTTP ${response.status}`);
    throw unavailable();
  }

  const data = await response.json().catch(() => null);
  const translated = data?.data?.translations?.[0]?.translatedText;
  if (typeof translated !== 'string') throw unavailable();
  return translated;
};

/**
 * Translate one finalised utterance.
 *
 * @param   {string} text        Text to translate (a completed sentence, not a partial).
 * @param   {string} sourceCode  App-level language code, e.g. 'en'.
 * @param   {string} targetCode  App-level language code, e.g. 'ur'.
 * @returns {Promise<string>}    The translated text, and nothing else.
 * @throws  {ApiError} 400 for bad input, 503 when unconfigured or unavailable.
 */
const translateText = async (text, sourceCode, targetCode) => {
  const which = provider();
  if (!which) throw notConfigured();

  if (typeof text !== 'string' || !text.trim()) {
    throw ApiError.of(400, 'TRANSLATION_EMPTY_TEXT', 'There is no text to translate.');
  }
  if (text.length > MAX_INPUT_CHARS) {
    throw ApiError.of(
      400,
      'TRANSLATION_TEXT_TOO_LONG',
      `Text must be ${MAX_INPUT_CHARS} characters or fewer.`
    );
  }

  const knownSource = getLanguage(sourceCode);
  const knownTarget = getLanguage(targetCode);
  if (knownSource && knownTarget && knownSource.code === knownTarget.code) return text;

  const [source, target] = await Promise.all([
    findSupportedLanguage(sourceCode, 'source'),
    findSupportedLanguage(targetCode, 'target'),
  ]);
  if (!source || !target) {
    throw ApiError.of(400, 'LANGUAGE_UNSUPPORTED', 'That language is not supported.');
  }

  // Same language in and out: the round-trip would cost money and return the
  // input. Short-circuit so callers do not have to special-case it.
  if (source.code === target.code) return text;

  const translate = which === 'aws' ? translateWithAws : translateWithGoogle;
  return translate(text.trim(), source.translator, target.translator);
};

const clearLanguageCache = () => {
  languageCache = null;
  languageCacheKey = null;
  languageCacheExpiresAt = 0;
  languageRequest = null;
};

module.exports = {
  isConfigured,
  translateText,
  provider,
  getSupportedLanguages,
  isLanguageSupported,
  MAX_INPUT_CHARS,
  _client: client,
  _clearLanguageCache: clearLanguageCache,
};
