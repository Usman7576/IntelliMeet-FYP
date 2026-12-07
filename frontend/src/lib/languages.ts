/**
 * ============================================================
 * Static speech & voice mappings (frontend mirror)
 * ============================================================
 * Mirrors the fixed capability mappings in backend/config/languages.js.
 * Meeting language choices are fetched from /api/ai/config; this table keeps
 * existing stored codes and Transcribe/Polly capabilities available locally.
 *
 * AWS service codes differ from the stable app-level codes. Urdu remains
 * available for text translation, but AWS Transcribe Streaming and Polly do
 * not provide Urdu speech recognition or a Polly voice.
 * ============================================================
 */

export interface LanguageConfig {
  /** App-level code, as stored in preferences: 'en', 'ur', … */
  code: string
  label: string
  /** AWS Transcribe Streaming language code, or null when unsupported. */
  speech: string | null
  /** AWS Polly voice ID, or null when no voice is available. */
  voice: string | null
  /** AWS Polly engine used for this voice. */
  voiceEngine: 'standard' | 'neural' | null
  /** AWS Polly language code, which can differ from the app code. */
  voiceLanguage: string | null
  /** Right-to-left script — the transcript UI sets `dir` from this. */
  rtl: boolean
  /**
   * Language code AWS Translate expects. Mirrors `translator` in
   * backend/config/languages.js.
   */
  translation: string
}

export interface AvailableLanguage {
  code: string
  label: string
  rtl: boolean
  transcriptionSupported: boolean
  speechSynthesisSupported: boolean
  translationSupported: boolean
}

export function sharedMeetingLanguages(languages: AvailableLanguage[]): AvailableLanguage[] {
  return languages.filter(
    (language) => language.transcriptionSupported && language.translationSupported
  )
}

export const LANGUAGES: LanguageConfig[] = [
  { code: 'en', label: 'English', speech: 'en-US', voice: 'Joanna', voiceEngine: 'neural', voiceLanguage: 'en-US', rtl: false, translation: 'en' },
  { code: 'ur', label: 'Urdu', speech: null, voice: null, voiceEngine: null, voiceLanguage: null, rtl: true, translation: 'ur' },
  { code: 'ar', label: 'Arabic', speech: 'ar-SA', voice: 'Zeina', voiceEngine: 'standard', voiceLanguage: 'arb', rtl: true, translation: 'ar' },
  { code: 'fr', label: 'French', speech: 'fr-FR', voice: 'Lea', voiceEngine: 'neural', voiceLanguage: 'fr-FR', rtl: false, translation: 'fr' },
  { code: 'es', label: 'Spanish', speech: 'es-ES', voice: 'Lucia', voiceEngine: 'neural', voiceLanguage: 'es-ES', rtl: false, translation: 'es' },
  { code: 'de', label: 'German', speech: 'de-DE', voice: 'Vicki', voiceEngine: 'neural', voiceLanguage: 'de-DE', rtl: false, translation: 'de' },
  { code: 'zh', label: 'Chinese', speech: 'zh-CN', voice: 'Zhiyu', voiceEngine: 'neural', voiceLanguage: 'cmn-CN', rtl: false, translation: 'zh' },
  { code: 'hi', label: 'Hindi', speech: 'hi-IN', voice: 'Aditi', voiceEngine: 'standard', voiceLanguage: 'hi-IN', rtl: false, translation: 'hi' },
]

function includeCurrentLanguage(options: AvailableLanguage[], code: string): AvailableLanguage[] {
  if (!code || options.some((language) => language.code === code)) return options
  const known = LANGUAGES.find((language) => language.code === code)
  return [
    ...options,
    {
      code,
      label: known?.label || code,
      rtl: known?.rtl || false,
      transcriptionSupported: Boolean(known?.speech),
      speechSynthesisSupported: Boolean(known?.voice),
      translationSupported: false,
    },
  ]
}

export function selectableLanguages(
  languages: AvailableLanguage[],
  capability: 'transcriptionSupported' | 'translationSupported',
  selectedCode: string
): AvailableLanguage[] {
  const options = languages.filter((language) => language[capability])
  if (!selectedCode || options.some((language) => language.code === selectedCode)) return options

  const selected = languages.find((language) => language.code === selectedCode)
  return selected ? [...options, selected] : includeCurrentLanguage(options, selectedCode)
}

const BY_CODE = new Map(LANGUAGES.map((l) => [l.code, l]))

const LEGACY_CODE_ALIASES: Record<string, string> = {
  'zh-hans': 'zh',
}

/** Falls back to English rather than throwing — a stale stored code must not break the room. */
export function getLanguage(code: string | null | undefined): LanguageConfig {
  const normalized = code?.trim().toLowerCase()
  const appCode = normalized ? LEGACY_CODE_ALIASES[normalized] || normalized : null
  return (appCode && BY_CODE.get(appCode)) || LANGUAGES[0]
}

/** Display name for a code, for labels and transcript rows. */
export function languageLabel(code: string | null | undefined): string {
  return getLanguage(code).label
}
