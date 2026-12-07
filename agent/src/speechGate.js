const WebRtcVad = require('webrtcvad').default;

const SAMPLE_RATE = 16000;
const FRAME_SAMPLES = SAMPLE_RATE / 100;
const PRE_ROLL_FRAMES = 20;
const HANGOVER_FRAMES = 30;
const VAD_AGGRESSIVENESS = 2;

class SpeechGate {
  constructor({
    detector = new WebRtcVad(SAMPLE_RATE, VAD_AGGRESSIVENESS),
    preRollFrames = PRE_ROLL_FRAMES,
    hangoverFrames = HANGOVER_FRAMES,
  } = {}) {
    this.detector = detector;
    this.preRollFrames = preRollFrames;
    this.hangoverFrames = hangoverFrames;
    this.pending = new Int16Array(0);
    this.preRoll = [];
    this.speechActive = false;
    this.silenceFrames = 0;
  }

  process(samples) {
    if (!(samples instanceof Int16Array)) {
      throw new TypeError('SpeechGate expects signed 16-bit PCM samples');
    }

    let input = samples;
    if (this.pending.length) {
      input = new Int16Array(this.pending.length + samples.length);
      input.set(this.pending);
      input.set(samples, this.pending.length);
    }
    const completeLength = input.length - (input.length % FRAME_SAMPLES);
    this.pending = input.slice(completeLength);

    const accepted = [];
    for (let offset = 0; offset < completeLength; offset += FRAME_SAMPLES) {
      const frame = input.slice(offset, offset + FRAME_SAMPLES);
      const frameBuffer = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
      const containsSpeech = this.detector.process(frameBuffer);

      if (containsSpeech) {
        if (!this.speechActive) {
          accepted.push(...this.preRoll);
          this.preRoll = [];
          this.speechActive = true;
        }
        this.silenceFrames = 0;
        accepted.push(frame);
      } else if (this.speechActive) {
        accepted.push(frame);
        this.silenceFrames += 1;
        if (this.silenceFrames >= this.hangoverFrames) {
          this.speechActive = false;
          this.silenceFrames = 0;
          this.preRoll = [];
        }
      } else {
        this.preRoll.push(frame);
        if (this.preRoll.length > this.preRollFrames) this.preRoll.shift();
      }
    }

    return accepted;
  }
}

module.exports = { SpeechGate, FRAME_SAMPLES };
