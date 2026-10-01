import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Track,
  RoomEvent,
  type Room,
  type RemoteParticipant,
  type RemoteTrackPublication,
} from 'livekit-client'
import { parseTranslationTrackName, shouldSubscribeTranslation } from '@/lib/routingPolicy'

/**
 * ============================================================
 * Per-listener audio routing — LISTENER-CONTROLLED
 * ============================================================
 * Decides, for THIS listener only, whether to hear each speaker's raw voice or
 * that speaker's translation in this listener's language.
 *
 * Invariants:
 *   - A speaker's raw track is never muted, unpublished or replaced at source.
 *     Only this listener's SUBSCRIPTION changes, via
 *     RemoteTrackPublication.setSubscribed(). No other participant is affected
 *     and nothing is renegotiated on the speaker's side.
 *   - Only THIS listener's toggle and language are consulted.
 *   - Every uncertain case keeps the raw voice. A silent listener is a worse
 *     failure than hearing the original.
 * ============================================================
 */

/** Wall-clock time, for measuring end-to-end latency against the 3 s NFR. */
const stamp = () => new Date().toISOString().slice(11, 23)

// Track-name parsing and the per-listener decision live in lib/routingPolicy.ts
// so they are pure and unit-tested. Re-exported for existing importers.
export { TRANSLATION_TRACK_PREFIX } from '@/lib/routingPolicy'

/** `translation:{speakerIdentity}:{languageCode}` */
export function translationTrackName(speakerIdentity: string, lang: string): string {
  return `translation:${speakerIdentity}:${lang}`
}

interface Options {
  room: Room | null
  /**
   * THIS listener's AI toggle. When false, every raw track is restored and
   * every translated track dropped — a normal call.
   */
  active: boolean
  /**
   * Client-only fallback, used when no server agent is running: true means
   * the speaker's own browser is broadcasting translations this listener plays
   * locally. Read through a ref, so changing it never rebuilds the listeners.
   */
  shouldMuteOriginal: (identity: string) => boolean
  /** Changes whenever decision inputs change; re-runs reconciliation. */
  decisionKey: string
  /** The language this listener wants to hear. */
  targetLang: string
}

/**
 * A participant's RAW microphone publication, ignoring translated tracks.
 *
 * `getTrackPublication(Track.Source.Microphone)` cannot be used for this: the
 * agent publishes its translated tracks with source MICROPHONE as well, so for
 * the agent participant it returns one of those — and a translation would be
 * treated as "the agent's raw mic".
 */
function rawMicOf(participant: RemoteParticipant): RemoteTrackPublication | undefined {
  for (const pub of participant.trackPublications.values()) {
    if (pub.source !== Track.Source.Microphone) continue
    if (parseTranslationTrackName(pub.trackName)) continue
    return pub
  }
  return undefined
}

