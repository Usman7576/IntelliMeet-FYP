import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Track, RoomEvent, TrackEvent, type Room, type RemoteParticipant } from 'livekit-client'
import { useSpeechRecognition } from './useSpeechRecognition'
import { useAudioRouting } from './useAudioRouting'
import { decideRouting, type SpeakerPresenceInfo } from '@/lib/routingPolicy'
import { useTextToSpeech } from './useTextToSpeech'
import { aiApi, describeApiError, type AiConfig } from '@/lib/api'
import { getLanguage } from '@/lib/languages'

/**
 * ============================================================
 * AI translation orchestrator
 * ============================================================
 * Owns the whole pipeline and all of its state:
 *
 *   my mic ─ STT ─→ my final utterance ─→ data channel (topic "transcript")
 *                                              │
 *   someone else's utterance ←─────────────────┘
 *        └─→ translate into MY target language ─→ display ─→ TTS to MY speakers
 *
 * The design point worth stating: translation and speech happen on the
 * RECEIVING side. Each participant recognises their own speech once and
 * broadcasts plain text; each listener translates that text into the one
 * language they personally chose. Three listeners wanting three languages
 * cost three translations, not nine, and nobody pays for a language nobody
 * selected. It also means your own words are never translated or spoken back
 * at you, which removes the most obvious feedback path by construction.
 * ============================================================
 */

export interface TranscriptLine {
  id: string
  /** Display name of whoever spoke. */
  speaker: string
  /** True when this is the local user — their own speech is not translated. */
  isLocal: boolean
  /** Language the speaker was talking in. */
  sourceLang: string
  /**
   * Language this line was translated INTO — the local user's choice at the
   * moment it arrived. Stored per line so that changing the target language
   * mid-meeting does not retroactively mislabel (or re-render right-to-left)
   * lines that were already translated into the previous language.
   */
  targetLang: string
  original: string
  translated: string | null
  /**
   * draft   — a live partial; will be replaced when the final arrives
   * pending — final text shown, translation still being fetched
   * done    — settled
   * failed  — translation unavailable; the original is still shown
   */
  status: 'draft' | 'pending' | 'done' | 'failed'
}

/** Wire format for the "transcript" data-channel topic. */
interface TranscriptPacket {
  text: string
  lang: string
  /**
   * Translation the SPEAKER's recogniser already produced, and the language
   * it is in. TranslationRecognizer returns this for free in the same
   * streaming session, so a listener whose target language happens to match
   * can render it immediately — no second API call, no extra cost, no extra
   * latency. Listeners wanting a different language fall back to
   * POST /api/ai/translate. Optional, so older packets still parse.
   */
  tr?: string
  trLang?: string
  /**
   * True for a live partial. Partials are overwritten in place and are
   * never spoken aloud; the final for the same speaker replaces the draft.
   */
  partial?: boolean
}

/**
 * Announces that a participant is running AI translation, and which language
 * they are SPEAKING. Listeners need this before anyone talks: it is the
 * evidence that lets them safely stop receiving a speaker's original audio.
 * Without it, switching AI on would mute people who produce no translation and
 * leave the listener in silence.
 */
const AI_PRESENCE_TOPIC = 'ai-presence'

/** Re-announce this often, so a listener that missed one still converges. */
const PRESENCE_HEARTBEAT_MS = 10_000

/**
 * Treat a speaker's AI as dead after this long without an announcement. Tuned
 * to two missed heartbeats: any longer and a crashed speaker keeps a listener
 * deaf; any shorter and one dropped packet causes audible flapping.
 */
const PRESENCE_STALE_MS = 25_000

/** Its own topic, so the existing chat handler ignores it (it already guards on topic). */
const TRANSCRIPT_TOPIC = 'transcript'

/** What a peer told us about their AI state. See lib/routingPolicy.ts. */
type SpeakerPresence = SpeakerPresenceInfo

/** Keep the panel bounded; matches the chat ring buffer's intent. */
const MAX_LINES = 100

