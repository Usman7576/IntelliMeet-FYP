import { useCallback, useEffect, useRef, useState } from 'react'
import { loadSpeechSDK, createSpeechConfig, invalidateSpeechToken } from '@/lib/speechClient'
import { getLanguage } from '@/lib/languages'
import { createPcmStreamPlayer, type PcmStreamPlayer } from '@/lib/audioSink'

/**
 * ============================================================
 * Azure Neural TTS — warm connection, streaming playback
 * ============================================================
 * Two measurements drove this design. Both against Azure eastasia with this
 * project's credentials:
 *
 *  1. CONNECTION REUSE IS WORTH ~4x.
 *       a fresh SpeechSynthesizer per utterance : 2554, 1711, 2163, 2443 ms
 *                                                 to first audio
 *       ONE synthesizer reused across utterances: 2629, 511, 508, 540 ms
 *     The first call pays ~2.6 s of websocket setup; every later call on the
 *     warm connection costs ~0.5 s. So the synthesizer is built ONCE per
 *     language and kept, and it is pre-warmed the moment the feature is
 *     switched on, which moves that one-off cost off the critical path.
 *
 *  2. SYNTHESIS ARRIVES IN CHUNKS.
 *     A standalone synthesizer raises ~29 `synthesizing` events, the first at
 *     ~510 ms (warm) and the rest over the following second. Waiting for
 *     completion wastes that head start, so chunks are streamed straight into
 *     a PCM sink (lib/audioSink.ts) and playback begins on the first one.
 *
 * Raw 16 kHz 16-bit mono PCM is requested deliberately: it needs no decoding
 * before Web Audio can schedule it, and it measured fastest both to first
 * chunk (1665 ms cold, vs 2261 ms for the default format) and to completion
 * (5767 ms vs 14401 ms).
 * ============================================================
 */

/** Matches SpeechSynthesisOutputFormat.Raw16Khz16BitMonoPcm. */
const TTS_SAMPLE_RATE = 16000

/** How long after audio ends to keep suppressing recognition, for room echo. */
const ECHO_TAIL_MS = 400

interface QueueItem {
  text: string
  languageCode: string
}

