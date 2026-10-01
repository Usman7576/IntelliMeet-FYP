/**
 * ============================================================
 * Streaming PCM sink
 * ============================================================
 * Plays raw 16-bit PCM as it arrives, so translated speech starts the moment
 * the first chunk lands instead of after the whole utterance is synthesised.
 *
 * Measured against Azure eastasia with this project's credentials: a warm
 * SpeechSynthesizer delivers its first chunk ~510 ms after the text and the
 * rest over the following second, in ~29 chunks. Waiting for completion
 * therefore costs roughly an extra half-second per sentence for no benefit.
 *
 * HOW IT KEEPS AUDIO GAPLESS
 * Each chunk becomes an AudioBufferSourceNode scheduled at an explicit time on
 * the AudioContext clock, tracked in `nextStartTime`. Because every chunk is
 * scheduled against the previous chunk's end rather than "now", network jitter
 * between chunks does not produce clicks or gaps — it only matters if the
 * network falls behind playback, which `JITTER_BUFFER_S` guards against.
 *
 * Not published as a LiveKit track, deliberately: the room's
 * <RoomAudioRenderer /> subscribes to Track.Source.Unknown and would play one
 * listener's translation to everybody.
 * ============================================================
 */

/**
 * Start playback this far in the future. Covers the gap between chunks
 * arriving — Azure sends several chunks within milliseconds and then pauses,
 * so a small lead stops the first pause from being audible.
 */
const JITTER_BUFFER_S = 0.12

/**
 * If the scheduler falls this far behind the clock, playback has drifted
 * (a background tab, a slow device). Re-anchor rather than queue audio that is
 * already in the past, which would otherwise all fire at once.
 */
const MAX_DRIFT_S = 0.5

export interface PcmStreamPlayer {
  /** Queue a chunk of raw little-endian 16-bit mono PCM. */
  push(chunk: ArrayBuffer): void
  /** No more chunks for this utterance. Resolves when playback finishes. */
  end(): Promise<void>
  /** Abort immediately and drop anything queued. */
  stop(): void
  /** True while audio is scheduled or playing. */
  isActive(): boolean
  /** Seconds of audio queued but not yet played. */
  bufferedSeconds(): number
}

export interface PcmStreamOptions {
  sampleRate: number
  /** Called once, when the first chunk actually starts playing. */
  onStarted?: () => void
}

/**
 * @param context a resumed AudioContext. Browsers block playback until a user
 *        gesture, so the caller owns unlocking it — the meeting room already
 *        has that concept (`needsAudioUnlock`).
 */
export function createPcmStreamPlayer(
  context: AudioContext,
  { sampleRate, onStarted }: PcmStreamOptions
): PcmStreamPlayer {
  let nextStartTime = 0
  let started = false
  let stopped = false
  /** Live nodes, so stop() can silence them mid-playback. */
  const sources = new Set<AudioBufferSourceNode>()
  /**
   * A 16-bit sample is two bytes; a chunk boundary can fall between them.
   * Carry the orphan byte into the next chunk rather than dropping it, which
   * would shift every following sample by one byte and produce white noise.
   */
  let pendingByte: number | null = null

  const gain = context.createGain()
  gain.connect(context.destination)

  const toFloat32 = (chunk: ArrayBuffer): Float32Array<ArrayBuffer> => {
    let bytes = new Uint8Array(chunk)

    if (pendingByte !== null) {
      const merged = new Uint8Array(bytes.length + 1)
      merged[0] = pendingByte
      merged.set(bytes, 1)
      bytes = merged
      pendingByte = null
    }
    if (bytes.length % 2 === 1) {
      pendingByte = bytes[bytes.length - 1]
      bytes = bytes.subarray(0, bytes.length - 1)
    }

    const samples = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2)
    const out = new Float32Array(samples.length)
    for (let i = 0; i < samples.length; i++) out[i] = samples[i] / 32768
    return out
  }

  return {
    push(chunk: ArrayBuffer) {
      if (stopped || chunk.byteLength === 0) return

      const samples = toFloat32(chunk)
      if (samples.length === 0) return

      const buffer = context.createBuffer(1, samples.length, sampleRate)
      buffer.copyToChannel(samples, 0)

      const source = context.createBufferSource()
      source.buffer = buffer
      source.connect(gain)

      const now = context.currentTime
      if (!started) {
        nextStartTime = now + JITTER_BUFFER_S
        started = true
        // Fires when the FIRST chunk begins, which is the number that matters
        // for perceived latency.
        source.onended = () => {
          sources.delete(source)
        }
        setTimeout(
          () => {
            if (!stopped) onStarted?.()
          },
          Math.max(0, JITTER_BUFFER_S * 1000)
        )
      } else if (nextStartTime < now - MAX_DRIFT_S) {
        // Drifted badly; re-anchor so we do not dump a backlog at once.
        nextStartTime = now + JITTER_BUFFER_S
      } else if (nextStartTime < now) {
        nextStartTime = now
      }

      source.start(nextStartTime)
      nextStartTime += buffer.duration
      sources.add(source)
      source.onended = () => sources.delete(source)
    },

    end() {
      // Resolve when the last scheduled chunk has finished, so callers can
      // serialise utterances without overlapping voices.
      const remaining = Math.max(0, nextStartTime - context.currentTime)
      return new Promise<void>((resolve) => setTimeout(resolve, remaining * 1000 + 30))
    },

    stop() {
      stopped = true
      for (const source of sources) {
        try {
          source.stop()
        } catch {
          /* already finished */
        }
      }
      sources.clear()
      pendingByte = null
      started = false
      nextStartTime = 0
    },

    isActive() {
      return started && nextStartTime > context.currentTime
    },

    bufferedSeconds() {
      return Math.max(0, nextStartTime - context.currentTime)
    },
  }
}