export function useAudioRouting({
  room,
  active,
  shouldMuteOriginal,
  decisionKey,
  targetLang,
}: Options) {
  /** Identities whose raw audio this listener is currently not receiving. */
  const [mutedSpeakers, setMutedSpeakers] = useState<string[]>([])

  const decide = useRef(shouldMuteOriginal)
  decide.current = shouldMuteOriginal

  // Read through a ref. `reconcile` is memoised on `room` alone, so the event
  // listeners are not torn down on every render — which means any prop it read
  // directly would be frozen at its FIRST-render value. That was a real bug:
  // changing language mid-call kept routing against the original language.
  const listenerLang = useRef(targetLang)
  listenerLang.current = targetLang

  /** Raw tracks WE unsubscribed, so teardown restores exactly those. */
  const unsubscribed = useRef<Set<string>>(new Set())

  const reconcile = useCallback(
    (isActive: boolean) => {
      if (!room) return

      const localIdentity = room.localParticipant.identity
      const lang = listenerLang.current

      // ---- 1. translated tracks: receive ONLY the ones meant for me ----
      // LiveKit auto-subscribes to every published track by default, and the
      // room's <RoomAudioRenderer /> plays everything subscribed. Doing nothing
      // here is what made listeners hear every translation in every language —
      // their own speech included, and even with AI switched off.
      const speakersWithMyTranslation = new Set<string>()
      for (const participant of room.remoteParticipants.values()) {
        for (const pub of participant.trackPublications.values()) {
          const track = parseTranslationTrackName(pub.trackName)
          if (!track) continue

          const want = shouldSubscribeTranslation({
            track,
            localIdentity,
            listenerLang: lang,
            active: isActive,
          })

          if (want) {
            speakersWithMyTranslation.add(track.speaker)
            if (!pub.isSubscribed) {
              pub.setSubscribed(true)
              console.log(`[AI] ${stamp()} translation subscribed: ${pub.trackName}`)
            }
          } else if (pub.isSubscribed) {
            pub.setSubscribed(false)
            console.log(`[AI] ${stamp()} translation dropped: ${pub.trackName}`)
          }
        }
      }

      // ---- 2. raw tracks: suppress a speaker for THIS listener only ----
      const nowMuted: string[] = []
      for (const participant of room.remoteParticipants.values()) {
        const raw = rawMicOf(participant)
        if (!raw) continue

        // Require positive evidence that translated audio exists for this
        // speaker: an agent track in my language, or (no agent) the speaker's
        // browser broadcasting translations.
        const wantRawMuted =
          isActive &&
          (speakersWithMyTranslation.has(participant.identity) ||
            decide.current(participant.identity))

        if (wantRawMuted && raw.isSubscribed) {
          raw.setSubscribed(false)
          unsubscribed.current.add(participant.identity)
          console.log(`[AI] ${stamp()} raw muted for this listener: ${participant.identity}`)
        } else if (
          !wantRawMuted &&
          !raw.isSubscribed &&
          unsubscribed.current.has(participant.identity)
        ) {
          // Restore only what WE unsubscribed; anything else is not ours.
          raw.setSubscribed(true)
          unsubscribed.current.delete(participant.identity)
          console.log(`[AI] ${stamp()} raw restored: ${participant.identity}`)
        }

        if (wantRawMuted) nowMuted.push(participant.identity)
      }

      setMutedSpeakers((prev) =>
        prev.length === nowMuted.length && prev.every((id) => nowMuted.includes(id))
          ? prev
          : nowMuted
      )
    },
    [room]
  )

  useEffect(() => {
    if (!room) return

    reconcile(active)

    // Anything that changes which publications exist, or their subscription
    // state, re-checks. TrackPublished fires as a track appears, so an unwanted
    // translation is dropped right after auto-subscribe instead of playing on.
    // Reconciliation is idempotent, so events our own setSubscribed calls
    // trigger are harmless.
    const onChange = () => reconcile(active)

    const events = [
      RoomEvent.ParticipantConnected,
      RoomEvent.ParticipantDisconnected,
      RoomEvent.TrackPublished,
      RoomEvent.TrackUnpublished,
      RoomEvent.TrackSubscribed,
      RoomEvent.TrackUnsubscribed,
      RoomEvent.TrackMuted,
      RoomEvent.TrackUnmuted,
      // After a reconnect, subscriptions are rebuilt from server state; re-apply ours.
      RoomEvent.Reconnected,
    ] as const

    for (const event of events) room.on(event, onChange)
    return () => {
      for (const event of events) room.off(event, onChange)
    }
  }, [room, active, decisionKey, targetLang, reconcile])

  // Restore on teardown. Without this, unmounting with AI on would leave this
  // listener unsubscribed from people who are still talking.
  useEffect(() => {
    return () => {
      if (!room) return
      for (const identity of unsubscribed.current) {
        const participant = room.remoteParticipants.get(identity)
        const raw = participant ? rawMicOf(participant) : undefined
        try {
          raw?.setSubscribed(true)
        } catch {
          /* participant already gone */
        }
      }
      unsubscribed.current.clear()
    }
  }, [room])

  return { mutedSpeakers }
}
