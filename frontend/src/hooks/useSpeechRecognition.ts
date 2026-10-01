import { useEffect, useRef } from 'react'
import {
  loadSpeechSDK,
  createTranslationConfig,
  invalidateSpeechToken,
} from '@/lib/speechClient'
import { getLanguage } from '@/lib/languages'
import { describeApiError } from '@/lib/api'
import {
  createVadWorkletUrl,
  revokeVadWorkletUrl,
  WORKLET_URL_PROPERTY,
  type VadOptions,
} from '@/lib/audioGate'
import { assessRecognition, extractConfidence, type QualityOptions } from '@/lib/speechQuality'

/**
 * ============================================================
 * Real-time speech recognition + translation on the EXISTING meeting mic
 * ============================================================
 * Streams the local LiveKit microphone track to Azure and reports interim and
 * final results as the user speaks. No recording, no file, no upload:
 * `AudioConfig.fromStreamInput` takes a live MediaStream.
 *
 * The ingestion chain, in order:
 *
 *   LiveKit mic track — already echo-cancelled, noise-suppressed and
 *   auto-gain-controlled by the browser (lib/livekit.ts audioCaptureDefaults)
 *     -> Azure SDK's 16 kHz mono AudioContext   (resampling happens ONCE here)
 *       -> VAD gate (lib/audioGate.ts) — only speech passes; silence is
 *          emitted as zero frames so segmentation still works
 *         -> Int16 conversion + 100 ms framing (SDK)
 *           -> TranslationRecognizer, continuous
 *             -> quality gate (lib/speechQuality.ts)
 *               -> onFinal
 *
 * WHY TranslationRecognizer RATHER THAN SpeechRecognizer + a translate call:
 * one streaming session instead of a round-trip per utterance, and — verified
 * against this project's credentials — it needs only the SPEECH resource, so
 * translation works without an Azure Translator key.
 *
 * WHY IT REUSES THE LIVEKIT TRACK:
 * a second getUserMedia would be a second device handle — another permission
 * surface, double CPU, and on some hardware an outright device conflict.
 * Wrapping the published track in a fresh MediaStream is a read-only tap;
 * LiveKit keeps publishing exactly as before. Same pattern as the mic level
 * meter (useAudioLevel.ts:33).
 *
 * TWO LIVEKIT BEHAVIOURS DRIVE THE LIFECYCLE:
 *   - Muting only sets `track.enabled = false` on the SAME track, so the
 *     recogniser stays attached and hears silence. Nothing to do.
 *   - Switching input device REPLACES the track. The caller passes the new one
 *     in and the effect below rebuilds around it.
 * ============================================================
 */

/**
 * How long a pause may last before Azure closes the phrase.
 *
 * Azure's default is ~500 ms, which cuts conversational speech mid-sentence
 * ("so the thing is... [cut] ...we need to decide"), producing fragments that
 * each cost a translation and read badly. 800 ms rides over natural
 * within-sentence pauses while still feeling responsive. Documented range is
 * 100–5000 ms.
 */
const SEGMENTATION_SILENCE_MS = '800'

/**
 * How long Azure waits for speech to begin before reporting NoMatch.
 *
 * Generous on purpose: with a VAD gate in front, quiet stretches are normal
 * and every timeout is a NoMatch event we would only discard. This keeps the
 * event stream quiet without affecting responsiveness once speech starts.
 */
const INITIAL_SILENCE_MS = '10000'

interface Options {
  /** Master switch. False tears everything down and releases the connection. */
  enabled: boolean
  /** App-level language code the speaker is talking in, e.g. 'en'. */
  languageCode: string
  /** App-level language code to translate into, e.g. 'ur'. */
  targetLanguageCode: string
  /** Live microphone track from LiveKit, or null when unavailable. */
  micTrack: MediaStreamTrack | null
  /**
   * Fires repeatedly as a sentence forms, with the partial TRANSLATION
   * alongside the partial source text.
   *
   * Measured: partials carry translations for every target language, and the
   * first one lands roughly 1.2 s BEFORE the speaker stops talking. Showing
   * them is the single largest perceived-latency win available — the
   * listener reads along live instead of waiting ~600 ms after end of
   * speech for the final. Never spoken aloud and never re-translated: they
   * are already translated, and they change several times per second.
   */
  onInterim: (text: string, translation: string | null) => void
  /**
   * Fires once per accepted utterance.
   * @param text        recognised source-language text
   * @param translation Azure's translation, or null if it did not supply one
   */
  onFinal: (text: string, translation: string | null) => void
  /** Human-readable failure, suitable for showing in the panel. */
  onError: (message: string) => void
  /**
   * Consulted when a result arrives. Return true to discard it — used to drop
   * anything recognised while our own TTS is audible, which is what stops
   * translated speech being re-recognised and translated again.
   */
  shouldDiscard?: () => boolean
  /** Override VAD tuning; see DEFAULT_VAD. */
  vad?: Partial<VadOptions>
  /** Override result-quality tuning; see DEFAULT_QUALITY. */
  quality?: Partial<QualityOptions>
}