/**
 * Partials fire several times per second. Broadcasting every one would
 * flood the data channel for no visible benefit, so they are rate-limited.
 * ~6/s still reads as live typing.
 */
const PARTIAL_BROADCAST_MS = 160

/** Below this, a "sentence" is almost always a stray noise artefact. */
const MIN_UTTERANCE_CHARS = 2

/**
 * Tracks the live local microphone track across LiveKit's lifecycle.
 *
 * Mute leaves the track in place (LiveKit only flips `enabled`), but a device
 * switch REPLACES it and fires TrackEvent.Restarted. Returning the current
 * MediaStreamTrack as state means the recogniser rebuilds itself exactly when
 * the underlying track changes, and not otherwise.
 */
function useLocalMicTrack(room: Room | null, active: boolean): MediaStreamTrack | null {
  const [track, setTrack] = useState<MediaStreamTrack | null>(null)

  useEffect(() => {
    if (!room || !active) {
      setTrack(null)
      return
    }

    const read = () =>
      room.localParticipant.getTrackPublication(Track.Source.Microphone)?.audioTrack
        ?.mediaStreamTrack ?? null

    const sync = () => setTrack((current) => {
      const next = read()
      return current === next ? current : next
    })

    sync()

    // The publication's own track object is replaced on restart, so re-read
    // on any local publication change as well as on an explicit restart.
    const pub = room.localParticipant.getTrackPublication(Track.Source.Microphone)
    const localTrack = pub?.audioTrack

    localTrack?.on(TrackEvent.Restarted, sync)
    room.on(RoomEvent.LocalTrackPublished, sync)
    room.on(RoomEvent.LocalTrackUnpublished, sync)
    room.on(RoomEvent.ActiveDeviceChanged, sync)

    return () => {
      localTrack?.off(TrackEvent.Restarted, sync)
      room.off(RoomEvent.LocalTrackPublished, sync)
      room.off(RoomEvent.LocalTrackUnpublished, sync)
      room.off(RoomEvent.ActiveDeviceChanged, sync)
    }
  }, [room, active])

  return track
}

interface Options {
  room: Room | null
  /** Seeded from the lobby choice / saved preferences. */
  initialSourceLang: string
  initialTargetLang: string
}

