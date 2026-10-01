/**
 * Test harness: joins a room and publishes synthesised speech as a real
 * LiveKit microphone track.
 *
 * This exists because the whole agent pipeline is unreachable without a
 * participant who actually publishes audio, and CI/headless browsers cannot
 * open a microphone. It uses Azure TTS to make the "voice", then pushes it
 * through the same rtc-node AudioSource the agent itself uses — so the agent
 * sees an ordinary speaker.
 *
 *   node test/fakeSpeaker.js --room abc-defg-hij
 */

const {
  Room,
  AudioSource,
  AudioFrame,
  LocalAudioTrack,
  TrackPublishOptions,
  TrackSource,
  dispose,
} = require('@livekit/rtc-node');
const { AccessToken } = require('livekit-server-sdk');

const config = require('../src/config');

const RATE = 16000;
const FRAME = RATE / 100; // 10 ms
const IDENTITY = 'fake-speaker';

const PHRASES = [
  'Hello everyone, can you hear me clearly?',
  'The project deadline is next Friday.',
];

async function speechPcm(text) {
  const ssml =
    `<speak version='1.0' xml:lang='en-US'>` +
    `<voice name='en-US-JennyNeural'>${text}</voice></speak>`;
  const res = await fetch(
    `https://${config.AZURE_SPEECH_REGION}.tts.speech.microsoft.com/cognitiveservices/v1`,
    {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': config.AZURE_SPEECH_KEY,
        'Content-Type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': 'riff-16khz-16bit-mono-pcm',
      },
      body: ssml,
    }
  );
  if (!res.ok) throw new Error(`TTS failed HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const body = buf.slice(0, 4).toString('latin1') === 'RIFF' ? buf.subarray(44) : buf;
  const samples = new Int16Array(body.byteLength >> 1);
  for (let i = 0; i < samples.length; i++) samples[i] = body.readInt16LE(i * 2);
  return samples;
}

async function main() {
  const i = process.argv.indexOf('--room');
  const roomName = i !== -1 ? process.argv[i + 1] : config.ROOM_NAME;
  if (!roomName) throw new Error('pass --room <meeting-id>');

  const at = new AccessToken(config.LIVEKIT_API_KEY, config.LIVEKIT_API_SECRET, {
    identity: IDENTITY,
    name: 'Fake Speaker',
    ttl: 600,
  });
  at.addGrant({ room: roomName, roomJoin: true, canPublish: true, canSubscribe: true });
  const token = await at.toJwt();

  const room = new Room();
  await room.connect(config.LIVEKIT_URL, token, { autoSubscribe: false, dynacast: false });
  console.log(`[fake] connected to "${roomName}" as "${IDENTITY}"`);

  const source = new AudioSource(RATE, 1, 1000);
  const track = LocalAudioTrack.createAudioTrack('microphone', source);
  const opts = new TrackPublishOptions();
  opts.source = TrackSource.SOURCE_MICROPHONE;
  await room.localParticipant.publishTrack(track, opts);
  console.log('[fake] published a microphone track');

  // Give the agent time to notice and open its Azure session.
  await new Promise((r) => setTimeout(r, 4000));

  const silence = new Int16Array(FRAME);
  const pushSilence = async (ms) => {
    for (let n = 0; n < ms / 10; n++) {
      await source.captureFrame(new AudioFrame(silence, RATE, 1, FRAME));
    }
  };

  for (const phrase of PHRASES) {
    console.log(`[fake] speaking: "${phrase}"`);
    const pcm = await speechPcm(phrase);
    for (let o = 0; o < pcm.length; o += FRAME) {
      const slice = pcm.subarray(o, Math.min(o + FRAME, pcm.length));
      const owned = new Int16Array(slice.length);
      owned.set(slice);
      // captureFrame resolves when consumed, which paces this at real time.
      await source.captureFrame(new AudioFrame(owned, RATE, 1, owned.length));
    }
    await pushSilence(2000); // let segmentation close the phrase
  }

  console.log('[fake] done speaking, holding the room open for 12s');
  await pushSilence(12000);

  await room.disconnect();
  await dispose();
  console.log('[fake] finished');
}

main().catch((err) => {
  console.error('[fake] fatal:', err);
  process.exit(1);
});
