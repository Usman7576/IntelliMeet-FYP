/**
 * ============================================================
 * Language & Voice Configuration (single source of truth)
 * ============================================================
 * The static table provides Transcribe and Polly mappings for the built-in
 * app languages. AWS Translate target languages are supplied by the backend
 * catalog when the room agent starts.
 *
 * AWS service codes differ from the stable app-level codes. Urdu remains
 * available for text translation, but AWS Transcribe Streaming and Polly do
 * not provide Urdu speech recognition or a Polly voice.
 *
 * The frontend mirrors the built-in capability mappings in
 * frontend/src/lib/languages.ts.
 * ============================================================
 */

/**
 * @typedef  {object} LanguageConfig
 * @property {string} code        App-level code. Matches the values already
 *                                stored in User.preferences and chosen in the
 *                                lobby, so existing data keeps working.
 * @property {string} label       Display name.
 * @property {string|null} speech AWS Transcribe language code, or null if unsupported.
 * @property {string} translator AWS Translate language code.
 * @property {string|null} voice AWS Polly voice ID, or null if unsupported.
 * @property {string|null} voiceEngine AWS Polly engine.
 * @property {string|null} voiceLanguage AWS Polly language code.
 * @property {boolean} rtl        Right-to-left script, for text rendering.
 */

/** @type {LanguageConfig[]} */
const LANGUAGES = [
  { code: 'en', label: 'English',  speech: 'en-US', translator: 'en', voice: 'Joanna', voiceEngine: 'neural', voiceLanguage: 'en-US', rtl: false },
  { code: 'ur', label: 'Urdu',     speech: null,    translator: 'ur', voice: null,     voiceEngine: null,     voiceLanguage: null,     rtl: true  },
  { code: 'ar', label: 'Arabic',   speech: 'ar-SA', translator: 'ar', voice: 'Zeina',  voiceEngine: 'standard', voiceLanguage: 'arb', rtl: true },
  { code: 'fr', label: 'French',   speech: 'fr-FR', translator: 'fr', voice: 'Lea',    voiceEngine: 'neural', voiceLanguage: 'fr-FR', rtl: false },
  { code: 'es', label: 'Spanish',  speech: 'es-ES', translator: 'es', voice: 'Lucia',  voiceEngine: 'neural', voiceLanguage: 'es-ES', rtl: false },
  { code: 'de', label: 'German',   speech: 'de-DE', translator: 'de', voice: 'Vicki',  voiceEngine: 'neural', voiceLanguage: 'de-DE', rtl: false },
  { code: 'zh', label: 'Chinese',  speech: 'zh-CN', translator: 'zh', voice: 'Zhiyu',  voiceEngine: 'neural', voiceLanguage: 'cmn-CN', rtl: false },
  { code: 'hi', label: 'Hindi',    speech: 'hi-IN', translator: 'hi', voice: 'Aditi',  voiceEngine: 'standard', voiceLanguage: 'hi-IN', rtl: false },
];

/** Fast lookup by app-level code. */
const BY_CODE = new Map(LANGUAGES.map((l) => [l.code, l]));

/** All supported app-level codes, e.g. ['en','ur',...]. */
const SUPPORTED_CODES = LANGUAGES.map((l) => l.code);

/**
 * Look up a language by its app-level code.
 * @param   {string} code
 * @returns {LanguageConfig | null} null when unsupported — callers turn that
 *          into a 400 rather than silently guessing a language.
 */
const getLanguage = (code) =>
  (typeof code === 'string' && BY_CODE.get(code.toLowerCase().trim())) || null;

/** True when `code` is a language this deployment supports. */
const isSupported = (code) => getLanguage(code) !== null;
const isSpeechRecognitionSupported = (code) => Boolean(getLanguage(code)?.speech);
const isSpeechSynthesisSupported = (code) => Boolean(getLanguage(code)?.voice);

module.exports = {
  LANGUAGES,
  SUPPORTED_CODES,
  getLanguage,
  isSupported,
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
};