export function useTextToSpeech(enabled: boolean) {
  const [isSpeaking, setIsSpeaking] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const contextRef = useRef<AudioContext | null>(null)
  /** One synthesizer per language, kept warm for the life of the meeting. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const synthesizers = useRef<Map<string, any>>(new Map())
  const playerRef = useRef<PcmStreamPlayer | null>(null)
  const queueRef = useRef<QueueItem[]>([])
  const drainingRef = useRef(false)
  /** Epoch ms until which recognition results should be discarded. */
  const suppressUntilRef = useRef(0)

  /** Lazily created; browsers block audio until a gesture, so this may start suspended. */
  const audioContext = useCallback((): AudioContext => {
    if (!contextRef.current) {
      contextRef.current = new AudioContext({ sampleRate: TTS_SAMPLE_RATE })
    }
    return contextRef.current
  }, [])

  /** True while our own audio is audible (plus a short tail for room echo). */
  const isOutputAudible = useCallback(() => Date.now() < suppressUntilRef.current, [])

  /**
   * Get (or build) the warm synthesizer for a language.
   * `null` audioConfig keeps the SDK from touching the speakers itself — we
   * own playback so we can stream, stop, and gate on it.
   */
  const getSynthesizer = useCallback(async (languageCode: string) => {
    const existing = synthesizers.current.get(languageCode)
    if (existing) return existing

    const sdk = await loadSpeechSDK()
    const config = await createSpeechConfig(sdk)
    config.speechSynthesisVoiceName = getLanguage(languageCode).voice
    config.speechSynthesisOutputFormat = sdk.SpeechSynthesisOutputFormat.Raw16Khz16BitMonoPcm

    const synthesizer = new sdk.SpeechSynthesizer(config, null as never)
    synthesizers.current.set(languageCode, synthesizer)

    // Constructing a synthesiser opens NO connection — it would connect on the
    // first sentence, which then pays the full setup cost. Measured against
    // Azure eastasia: constructed-and-waited 2682/2861 ms to first audio, no
    // better than cold, versus 458/546 ms after openConnection(). Without this
    // line the "prewarm" warmed nothing.
    sdk.Connection.fromSynthesizer(synthesizer).openConnection(
      () => console.log(`[AI] TTS connection opened for ${languageCode}`),
      (err: string) => console.warn(`[AI] TTS pre-connect failed for ${languageCode}: ${err}`)
    )
    return synthesizer
  }, [])

  /** Speak one item, streaming chunks into the sink as they arrive. */
  const playOne = useCallback(
    async ({ text, languageCode }: QueueItem) => {
      const sdk = await loadSpeechSDK()
      const synthesizer = await getSynthesizer(languageCode)

      const context = audioContext()
      if (context.state === 'suspended') {
        try {
          await context.resume()
        } catch {
          /* needs a user gesture; the room surfaces that separately */
        }
      }

      const player = createPcmStreamPlayer(context, {
        sampleRate: TTS_SAMPLE_RATE,
        onStarted: () => console.log('[AI] TTS playback started (first chunk)'),
      })
      playerRef.current = player

      // Hold suppression open across synthesis AND playback, so anything the
      // mic hears in that window is discarded rather than re-translated.
      suppressUntilRef.current = Date.now() + 30_000

      // Streamed chunks. Assigning per call is required: the handler closes
      // over THIS utterance's player.
      synthesizer.synthesizing = (_s: unknown, e: { result?: { audioData?: ArrayBuffer } }) => {
        const audio = e.result?.audioData
        if (audio && audio.byteLength > 0) player.push(audio)
      }

      try {
        await new Promise<void>((resolve, reject) => {
          synthesizer.speakTextAsync(
            text,
            (result: { reason: number; errorDetails?: string }) => {
              if (result.reason === sdk.ResultReason.SynthesizingAudioCompleted) resolve()
              else reject(new Error(result.errorDetails || 'Synthesis failed'))
            },
            (err: unknown) => reject(new Error(String(err)))
          )
        })
        // Let the tail of the queued audio actually play out.
        await player.end()
      } finally {
        synthesizer.synthesizing = undefined
        playerRef.current = null
        suppressUntilRef.current = Date.now() + ECHO_TAIL_MS
      }
    },
    [audioContext, getSynthesizer]
  )

  /** Play queued items one at a time, so translations never overlap. */
  const drain = useCallback(async () => {
    if (drainingRef.current) return
    drainingRef.current = true
    setIsSpeaking(true)

    try {
      while (queueRef.current.length > 0) {
        const item = queueRef.current.shift()!
        try {
          await playOne(item)
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          console.error('[AI] TTS failed:', message)

          if (/401|forbidden|token|auth/i.test(message)) {
            // The cached token died; drop it AND the synthesizers built on it,
            // so the next utterance reconnects with a fresh one.
            invalidateSpeechToken()
            for (const s of synthesizers.current.values()) {
              try {
                s.close()
              } catch {
                /* already closed */
              }
            }
            synthesizers.current.clear()
          }

          // A TTS failure must not hide the translation. The caller has
          // already displayed the text; surface only the voice problem.
          setError('Voice playback unavailable. Text translation is still shown.')
        }
      }
    } finally {
      drainingRef.current = false
      setIsSpeaking(false)
    }
  }, [playOne])

  /** Queue a translated line for speech. No-op when voice output is off. */
  const speak = useCallback(
    (text: string, languageCode: string) => {
      if (!enabled) return
      const trimmed = text.trim()
      if (!trimmed) return

      queueRef.current.push({ text: trimmed, languageCode })
      void drain()
    },
    [enabled, drain]
  )

  /**
   * Open the connection before it is needed, so the ~2.6 s cold-start lands
   * while the user is still reading the panel rather than on their first
   * translated sentence.
   */
  const prewarm = useCallback(
    (languageCode: string) => {
      if (!enabled) return
      void getSynthesizer(languageCode).catch(() => {
        /* a failed pre-warm is not worth surfacing; the real attempt will report */
      })
    },
    [enabled, getSynthesizer]
  )

  /** Stop immediately and drop anything pending. */
  const stop = useCallback(() => {
    queueRef.current = []
    playerRef.current?.stop()
    playerRef.current = null
    suppressUntilRef.current = 0
    setIsSpeaking(false)
  }, [])

  // Switching voice output off mid-sentence must go quiet at once.
  useEffect(() => {
    if (!enabled) stop()
  }, [enabled, stop])

  // Release the warm connections and the AudioContext on unmount. Without
  // this, leaving and rejoining a meeting leaks a websocket per language.
  useEffect(() => {
    return () => {
      playerRef.current?.stop()
      for (const s of synthesizers.current.values()) {
        try {
          s.close()
        } catch {
          /* already closed */
        }
      }
      synthesizers.current.clear()
      contextRef.current?.close().catch(() => {})
      contextRef.current = null
    }
  }, [])

  return {
    speak,
    stop,
    prewarm,
    isSpeaking,
    isOutputAudible,
    error,
    clearError: () => setError(null),
  }
}
