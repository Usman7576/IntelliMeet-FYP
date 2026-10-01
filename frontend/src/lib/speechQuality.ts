/**
 * ============================================================
 * Recognition result quality gate
 * ============================================================
 * Decides whether a finalised recognition result is trustworthy enough to
 * display, translate, or speak.
 *
 * ABOUT THE CONFIDENCE THRESHOLD — READ THIS BEFORE TUNING
 * --------------------------------------------------------
 * A numeric confidence is NOT available from TranslationRecognizer. Measured
 * against Azure eastasia with this project's key, on identical audio:
 *
 *   TranslationRecognizer + OutputFormat.Detailed
 *       raw JSON -> {"RecognitionStatus":"Success","Text":"Hello, how are you
 *       today?","Confidence":0,...}            <- flat 0, and no NBest array
 *
 *   SpeechRecognizer      + OutputFormat.Detailed
 *       raw JSON -> NBest[0].Confidence = 0.9376501
 *
 * So a naive `confidence < 0.6 -> drop` rule applied to translation results
 * would discard EVERY utterance and look like a totally broken feature. The
 * threshold below is therefore applied only when a real numeric confidence is
 * present (i.e. if you ever switch back to SpeechRecognizer), and the actual
 * filtering for translation results is done on signals that do exist.
 *
 * Those signals, and why each earns its place:
 *   - reason: Azure reports NoMatch for non-speech. Measured: pure silence,
 *     white noise at amplitude 0.02 and 0.15, a 440 Hz tone, a 1 kHz tone and
 *     a clipped filler word ALL returned NoMatch with empty text. Azure's own
 *     segmentation is already a strong non-speech rejector.
 *   - empty text: NoMatch arrives as "", and translating nothing costs money.
 *   - length: a one-character "final" is nearly always a fragment.
 *   - speech rate: a long audio segment that yielded almost no text usually
 *     means the recogniser was straining against noise rather than speech.
 * ============================================================
 */

export interface RecognitionCandidate {
  /** Recognised text in the source language. */
  text: string
  /** Azure ResultReason, compared numerically against the SDK's enum. */
  reason: number
  /** Length of the audio segment in milliseconds. */
  durationMs: number
  /**
   * Numeric acoustic confidence in 0..1, or null when the recogniser does not
   * supply one (always null for TranslationRecognizer — see the note above).
   */
  confidence: number | null
}

export interface QualityOptions {
  /** Applied ONLY when `confidence` is a real number. */
  minConfidence: number
  /** Shorter finals than this are treated as fragments. */
  minChars: number
  /** Ignore results from segments too short to contain a word. */
  minDurationMs: number
  /**
   * Minimum characters per second of audio. Catches the "two seconds of noise
   * produced the word 'uh'" case that length alone lets through.
   */
  minCharsPerSecond: number
}

export const DEFAULT_QUALITY: QualityOptions = {
  minConfidence: 0.6,
  minChars: 2,
  minDurationMs: 200,
  minCharsPerSecond: 1.5,
}

export type RejectReason =
  | 'not-speech'
  | 'empty'
  | 'too-short'
  | 'too-brief'
  | 'sparse-speech'
  | 'low-confidence'

export interface QualityVerdict {
  accepted: boolean
  reason?: RejectReason
  /** Human-readable, for the [AI] debug log. Never shown to the user. */
  detail?: string
}

/**
 * @param candidate       the finalised result
 * @param recognizedSpeechReasons ResultReason values that count as real speech
 *        — pass [sdk.ResultReason.RecognizedSpeech, sdk.ResultReason.TranslatedSpeech].
 *        Injected rather than imported so this module stays free of the 1 MB
 *        Speech SDK and remains unit-testable.
 */
export function assessRecognition(
  candidate: RecognitionCandidate,
  recognizedSpeechReasons: number[],
  options: Partial<QualityOptions> = {}
): QualityVerdict {
  const o = { ...DEFAULT_QUALITY, ...options }

  if (!recognizedSpeechReasons.includes(candidate.reason)) {
    return { accepted: false, reason: 'not-speech', detail: `reason=${candidate.reason}` }
  }

  const text = (candidate.text || '').trim()
  if (!text) return { accepted: false, reason: 'empty' }

  if (text.length < o.minChars) {
    return { accepted: false, reason: 'too-short', detail: `${text.length} chars` }
  }

  if (candidate.durationMs > 0 && candidate.durationMs < o.minDurationMs) {
    return { accepted: false, reason: 'too-brief', detail: `${candidate.durationMs}ms` }
  }

  // Only meaningful once the segment is long enough for the ratio to settle;
  // a crisp one-word answer inside 400 ms must not be thrown away.
  if (candidate.durationMs >= 1000) {
    const charsPerSecond = text.length / (candidate.durationMs / 1000)
    if (charsPerSecond < o.minCharsPerSecond) {
      return {
        accepted: false,
        reason: 'sparse-speech',
        detail: `${charsPerSecond.toFixed(1)} chars/s over ${candidate.durationMs}ms`,
      }
    }
  }

  // Deliberately skipped when null: see the header note. Treating an absent
  // confidence as 0 would reject everything.
  if (candidate.confidence !== null && candidate.confidence < o.minConfidence) {
    return {
      accepted: false,
      reason: 'low-confidence',
      detail: candidate.confidence.toFixed(3),
    }
  }

  return { accepted: true }
}

/**
 * Pull a numeric confidence out of Azure's raw JSON payload, or null.
 *
 * Handles both shapes seen in practice: `NBest[0].Confidence` (SpeechRecognizer
 * with Detailed output) and a flat `Confidence` (TranslationRecognizer, which
 * reports a meaningless 0 — treated as absent, since a genuine 0.0 and "not
 * supplied" are indistinguishable here and the latter is what it really means).
 */
export function extractConfidence(rawJson: string | undefined | null): number | null {
  if (!rawJson) return null
  try {
    const parsed = JSON.parse(rawJson)
    const nbest = Array.isArray(parsed?.NBest) ? parsed.NBest[0]?.Confidence : undefined
    if (typeof nbest === 'number' && nbest > 0) return nbest
    if (typeof parsed?.Confidence === 'number' && parsed.Confidence > 0) return parsed.Confidence
    return null
  } catch {
    return null
  }
}
