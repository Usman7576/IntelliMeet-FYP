/**
 * ============================================================
 * Voice Activity Detection gate for the Azure audio path
 * ============================================================
 * Sits between the LiveKit microphone track and Azure recognition, so audio
 * only reaches the recogniser while somebody is actually speaking.
 *
 * WHERE IT SITS, AND WHY THERE
 * ----------------------------
 * The Speech SDK already builds the exact capture chain we want when handed a
 * MediaStream: it creates a 16 kHz AudioContext (MicAudioSource.js:217, using
 * AudioStreamFormat.getDefaultInputFormat() = 16 kHz / 16-bit / mono), taps the
 * track with an AudioWorklet, converts Float32 to Int16 and re-frames to 100 ms
 * chunks (PCMRecorder.js:57-95). Re-implementing that with our own
 * PushAudioInputStream would mean owning the resampler, the ring buffer, the
 * Int16 conversion and the device-switch lifecycle — duplicated work with more
 * ways to be wrong.
 *
 * Instead we replace just the worklet, via the SDK's own override property
 * (`MICROPHONE-WorkletSourceUrl`, MicAudioSource.js:9). So:
 *
 *   LiveKit mic track (already echo-cancelled + noise-suppressed by the
 *   browser, see lib/livekit.ts audioCaptureDefaults)
 *     -> SDK's 16 kHz AudioContext            <- resampling happens ONCE, here
 *       -> THIS gate (per 128-sample quantum)
 *         -> SDK's Int16 conversion + 100 ms framing
 *           -> Azure
 *
 * The gate must satisfy the SDK's worklet contract exactly: register as
 * `speech-processor`, and `postMessage` the channel-0 Float32Array every
 * render quantum (PCMRecorder.js:73-92).
 *
 * CRITICAL: when the gate is shut we post a ZERO-FILLED frame of the same
 * length rather than posting nothing. Azure's segmentation is driven by the
 * audio it receives; starving the stream stalls recognition instead of ending
 * an utterance, whereas feeding digital silence lets
 * Speech_SegmentationSilenceTimeoutMs close the phrase naturally.
 *
 * The worklet source is generated as a Blob URL — the same trick the SDK uses
 * (PCMRecorder.js:74-76). That keeps the thresholds configurable at runtime
 * (the SDK constructs the AudioWorkletNode itself, so `processorOptions`
 * cannot reach us) and needs no static asset served by Vite, which matters
 * because the app must work offline over a LAN.
 * ============================================================
 */

/** The SDK's mic path always runs at this rate; one quantum is 128 samples. */
const SAMPLE_RATE = 16000
const QUANTUM = 128
const MS_PER_FRAME = (QUANTUM / SAMPLE_RATE) * 1000 // 8 ms

export interface VadOptions {
  /**
   * Speech must exceed this multiple of the measured noise floor to open the
   * gate. Higher = stricter. Hysteresis: closing uses a lower multiple, so a
   * voice hovering near the threshold does not chatter the gate open and shut.
   */
  openFactor: number
  closeFactor: number
  /**
   * Absolute RMS floor (0..1). Guards against a pathologically quiet room
   * where the adaptive floor collapses and amplifier hiss reads as "3x the
   * noise floor".
   */
  absoluteFloor: number
  /**
   * Keep the gate open this long after speech drops below the close
   * threshold. Covers the natural gaps inside a sentence — without it, every
   * pause between words would cut the phrase and Azure would emit fragments.
   */
  hangoverMs: number
  /**
   * Emit this much audio from BEFORE the gate opened. Voice onsets are quiet
   * (an initial /h/ or /s/), and clipping them is a direct cause of mis-heard
   * first words. Costs one small ring buffer.
   */
  prerollMs: number
  /** Time constant for the adaptive noise floor, updated only while closed. */
  floorAdaptation: number
}

export const DEFAULT_VAD: VadOptions = {
  openFactor: 3.0,
  closeFactor: 1.8,
  absoluteFloor: 0.006,
  hangoverMs: 320,
  prerollMs: 96,
  floorAdaptation: 0.995,
}

/**
 * Build the worklet source. Written as a string because an AudioWorklet runs
 * in a separate global scope and cannot import from the bundle.
 */
function workletSource(o: VadOptions): string {
  const hangoverFrames = Math.max(1, Math.round(o.hangoverMs / MS_PER_FRAME))
  const prerollFrames = Math.max(1, Math.round(o.prerollMs / MS_PER_FRAME))

  return `
class SpeechProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super(options);
    this.noiseFloor = ${o.absoluteFloor};
    this.open = false;
    this.hangover = 0;
    this.preroll = [];
    this.silent = null;
  }

  process(inputs) {
    const input = inputs[0];
    const frame = input && input[0];

    // No input yet (track muted or not connected). Keep the stream alive with
    // silence so the recogniser does not stall.
    if (!frame || frame.length === 0) {
      this.port.postMessage(this.silentFrame(${QUANTUM}));
      return true;
    }

    // Short-time RMS of this quantum.
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
    const rms = Math.sqrt(sum / frame.length);

    const openAt = Math.max(${o.absoluteFloor}, this.noiseFloor * ${o.openFactor});
    const closeAt = Math.max(${o.absoluteFloor} * 0.6, this.noiseFloor * ${o.closeFactor});

    if (!this.open) {
      // Learn the room only while we believe nobody is talking, otherwise
      // speech would raise the floor and the gate would slam shut mid-sentence.
      this.noiseFloor = this.noiseFloor * ${o.floorAdaptation} + rms * ${1 - o.floorAdaptation};

      if (rms > openAt) {
        this.open = true;
        this.hangover = ${hangoverFrames};
        // Flush the pre-roll so the start of the word is not lost.
        for (let i = 0; i < this.preroll.length; i++) this.port.postMessage(this.preroll[i]);
        this.preroll.length = 0;
      } else {
        // Remember the recent past in case speech starts next frame.
        this.preroll.push(frame.slice(0));
        if (this.preroll.length > ${prerollFrames}) this.preroll.shift();
        this.port.postMessage(this.silentFrame(frame.length));
        return true;
      }
    } else if (rms < closeAt) {
      this.hangover -= 1;
      if (this.hangover <= 0) {
        this.open = false;
        this.preroll.length = 0;
        this.port.postMessage(this.silentFrame(frame.length));
        return true;
      }
    } else {
      this.hangover = ${hangoverFrames};
    }

    this.port.postMessage(frame);
    return true;
  }

  /** A reusable zero-filled frame; allocating per quantum would churn GC. */
  silentFrame(length) {
    if (!this.silent || this.silent.length !== length) {
      this.silent = new Float32Array(length);
    }
    return this.silent;
  }
}

registerProcessor('speech-processor', SpeechProcessor);
`
}

/**
 * The SDK property name that swaps in our worklet.
 * Source of truth: MicAudioSource.js:9 `AudioWorkletSourceURLPropertyName`.
 */
export const WORKLET_URL_PROPERTY = 'MICROPHONE-WorkletSourceUrl'

/**
 * Create a Blob URL for the gate. Revoke it when recognition stops —
 * {@link revokeVadWorkletUrl}.
 */
export function createVadWorkletUrl(options: Partial<VadOptions> = {}): string {
  const merged = { ...DEFAULT_VAD, ...options }
  const blob = new Blob([workletSource(merged)], {
    type: 'application/javascript; charset=utf-8',
  })
  return URL.createObjectURL(blob)
}

export function revokeVadWorkletUrl(url: string | null): void {
  if (url) URL.revokeObjectURL(url)
}