export function useAiTranslation({ room, initialSourceLang, initialTargetLang }: Options) {
  const [enabled, setEnabled] = useState(false)
  const [voiceEnabled, setVoiceEnabled] = useState(true)
  const [sourceLang, setSourceLang] = useState(initialSourceLang)
  const [targetLang, setTargetLang] = useState(initialTargetLang)

  const [config, setConfig] = useState<AiConfig | null>(null)
  const [configError, setConfigError] = useState<string | null>(null)
  // The live partial, translated. Rendered as a draft line rather than
  // plain text so the listener reads the translation as it forms.
  const [interim, setInterim] = useState<{ text: string; translation: string | null }>({
    text: '',
    translation: null,
  })
  const [lines, setLines] = useState<TranscriptLine[]>([])
  const [error, setError] = useState<string | null>(null)

  /** Remote speaker identity -> the id of their current draft line. */
  const draftLines = useRef<Map<string, string>>(new Map())
  /** identity -> what we know about that speaker's AI state. */
  const presence = useRef<Map<string, SpeakerPresence>>(new Map())
  /** Bumped whenever `presence` changes, to drive re-reconciliation. */
  const [presenceRev, setPresenceRev] = useState(0)

  /** Last time we broadcast a partial, for throttling. */
  const lastPartialAt = useRef(0)

  const lineSeq = useRef(0)
  const nextId = () => `line-${++lineSeq.current}`

  // ---- capability probe -------------------------------------------------
  // Ask once what this deployment can do, so the UI can explain that the
  // feature is unconfigured instead of failing when the user flips it on.
  useEffect(() => {
    let cancelled = false
    aiApi
      .getConfig()
      .then((c) => {
        if (!cancelled) setConfig(c)
      })
      .catch((err) => {
        if (!cancelled) setConfigError(describeApiError(err))
      })
    return () => {
      cancelled = true
    }
  }, [])

  const speechAvailable = config?.speechEnabled ?? false
  const translationAvailable = config?.translationEnabled ?? false
  // Speech alone is enough now. TranslationRecognizer performs the
  // translation inside the same streaming session using the SPEECH resource
  // token (verified against Azure eastasia), so an Azure Translator key is
  // no longer required to turn the feature on. The backend translator is an
  // optional extra, needed only when a listener wants a language different
  // from the one the speaker selected.
  const available = speechAvailable

  const tts = useTextToSpeech(enabled && voiceEnabled)
  const micTrack = useLocalMicTrack(room, enabled && speechAvailable)

  const pushLine = useCallback((line: TranscriptLine) => {
    setLines((prev) => [...prev, line].slice(-MAX_LINES))
  }, [])

  // ---- my speech: partials go out live ------------------------------------
  const handleInterim = useCallback(
    (text: string, translation: string | null) => {
      setInterim({ text, translation })

      // Broadcast so remote listeners read along while I am still talking.
      // Lossy on purpose: a dropped partial is superseded within ~160 ms,
      // and reliable delivery would queue stale drafts behind each other.
      if (!room || !translation) return
      const now = Date.now()
      if (now - lastPartialAt.current < PARTIAL_BROADCAST_MS) return
      lastPartialAt.current = now

      try {
        const packet: TranscriptPacket = {
          text,
          lang: sourceLang,
          tr: translation,
          trLang: targetLang,
          partial: true,
        }
        void room.localParticipant.publishData(
          new TextEncoder().encode(JSON.stringify(packet)),
          { reliable: false, topic: TRANSCRIPT_TOPIC }
        )
      } catch {
        // A lost partial is not worth reporting; the final still arrives.
      }
    },
    [room, sourceLang, targetLang]
  )

  // ---- my speech: recognise, then broadcast ------------------------------
  const handleFinal = useCallback(
    (text: string, translation: string | null) => {
      setInterim({ text: '', translation: null })
      if (text.trim().length < MIN_UTTERANCE_CHARS) return

      // Show my own words locally, with the translation the recogniser already
      // produced so the speaker can sanity-check what others will hear.
      // Deliberately NOT spoken aloud: synthesising my own words would put my
      // own voice back into my own microphone.
      pushLine({
        id: nextId(),
        speaker: 'You',
        isLocal: true,
        sourceLang,
        targetLang,
        original: text,
        translated: translation,
        status: 'done',
      })

      if (!room) return
      try {
        const packet: TranscriptPacket = translation
          ? { text, lang: sourceLang, tr: translation, trLang: targetLang }
          : { text, lang: sourceLang }
        void room.localParticipant.publishData(
          new TextEncoder().encode(JSON.stringify(packet)),
          { reliable: true, topic: TRANSCRIPT_TOPIC }
        )
      } catch (err) {
        // Losing a transcript must never disturb the call itself.
        console.error('[AI] Failed to broadcast transcript:', err)
      }
    },
    [room, sourceLang, targetLang, pushLine]
  )

  useSpeechRecognition({
    enabled: enabled && speechAvailable && !!room,
    languageCode: sourceLang,
    targetLanguageCode: targetLang,
    micTrack,
    onInterim: handleInterim,
    onFinal: handleFinal,
    onError: setError,
    // Anything heard while our own translated audio is playing is discarded,
    // which is what stops TTS output being re-recognised and re-translated.
    shouldDiscard: tts.isOutputAudible,
  })

  // ---- their speech: translate into MY language, then speak --------------
  useEffect(() => {
    if (!room || !enabled) return

    const onData = (
      payload: Uint8Array,
      participant?: RemoteParticipant,
      _kind?: unknown,
      topic?: string
    ) => {
      if (topic !== TRANSCRIPT_TOPIC) return

      let packet: TranscriptPacket
      try {
        packet = JSON.parse(new TextDecoder().decode(payload))
      } catch {
        return // malformed packet from a peer must not break the room
      }
      if (typeof packet?.text !== 'string' || !packet.text.trim()) return

      // Identity comes from LiveKit, never from the payload — the same
      // anti-spoofing rule the chat handler already follows.
      const identity = participant?.identity || 'unknown'
      const speaker = participant?.name || participant?.identity || 'Participant'

      // A transcript is itself proof that this speaker's AI is alive, so it
      // refreshes presence even if a heartbeat was dropped.
      const known = presence.current.get(identity)
      if (known?.on) known.seen = Date.now()

      // ---- live partial: overwrite this speaker's draft in place ----
      if (packet.partial) {
        // Only usable if the speaker already translated into MY language.
        // Re-translating a draft several times a second would cost a fortune
        // and still be stale by the time it returned.
        if (!packet.tr || packet.trLang !== targetLang) return

        const existingDraft = draftLines.current.get(identity)
        if (existingDraft) {
          setLines((prev) =>
            prev.map((l) =>
              l.id === existingDraft
                ? { ...l, original: packet.text, translated: packet.tr as string }
                : l
            )
          )
        } else {
          const draftId = nextId()
          draftLines.current.set(identity, draftId)
          pushLine({
            id: draftId,
            speaker,
            isLocal: false,
            sourceLang: packet.lang,
            targetLang,
            original: packet.text,
            translated: packet.tr,
            status: 'draft',
          })
        }
        return
      }

      // ---- final: settle IN PLACE over this speaker's draft ----
      // Reusing the draft's id is what makes the partial resolve into the
      // final rather than the same sentence appearing twice in the panel.
      const draftId = draftLines.current.get(identity)
      draftLines.current.delete(identity)
      const id = draftId ?? nextId()

      if (draftId) {
        setLines((prev) =>
          prev.map((l) =>
            l.id === id
              ? { ...l, original: packet.text, translated: null, status: 'pending' as const }
              : l
          )
        )
      } else {
        pushLine({
          id,
          speaker,
          isLocal: false,
          sourceLang: packet.lang,
          targetLang,
          original: packet.text,
          translated: null,
          status: 'pending',
        })
      }

      // Free path: the speaker's recogniser already translated into exactly
      // the language I asked for, so use it. No API call, no cost, no wait.
      if (packet.tr && packet.trLang === targetLang) {
        console.log('[AI] Using speaker-side translation (no API call needed)')
        setLines((prev) =>
          prev.map((l) =>
            l.id === id ? { ...l, translated: packet.tr as string, status: 'done' as const } : l
          )
        )
        tts.speak(packet.tr, targetLang)
        return
      }

      // I want a different language than the speaker translated into, which
      // needs the backend translator. Without it, show the original rather
      // than pretending the line failed outright.
      if (!translationAvailable) {
        setLines((prev) =>
          prev.map((l) => (l.id === id ? { ...l, status: 'failed' as const } : l))
        )
        return
      }

      console.log(`[AI] Translating ${packet.lang} → ${targetLang}`)
      aiApi
        .translate({
          text: packet.text,
          sourceLanguage: packet.lang,
          targetLanguage: targetLang,
        })
        .then(({ translatedText }) => {
          console.log('[AI] Translation completed')
          setLines((prev) =>
            prev.map((l) =>
              l.id === id ? { ...l, translated: translatedText, status: 'done' as const } : l
            )
          )
          // Voice is a separate switch: a TTS failure leaves the text intact.
          tts.speak(translatedText, targetLang)
        })
        .catch((err) => {
          console.error('[AI] Translation failed:', err)
          setError(describeApiError(err))
          setLines((prev) =>
            prev.map((l) => (l.id === id ? { ...l, status: 'failed' as const } : l))
          )
        })
    }

    room.on(RoomEvent.DataReceived, onData)
    return () => {
      room.off(RoomEvent.DataReceived, onData)
    }
  }, [room, enabled, targetLang, translationAvailable, pushLine, tts])

  // ---- presence: advertise my languages and my AI toggle -----------------
  // Carries everything the translation agent needs to fan speech out PER
  // LISTENER:
  //   speak — the language I talk in, so the agent recognises MY speech with
  //           the right model when translating it for others;
  //   hear  — the language I want to hear, so the agent produces that language
  //           for every other speaker;
  //   on    — whether I want translations at all.
  //
  // Sent on the data channel rather than as participant attributes on purpose:
  // setAttributes needs the canUpdateOwnMetadata grant, and that same grant
  // would let a participant rewrite their own metadata — which is where the
  // HOST role is read from (lib/livekit.ts roleOf). See the audit report.
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled

  const announcePresence = useCallback(() => {
    if (!room) return
    const body = {
      on: enabledRef.current,
      lang: sourceLang, // kept for older clients that read `lang`
      speak: sourceLang,
      hear: targetLang,
    }
    room.localParticipant
      .publishData(new TextEncoder().encode(JSON.stringify(body)), {
        reliable: true,
        topic: AI_PRESENCE_TOPIC,
      })
      .catch((err: unknown) => {
        // publishData is async: a try/catch around a `void` call never saw
        // these rejections. Log them — a lost announcement delays routing.
        console.warn('[AI] presence announcement failed:', err)
      })
  }, [room, sourceLang, targetLang])

  // Announce on every change, and heartbeat ALWAYS — not only while my AI is
  // on. LISTENER-CONTROLLED means another listener's translation of MY speech
  // must work even if I never touch the toggle, and the agent can only
  // recognise my speech if it knows what language I speak.
  useEffect(() => {
    if (!room) return
    announcePresence()

    const timer = setInterval(announcePresence, PRESENCE_HEARTBEAT_MS)
    // A newcomer — including the agent itself — has missed every announcement.
    room.on(RoomEvent.ParticipantConnected, announcePresence)

    return () => {
      clearInterval(timer)
      room.off(RoomEvent.ParticipantConnected, announcePresence)
    }
  }, [room, enabled, announcePresence])

  // Tell the room when I leave. Reads the ref, not `enabled`: this effect runs
  // once, so a captured `enabled` would be frozen at its first-render value of
  // false — and the announcement would never be sent at all.
  useEffect(() => {
    return () => {
      if (!room || !enabledRef.current) return
      enabledRef.current = false
      announcePresence()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ---- presence: learn who else is running AI ----------------------------
  // Deliberately NOT gated on `enabled`: the map must already be populated
  // when the user flips the switch, or the first seconds would route wrongly.
  useEffect(() => {
    if (!room) return

    const onPresence = (
      payload: Uint8Array,
      participant?: RemoteParticipant,
      _kind?: unknown,
      topic?: string
    ) => {
      if (topic !== AI_PRESENCE_TOPIC || !participant) return
      try {
        const body = JSON.parse(new TextDecoder().decode(payload))
        if (typeof body?.on !== 'boolean') return
        const info = {
          on: body.on,
          lang: typeof body.lang === 'string' ? body.lang : '',
          seen: Date.now(),
        }
        const previous = presence.current.get(participant.identity)
        presence.current.set(participant.identity, info)
        // Log only real changes: the heartbeat repeats every 10s and would
        // otherwise bury the console.
        if (!previous || previous.on !== info.on || previous.lang !== info.lang) {
          console.log(
            `[AI] Presence from ${participant.identity}: AI ${info.on ? 'ON' : 'OFF'}` +
              (info.lang ? `, speaking ${info.lang}` : '')
          )
        }
        setPresenceRev((n) => n + 1)
      } catch {
        // A malformed packet from a peer must not break the room.
      }
    }

    const onLeave = (participant: RemoteParticipant) => {
      if (presence.current.delete(participant.identity)) setPresenceRev((n) => n + 1)
    }

    room.on(RoomEvent.DataReceived, onPresence)
    room.on(RoomEvent.ParticipantDisconnected, onLeave)

    // Expire stale entries, so a speaker who crashed stops being muted.
    const sweep = setInterval(() => {
      const cutoff = Date.now() - PRESENCE_STALE_MS
      let changed = false
      for (const [id, p] of presence.current) {
        if (p.seen < cutoff) {
          presence.current.delete(id)
          changed = true
        }
      }
      if (changed) setPresenceRev((n) => n + 1)
    }, PRESENCE_HEARTBEAT_MS)

    return () => {
      room.off(RoomEvent.DataReceived, onPresence)
      room.off(RoomEvent.ParticipantDisconnected, onLeave)
      clearInterval(sweep)
    }
  }, [room])

  // ---- per-listener routing ----------------------------------------------
  /**
   * Mute a speaker's ORIGINAL audio for me only when all three hold:
   *   1. they are running AI, so a translation will actually arrive;
   *   2. that claim is fresh (heartbeat within PRESENCE_STALE_MS);
   *   3. their language differs from mine — otherwise translation is a
   *      no-op and muting them would replace a real voice with a synthetic
   *      reading of the same words.
   * Anything else keeps me subscribed. Silence is a worse failure than
   * hearing the original.
   */
  const shouldMuteOriginal = useCallback(
    (identity: string) =>
      decideRouting({
        presence: presence.current.get(identity),
        targetLang,
        now: Date.now(),
        staleMs: PRESENCE_STALE_MS,
      }).muteOriginal,
    [targetLang]
  )

  const { mutedSpeakers } = useAudioRouting({
    room,
    // Routing only applies while I am listening for translations AND can
    // actually play them; with voice off I want the original voices back.
    active: enabled && voiceEnabled,
    shouldMuteOriginal,
    decisionKey: `${enabled}|${voiceEnabled}|${targetLang}|${presenceRev}`,
    targetLang,
  })

  // ---- keep the TTS connection warm --------------------------------------
  // Measured: the first synthesis on a cold websocket costs ~2.6 s to first
  // audio; every later one on the same connection costs ~0.5 s. Opening it the
  // moment the feature is switched on moves that one-off cost off the user's
  // first translated sentence. Re-runs on target language change because each
  // language needs its own voice, and therefore its own connection.
  useEffect(() => {
    if (enabled && voiceEnabled) tts.prewarm(targetLang)
  }, [enabled, voiceEnabled, targetLang, tts.prewarm])

  // ---- switching off releases everything ---------------------------------
  useEffect(() => {
    if (enabled) return
    setInterim({ text: '', translation: null })
    draftLines.current.clear()
    setError(null)
    tts.stop()
    // Lines are kept: turning the feature off should not erase what was said.
  }, [enabled, tts])

  const toggle = useCallback(() => {
    setEnabled((on) => {
      const next = !on
      console.log(`[AI] Translation ${next ? 'enabled' : 'disabled'}`)
      return next
    })
  }, [])

  /** A single reason the feature cannot run, or null when it can. */
  const unavailableReason = useMemo(() => {
    if (configError) return configError
    if (!config) return null
    if (!config.speechEnabled) return 'Speech recognition is not configured on this server.'
    return null
  }, [config, configError])

  const changeSourceLanguage = useCallback((language: string) => {
    tts.stop()
    setInterim({ text: '', translation: null })
    setSourceLang(language)
  }, [tts])

  const changeTargetLanguage = useCallback((language: string) => {
    tts.stop()
    setInterim({ text: '', translation: null })
    setTargetLang(language)
  }, [tts])

  return {
    // state
    enabled,
    voiceEnabled,
    sourceLang,
    targetLang,
    interim,
    lines,
    error: error || tts.error,
    isSpeaking: tts.isSpeaking,
    available,
    unavailableReason,
    ready: config !== null || configError !== null,
    targetIsRtl: getLanguage(targetLang).rtl,
    /** Speakers whose original voice I am no longer receiving. */
    mutedSpeakers,

    // actions
    toggle,
    setEnabled,
    setVoiceEnabled,
    setSourceLang: changeSourceLanguage,
    setTargetLang: changeTargetLanguage,
    clearError: () => {
      setError(null)
      tts.clearError()
    },
  }
}
