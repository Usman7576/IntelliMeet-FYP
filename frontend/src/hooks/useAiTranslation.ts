import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { RoomEvent, type Room, type RemoteParticipant } from 'livekit-client'
import { useAudioRouting } from './useAudioRouting'
import { aiApi, describeApiError, type AiConfig } from '@/lib/api'
import { getLanguage, LANGUAGES, sharedMeetingLanguages } from '@/lib/languages'

export interface TranscriptLine {
  id: string
  speaker: string
  isLocal: boolean
  sourceLang: string
  targetLang: string
  original: string
  translated: string | null
  status: 'draft' | 'pending' | 'done' | 'failed'
}

interface TranscriptPacket {
  text: string
  lang: string
  speakerIdentity: string
  speakerName?: string
  translations?: Record<string, string>
  partial?: boolean
}

const AI_PRESENCE_TOPIC = 'ai-presence'
const TRANSCRIPT_TOPIC = 'transcript'
const PRESENCE_HEARTBEAT_MS = 10_000
const MAX_LINES = 100

interface Options {
  room: Room | null
  initialSourceLang: string
  initialTargetLang: string
}

export function useAiTranslation({ room, initialSourceLang, initialTargetLang }: Options) {
  const [enabled, setEnabled] = useState(false)
  const [voiceEnabled, setVoiceEnabled] = useState(
    Boolean(LANGUAGES.find((language) => language.code === initialTargetLang)?.voice)
  )
  const [sourceLang, setSourceLang] = useState(initialSourceLang)
  const [targetLang, setTargetLang] = useState(initialTargetLang)
  const [config, setConfig] = useState<AiConfig | null>(null)
  const [configError, setConfigError] = useState<string | null>(null)
  const [interim, setInterim] = useState<{ text: string; translation: string | null }>({
    text: '',
    translation: null,
  })
  const [lines, setLines] = useState<TranscriptLine[]>([])
  const [error, setError] = useState<string | null>(null)
  const draftLines = useRef<Map<string, string>>(new Map())
  const lineSeq = useRef(0)
  const nextId = () => `line-${++lineSeq.current}`

  useEffect(() => {
    let cancelled = false
    aiApi
      .getConfig()
      .then((result) => {
        if (cancelled) return
        const meetingLanguages = sharedMeetingLanguages(result.languages)
        const fallback = meetingLanguages.find((language) => language.code === 'en')?.code
          || meetingLanguages[0]?.code
        const sourceFallback = meetingLanguages.some((language) => language.code === initialSourceLang)
          ? initialSourceLang
          : fallback
        setSourceLang((current) =>
          meetingLanguages.some((language) => language.code === current) ? current : sourceFallback || current
        )
        setTargetLang((current) =>
          meetingLanguages.some((language) => language.code === current) ? current : sourceFallback || current
        )
        setConfig(result)
      })
      .catch((err) => {
        if (!cancelled) setConfigError(describeApiError(err))
      })
    return () => {
      cancelled = true
    }
  }, [])

  const available = Boolean(config?.speechEnabled && config.translationEnabled)
  const sourceSupported = Boolean(config?.languages.find((language) => language.code === sourceLang)?.transcriptionSupported)
  const targetLanguage = config?.languages.find((language) => language.code === targetLang)
  const voiceAvailable = Boolean(targetLanguage?.speechSynthesisSupported)

  const pushLine = useCallback((line: TranscriptLine) => {
    setLines((previous) => [...previous, line].slice(-MAX_LINES))
  }, [])

  useEffect(() => {
    if (!room || !enabled || !config?.agentIdentityPrefix) return

    const onData = (
      payload: Uint8Array,
      participant?: RemoteParticipant,
      _kind?: unknown,
      topic?: string
    ) => {
      if (
        topic !== TRANSCRIPT_TOPIC ||
        !participant ||
        !participant.identity.startsWith(config.agentIdentityPrefix)
      ) {
        return
      }

      let packet: TranscriptPacket
      try {
        packet = JSON.parse(new TextDecoder().decode(payload))
      } catch {
        return
      }
      if (
        typeof packet?.text !== 'string' ||
        !packet.text.trim() ||
        typeof packet.speakerIdentity !== 'string' ||
        typeof packet.lang !== 'string'
      ) {
        return
      }

      const identity = packet.speakerIdentity
      const speaker = identity === room.localParticipant.identity
        ? 'You'
        : packet.speakerName || 'Participant'

      if (packet.partial) {
        const translation = packet.translations?.[targetLang] || null
        setInterim({ text: packet.text, translation })
        return
      }

      setInterim({ text: '', translation: null })
      const draftId = draftLines.current.get(identity)
      draftLines.current.delete(identity)
      const id = draftId || nextId()
      const translated = packet.lang === targetLang
        ? packet.text
        : packet.translations?.[targetLang] || null

      const line: TranscriptLine = {
        id,
        speaker,
        isLocal: identity === room.localParticipant.identity,
        sourceLang: packet.lang,
        targetLang,
        original: packet.text,
        translated,
        status: translated ? 'done' : 'pending',
      }
      if (draftId) {
        setLines((previous) => previous.map((entry) => entry.id === id ? line : entry))
      } else {
        pushLine(line)
      }

      if (translated || !config.translationEnabled || packet.lang === targetLang) {
        if (!translated && packet.lang !== targetLang) {
          setLines((previous) =>
            previous.map((entry) => entry.id === id ? { ...entry, status: 'failed' } : entry)
          )
        }
        return
      }

      aiApi
        .translate({
          text: packet.text,
          sourceLanguage: packet.lang,
          targetLanguage: targetLang,
        })
        .then(({ translatedText }) => {
          setLines((previous) =>
            previous.map((entry) =>
              entry.id === id
                ? { ...entry, translated: translatedText, status: 'done' }
                : entry
            )
          )
        })
        .catch((err) => {
          console.error('[AI] AWS translation failed:', err)
          setError(describeApiError(err))
          setLines((previous) =>
            previous.map((entry) => entry.id === id ? { ...entry, status: 'failed' } : entry)
          )
        })
    }

    room.on(RoomEvent.DataReceived, onData)
    return () => {
      room.off(RoomEvent.DataReceived, onData)
    }
  }, [room, enabled, config, targetLang, pushLine])

  const enabledRef = useRef(enabled)
  enabledRef.current = enabled

  const announcePresence = useCallback(() => {
    if (!room) return
    const body = {
      on: enabledRef.current,
      lang: sourceLang,
      speak: sourceLang,
      hear: targetLang,
    }
    room.localParticipant
      .publishData(new TextEncoder().encode(JSON.stringify(body)), {
        reliable: true,
        topic: AI_PRESENCE_TOPIC,
      })
      .catch((err: unknown) => console.warn('[AI] presence announcement failed:', err))
  }, [room, sourceLang, targetLang])
  const announcePresenceRef = useRef(announcePresence)
  announcePresenceRef.current = announcePresence

  useEffect(() => {
    if (!room) return
    announcePresence()
    const timer = setInterval(announcePresence, PRESENCE_HEARTBEAT_MS)
    room.on(RoomEvent.ParticipantConnected, announcePresence)
    return () => {
      clearInterval(timer)
      room.off(RoomEvent.ParticipantConnected, announcePresence)
    }
  }, [room, enabled, announcePresence])

  useEffect(() => () => {
    if (!enabledRef.current) return
    enabledRef.current = false
    announcePresenceRef.current()
  }, [])

  const { mutedSpeakers } = useAudioRouting({
    room,
    active: enabled && voiceEnabled && voiceAvailable,
    targetLang,
  })

  useEffect(() => {
    if (enabled) return
    setInterim({ text: '', translation: null })
    draftLines.current.clear()
    setError(null)
  }, [enabled])

  const toggle = useCallback(() => {
    setEnabled((current) => !current)
  }, [])

  const unavailableReason = useMemo(() => {
    if (configError) return configError
    if (!config) return null
    if (!available) return 'AWS speech services or the translation agent are not configured on this server.'
    if (!sourceSupported) return 'AWS Transcribe does not support the selected spoken language. Choose another spoken language.'
    return null
  }, [config, configError, available, sourceSupported])

  const changeSourceLanguage = useCallback((language: string) => {
    setInterim({ text: '', translation: null })
    setSourceLang(language)
  }, [])

  const changeTargetLanguage = useCallback((language: string) => {
    setInterim({ text: '', translation: null })
    if (!config?.languages.find((candidate) => candidate.code === language)?.speechSynthesisSupported) {
      setVoiceEnabled(false)
    }
    setTargetLang(language)
  }, [config])

  return {
    enabled,
    voiceEnabled,
    sourceLang,
    targetLang,
    interim,
    lines,
    error,
    isSpeaking: false,
    available,
    sourceSupported,
    voiceAvailable,
    unavailableReason,
    ready: config !== null || configError !== null,
    targetIsRtl: targetLanguage?.rtl ?? getLanguage(targetLang).rtl,
    languages: config?.languages || [],
    mutedSpeakers,
    toggle,
    setEnabled,
    setVoiceEnabled,
    setSourceLang: changeSourceLanguage,
    setTargetLang: changeTargetLanguage,
    clearError: () => setError(null),
  }
}