export function useSpeechRecognition({
  enabled,
  languageCode,
  targetLanguageCode,
  micTrack,
  onInterim,
  onFinal,
  onError,
  shouldDiscard,
  vad,
  quality,
}: Options): void {
  // Callbacks live in refs so a parent re-render (new function identities every
  // time) cannot tear down and rebuild the recogniser — that would drop audio
  // mid-sentence.
  const handlers = useRef({ onInterim, onFinal, onError, shouldDiscard })
  handlers.current = { onInterim, onFinal, onError, shouldDiscard }

  const tuning = useRef({ vad, quality })
  tuning.current = { vad, quality }

  useEffect(() => {
    if (!enabled || !micTrack) return

    let disposed = false
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let recognizer: any = null
    let workletUrl: string | null = null

    const start = async () => {
      try {
        const sdk = await loadSpeechSDK()
        if (disposed) return

        const source = getLanguage(languageCode)
        const target = getLanguage(targetLanguageCode)

        const config = await createTranslationConfig(sdk, source.speech, [target.translation])
        if (disposed) return

        // Continuous conversation tuning. Must be set BEFORE constructing the
        // recogniser — the values are read when the connection is built.
        config.setProperty(sdk.PropertyId.Speech_SegmentationSilenceTimeoutMs, SEGMENTATION_SILENCE_MS)
        config.setProperty(sdk.PropertyId.SpeechServiceConnection_InitialSilenceTimeoutMs, INITIAL_SILENCE_MS)

        // A live tap on the published track. `new MediaStream([track])` does
        // not clone or consume it, so LiveKit is unaffected.
        const audioConfig = sdk.AudioConfig.fromStreamInput(new MediaStream([micTrack]))

        // Swap the SDK's pass-through worklet for the VAD gate. This is the
        // whole ingestion layer: see lib/audioGate.ts for why it sits here.
        workletUrl = createVadWorkletUrl(tuning.current.vad)
        audioConfig.setProperty(WORKLET_URL_PROPERTY, workletUrl)

        recognizer = new sdk.TranslationRecognizer(config, audioConfig)

        // Reasons that count as genuine speech. Passed in so speechQuality.ts
        // needs no dependency on the 1 MB SDK.
        const speechReasons = [sdk.ResultReason.TranslatedSpeech, sdk.ResultReason.RecognizedSpeech]

        // Interim: the sentence so far. Frequent, free, display-only — never
        // translated, which is what keeps the API bill proportional to speech
        // rather than to keystrokes.
        recognizer.recognizing = (
          _s: unknown,
          e: { result: { text: string; translations?: { get(l: string): string | undefined } } }
        ) => {
          if (disposed) return
          const text = e.result?.text?.trim()
          if (!text) return
          // Free: the same event already carries the partial translation, so
          // this costs no extra call and no extra latency.
          const partial = e.result.translations?.get(target.translation)?.trim() || null
          handlers.current.onInterim(text, partial)
        }

        recognizer.recognized = (
          _s: unknown,
          e: {
            result: {
              reason: number
              text: string
              duration?: number
              translations?: { get(lang: string): string | undefined }
              properties?: { getProperty(id: unknown): string | undefined }
            }
          }
        ) => {
          if (disposed) return
          const result = e.result
          if (!result) return

          const rawJson = result.properties?.getProperty(
            sdk.PropertyId.SpeechServiceResponse_JsonResult
          )

          const verdict = assessRecognition(
            {
              text: result.text || '',
              reason: result.reason,
              // Azure durations are in 100-nanosecond ticks.
              durationMs: Math.round((result.duration || 0) / 10000),
              confidence: extractConfidence(rawJson),
            },
            speechReasons,
            tuning.current.quality
          )

          if (!verdict.accepted) {
            // Logged, not surfaced: a rejected result is the system working.
            console.log(
              `[AI] Discarded result (${verdict.reason}${verdict.detail ? ': ' + verdict.detail : ''})`
            )
            return
          }

          if (handlers.current.shouldDiscard?.()) {
            console.log('[AI] Discarded a result recognised during TTS playback')
            return
          }

          const text = result.text.trim()
          const translation = result.translations?.get(target.translation)?.trim() || null

          console.log(
            `[AI] Final transcript accepted (${text.length} chars, translation ${translation ? 'included' : 'absent'})`
          )
          handlers.current.onFinal(text, translation)
        }

        recognizer.canceled = (
          _s: unknown,
          e: { reason: number; errorCode: number; errorDetails?: string }
        ) => {
          if (disposed) return
          if (e.reason !== sdk.CancellationReason.Error) return

          console.error('[AI] Recognition canceled:', e.errorDetails)

          // An expired or rejected token is the one failure worth recovering
          // from automatically: drop it so the next start fetches a new one.
          if (e.errorCode === sdk.CancellationErrorCode.AuthenticationFailure) {
            invalidateSpeechToken()
          }
          handlers.current.onError('Speech recognition unavailable. Please try again.')
        }

        await new Promise<void>((resolve, reject) => {
          recognizer.startContinuousRecognitionAsync(resolve, reject)
        })

        if (disposed) return
        console.log(
          `[AI] Speech recognition started (${source.speech} -> ${target.translation}, VAD gate active)`
        )
      } catch (err) {
        if (disposed) return
        console.error('[AI] Failed to start recognition:', err)
        // describeApiError turns a 503 SPEECH_NOT_CONFIGURED into the real
        // reason rather than a generic failure.
        handlers.current.onError(describeApiError(err))
      }
    }

    void start()

    return () => {
      disposed = true
      const releaseWorklet = () => {
        revokeVadWorkletUrl(workletUrl)
        workletUrl = null
      }

      if (!recognizer) {
        releaseWorklet()
        return
      }

      // Stop before close, or the SDK logs an error about closing an active
      // recogniser. Failures here are terminal-state noise: we are tearing
      // down regardless.
      const finish = () => {
        try {
          recognizer.close()
        } catch {
          /* already closed */
        }
        releaseWorklet()
        console.log('[AI] Speech recognition stopped')
      }

      try {
        recognizer.stopContinuousRecognitionAsync(finish, finish)
      } catch {
        finish()
      }
    }
    // `micTrack` identity changes when LiveKit restarts the track on a device
    // switch, which is exactly when the recogniser must be rebuilt.
  }, [enabled, languageCode, targetLanguageCode, micTrack])
}
