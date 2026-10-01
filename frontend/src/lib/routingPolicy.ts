/**
 * ============================================================
 * Routing policy — should I stop hearing this speaker's original voice?
 * ============================================================
 * Pure and side-effect free, so the rule that can leave a user unable to hear
 * the meeting is unit-testable rather than buried in a React hook.
 *
 * The bias is deliberate and one-directional: every uncertain case resolves to
 * "keep hearing the original". Hearing an untranslated voice is a mild
 * annoyance; being silently cut off from a meeting is a broken product.
 * ============================================================
 */

export interface SpeakerPresenceInfo {
  /** That participant says AI translation is running on their side. */
  on: boolean
  /** The language they are speaking. Empty when unknown. */
  lang: string
  /** Epoch ms of their last announcement. */
  seen: number
}

export interface RoutingDecisionInput {
  /** What we know about the speaker, or undefined if we have never heard from them. */
  presence: SpeakerPresenceInfo | undefined
  /** The language THIS listener wants to hear. */
  targetLang: string
  /** Now, in epoch ms — injected so tests are deterministic. */
  now: number
  /** Presence older than this is treated as dead. */
  staleMs: number
}

export type RoutingReason =
  | 'no-presence'
  | 'ai-off'
  | 'stale'
  | 'unknown-language'
  | 'same-language'
  | 'translating'

export interface RoutingDecision {
  /** True = stop forwarding this speaker's original audio to this listener. */
  muteOriginal: boolean
  reason: RoutingReason
}

// ============================================================
// Translated tracks published by the server-side agent
// ============================================================

/**
 * The agent names each translated track `translation:{speakerIdentity}:{lang}`
 * (agent/src/roomAgent.js). The NAME is the routing key, because
 * TrackPublishOptions has no name field.
 */
export const TRANSLATION_TRACK_PREFIX = 'translation:'

export interface TranslationTrackRef {
  speaker: string
  lang: string
}

/**
 * Parse a translated-track name, or null if it is not one.
 *
 * Splits on the LAST colon, so the language is always the final segment even
 * if an identity ever contained a colon. (`name.split(':')` would silently
 * mis-assign speaker and language in that case.)
 */
export function parseTranslationTrackName(name: string | undefined | null): TranslationTrackRef | null {
  if (!name || !name.startsWith(TRANSLATION_TRACK_PREFIX)) return null
  const rest = name.slice(TRANSLATION_TRACK_PREFIX.length)
  const cut = rest.lastIndexOf(':')
  if (cut <= 0 || cut === rest.length - 1) return null
  return { speaker: rest.slice(0, cut), lang: rest.slice(cut + 1) }
}

export interface TranslationSubscriptionInput {
  track: TranslationTrackRef
  /** This listener's own LiveKit identity. */
  localIdentity: string
  /** The language this listener wants to hear. */
  listenerLang: string
  /** This listener's AI toggle. */
  active: boolean
}

/**
 * Should THIS listener receive a given translated track?
 *
 * LISTENER-CONTROLLED: only the local listener's own state is consulted. No
 * speaker's toggle and no other listener's choice can change the answer.
 *
 * Every "no" matters, because LiveKit auto-subscribes to every published track
 * by default (livekit-client autoSubscribe defaults to true) and
 * <RoomAudioRenderer /> plays everything subscribed:
 *   - AI off         -> a listener with AI off must hear a normal call, with no
 *                       synthetic voices at all.
 *   - my own speech  -> hearing yourself translated is an echo.
 *   - other language -> the agent fans a speaker out into every language any
 *                       listener wants; I must hear only mine.
 */
export function shouldSubscribeTranslation({
  track,
  localIdentity,
  listenerLang,
  active,
}: TranslationSubscriptionInput): boolean {
  if (!active) return false
  if (track.speaker === localIdentity) return false
  return track.lang === listenerLang
}

export function decideRouting({
  presence,
  targetLang,
  now,
  staleMs,
}: RoutingDecisionInput): RoutingDecision {
  // Never heard from them. They may not even have the feature on.
  if (!presence) return { muteOriginal: false, reason: 'no-presence' }

  // They explicitly told us their AI is off, so no translation is coming.
  if (!presence.on) return { muteOriginal: false, reason: 'ai-off' }

  // Their last heartbeat is too old: they may have crashed, reloaded, or lost
  // the network. Restore the original rather than leave the listener deaf.
  if (now - presence.seen > staleMs) return { muteOriginal: false, reason: 'stale' }

  // We do not know what they are speaking, so we cannot tell whether
  // translating is even meaningful.
  if (!presence.lang) return { muteOriginal: false, reason: 'unknown-language' }

  // They already speak my language. Translating would replace a real human
  // voice with a synthetic reading of identical words — strictly worse.
  if (presence.lang === targetLang) return { muteOriginal: false, reason: 'same-language' }

  return { muteOriginal: true, reason: 'translating' }
}
