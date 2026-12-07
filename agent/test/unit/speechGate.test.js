const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { SpeechGate, FRAME_SAMPLES } = require('../../src/speechGate');

describe('Per-speaker WebRTC speech gate', () => {
  test('digital silence never reaches the recognizer', () => {
    const gate = new SpeechGate();
    const accepted = gate.process(new Int16Array(FRAME_SAMPLES * 100));
    assert.deepEqual(accepted, []);
  });

  test('keeps pre-roll and a short silence tail around detected speech', () => {
    let frameNumber = 0;
    const detector = {
      process(frame) {
        frameNumber += 1;
        const marker = frame.readInt16LE(0);
        return marker === 21 || marker === 23;
      },
    };
    const gate = new SpeechGate({ detector });
    const input = new Int16Array(FRAME_SAMPLES * 60);
    for (let frame = 0; frame < 60; frame += 1) {
      input.fill(frame + 1, frame * FRAME_SAMPLES, (frame + 1) * FRAME_SAMPLES);
    }

    const accepted = gate.process(input);
    assert.deepEqual(accepted.map((frame) => frame[0]), Array.from({ length: 53 }, (_, i) => i + 1));
    assert.deepEqual(gate.process(new Int16Array(FRAME_SAMPLES * 10)), []);
  });

  test('buffers incomplete frames until a complete 10 ms frame is available', () => {
    let frameCount = 0;
    const gate = new SpeechGate({
      detector: { process: () => { frameCount += 1; return false; } },
    });

    assert.deepEqual(gate.process(new Int16Array(FRAME_SAMPLES - 1)), []);
    assert.equal(frameCount, 0);
    assert.deepEqual(gate.process(new Int16Array(1)), []);
    assert.equal(frameCount, 1);
  });
});
