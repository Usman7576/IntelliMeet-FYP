/**
 * ============================================================
 * Echo guard — was that MY voice, or our own translation coming back?
 * ============================================================
 * Translated speech is played through this browser's speakers. Without
 * headphones the microphone can pick it up, and if it were recognised it would
 * be broadcast and translated again: a feedback loop.
 *
 * The previous rule threw away EVERY result that arrived while a translation
 * was playing. When two people talk at once that silently deleted real speech,
 * including sentences the user had finished just before playback started
 * (the final result lands ~0.5–1 s after the speaker stops).
 *
 * This rule only discards a result that looks like echo:
 *
 *   1. Its text matches what we just played (same-language echo), or
 *   2. The whole utterance happened inside a playback window. Speech that
 *      started before playback, or carried on after it, is the user talking,
 *      because echo cannot outlast the audio producing it.
 *
 * Rule 2 is deliberately the conservative half: when the user's language
 * differs from the language being played, echo is recognised as nonsense text
 * that cannot be matched, so timing is the only signal. A sentence spoken
 * entirely during someone else's translation is still dropped, which is why
 * headphones are recommended for demos and why the server-side agent (whose
 * audio is echo-cancelled by WebRTC) is the better transcript source.
 *
 * Pure and side-effect free, so it is unit-tested like routingPolicy.ts.
 * ============================================================
 */

export interface Playback {
  /** The text that was spoken aloud. */
  text: string
  /** Epoch ms when playback (synthesis) began. */
  startedAt: number
  /** Epoch ms when the audio finished, or null while still playing. */
  endedAt: number | null
}

export interface Utterance {
  /** Recognised text in the speaker's language. */
  text: string
  /** Translation of the text, when supplied. */
  translation: string | null
  /** Epoch ms the user started speaking. */
  startedAt: number
  /** Epoch ms the user stopped speaking. */
  endedAt: number
}

export interface EchoOptions {
  /** Room echo and output latency can trail the audio by this much. */
  tailMs: number
  /** Share of the utterance that must fall inside playback to count as echo. */
  insideRatio: number
  /** Word overlap (0–1) with played text that counts as the same sentence. */
  textSimilarity: number
}

export const DEFAULT_ECHO: EchoOptions = {
  tailMs: 400,
  insideRatio: 0.9,
  textSimilarity: 0.6,
}

export type EchoReason = 'no-playback' | 'text-match' | 'inside-playback' | 'user-speech'

/** Lowercase words, punctuation stripped, Unicode-aware (Urdu, Arabic, Chinese …). */
const words = (text: string): string[] =>
  text
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)

/**
 * How much of the shorter text's words appear in the longer one (0–1).
 * Containment rather than Jaccard, because echo is often a fragment of the
 * played sentence.
 */
export const textOverlap = (a: string, b: string): number => {
  const wa = words(a)
  const wb = words(b)
  if (!wa.length || !wb.length) return 0
  const [short, long] = wa.length <= wb.length ? [wa, wb] : [wb, wa]
  const pool = new Map<string, number>()
  for (const w of long) pool.set(w, (pool.get(w) || 0) + 1)
  let hits = 0
  for (const w of short) {
    const n = pool.get(w) || 0
    if (n > 0) {
      hits += 1
      pool.set(w, n - 1)
    }
  }
  return hits / short.length
}

/** Milliseconds of [start, end] covered by the playback windows. */
const coveredMs = (start: number, end: number, windows: Array<[number, number]>): number => {
  const clipped = windows
    .map(([s, e]) => [Math.max(s, start), Math.min(e, end)] as [number, number])
    .filter(([s, e]) => e > s)
    .sort((x, y) => x[0] - y[0])
  let total = 0
  let cursor = start
  for (const [s, e] of clipped) {
    const from = Math.max(s, cursor)
    if (e > from) {
      total += e - from
      cursor = e
    }
  }
  return total
}

/**
 * Decide whether a finished recognition result is our own playback echoing
 * back. `now` closes the window of a playback that is still in progress.
 */
export function assessEcho(
  utterance: Utterance,
  playbacks: Playback[],
  now: number,
  options: EchoOptions = DEFAULT_ECHO
): { echo: boolean; reason: EchoReason } {
  const start = Math.min(utterance.startedAt, utterance.endedAt)
  const end = Math.max(utterance.startedAt, utterance.endedAt)

  // Playbacks whose window, extended by the echo tail, touches this utterance.
  const windowOf = (p: Playback): [number, number] => [p.startedAt, (p.endedAt ?? now) + options.tailMs]
  const relevant = playbacks.filter((p) => {
    const [s, e] = windowOf(p)
    return e > start && s < end + options.tailMs
  })
  if (!relevant.length) return { echo: false, reason: 'no-playback' }
  const windows = relevant.map(windowOf)

  for (const p of relevant) {
    const best = Math.max(
      textOverlap(utterance.text, p.text),
      utterance.translation ? textOverlap(utterance.translation, p.text) : 0
    )
    if (best >= options.textSimilarity) return { echo: true, reason: 'text-match' }
  }

  // A zero-length result has nothing to measure; treat it like a point.
  const duration = Math.max(1, end - start)
  const inside = end === start
    ? (windows.some(([s, e]) => start >= s && start <= e) ? 1 : 0)
    : coveredMs(start, end, windows) / duration
  if (inside >= options.insideRatio) return { echo: true, reason: 'inside-playback' }

  return { echo: false, reason: 'user-speech' }
}

/** Drop playbacks that can no longer matter, keeping the list small. */
export function prunePlaybacks(playbacks: Playback[], now: number, keepMs = 60_000): Playback[] {
  return playbacks.filter((p) => p.endedAt === null || now - p.endedAt < keepMs).slice(-20)
}
