/**
 * End-to-end proof of LISTENER-CONTROLLED, PER-LISTENER fan-out.
 *
 * Three real participants join a real LiveKit room alongside the agent:
 *   A  speaks English, wants English, AI ON   (publishes English speech)
 *   B  speaks Urdu,    wants Urdu,    AI ON   (publishes Urdu speech)
 *   C  speaks English, wants English, AI OFF  (listens only)
 *
 * Phase 1 — expected agent output:
 *   translation:A:ur   A's English for B              (B wants ur)
 *   translation:B:en   B's Urdu for A                 (A wants en)
 *   and NOTHING else: no A:en, no B:ur (no-op pairs), and C, with AI off,
 *   causes no session at all.
 *
 * Phase 2 — C turns AI on wanting French. Expected additions:
 *   translation:A:fr and translation:B:fr    (fan-out to a third language)
 *
 * Phase 3 — C turns AI off again. Expected: the French tracks are CLOSED,
 *   because no listener wants French any more.
 *
 * Also verifies that B actually RECEIVES audio on translation:A:ur.
 *
 *   node src/index.js --room fanout-test        (terminal 1)
 *   node test/fanout.js --room fanout-test      (terminal 2)
 */

const {
  Room,
  RoomEvent,
  TrackKind,
  AudioSource,
  AudioFrame,
  AudioStream,
  LocalAudioTrack,
  TrackPublishOptions,
  TrackSource,
  dispose,
} = require('@livekit/rtc-node');
const { AccessToken } = require('livekit-server-sdk');
const config = require('../src/config');

const RATE = 16000;
const FRAME = RATE / 100;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString().slice(11, 23);

const arg = (flag, fallback) => {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

async function tts(text, voice, lang) {
  const ssml = `<speak version='1.0' xml:lang='${lang}'><voice name='${voice}'>${text}</voice></speak>`;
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
  if (!res.ok) throw new Error(`TTS HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const body = buf.slice(0, 4).toString('latin1') === 'RIFF' ? buf.subarray(44) : buf;
  const out = new Int16Array(body.byteLength >> 1);
  for (let i = 0; i < out.length; i++) out[i] = body.readInt16LE(i * 2);
  return out;
}

async function join(roomName, identity) {
  const at = new AccessToken(config.LIVEKIT_API_KEY, config.LIVEKIT_API_SECRET, {
    identity,
    name: identity,
    ttl: 900,
  });
  // Same grant shape as the app's browser tokens, including data publish.
  at.addGrant({ room: roomName, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: true });
  const room = new Room();
  await room.connect(config.LIVEKIT_URL, await at.toJwt(), { autoSubscribe: true, dynacast: false });
  return room;
}

/** Current presence per room, so the heartbeat re-sends the LATEST state. */
const presenceState = new Map();

function announce(room, state) {
  presenceState.set(room, state);
  const { on, speak, hear } = state;
  const body = JSON.stringify({ on, lang: speak, speak, hear });
  return room.localParticipant.publishData(new TextEncoder().encode(body), {
    reliable: true,
    topic: 'ai-presence',
  });
}

/**
 * Heartbeat exactly as the real client does (useAiTranslation.ts,
 * PRESENCE_HEARTBEAT_MS = 10 s). Without it every participant goes stale after
 * 25 s and the agent — correctly — closes every session. An earlier run of this
 * test failed for precisely that reason: a harness bug, not an agent bug.
 */
function startHeartbeat() {
  return setInterval(() => {
    for (const [room, state] of presenceState) void announce(room, state).catch(() => {});
  }, 10_000);
}

async function publishMic(room) {
  const source = new AudioSource(RATE, 1, 1000);
  const track = LocalAudioTrack.createAudioTrack('microphone', source);
  const opts = new TrackPublishOptions();
  opts.source = TrackSource.SOURCE_MICROPHONE;
  await room.localParticipant.publishTrack(track, opts);
  return source;
}

/** Real end-of-speech times, per speaker, for the true NFR measurement. */
const speechEndedAtBy = {};
/** When each LISTENER received its first non-silent translated frame. */
const firstHeardAt = {};

async function speak(source, pcm, who) {
  for (let o = 0; o < pcm.length; o += FRAME) {
    const slice = pcm.subarray(o, Math.min(o + FRAME, pcm.length));
    const owned = new Int16Array(slice.length);
    owned.set(slice);
    await source.captureFrame(new AudioFrame(owned, RATE, 1, owned.length));
  }
  // captureFrame resolves once a frame fits in the source's 1 s queue, so the
  // last word may still be queued. Wait until it has actually played out —
  // otherwise "stopped speaking" is logged up to a second early and the
  // measured latency is inflated.
  await source.waitForPlayout();
  // Same machine clock as the agent's [agent] timestamps, so the two logs
  // can be subtracted directly.
  if (who) {
    speechEndedAtBy[who] = Date.now();
    console.log(`[test] ${stamp()} ${who} STOPPED SPEAKING`);
  }
  const silence = new Int16Array(FRAME);
  for (let i = 0; i < 180; i++) await source.captureFrame(new AudioFrame(silence, RATE, 1, FRAME));
}

/** Names of translation tracks currently published by the agent, as seen by `room`. */
function translationTracks(room) {
  const names = [];
  for (const p of room.remoteParticipants.values()) {
    for (const pub of p.trackPublications.values()) {
      if (String(pub.name || '').startsWith('translation:')) names.push(pub.name);
    }
  }
  return names.sort();
}

function expectSet(label, actual, expected) {
  const a = new Set(actual);
  const e = new Set(expected);
  const missing = [...e].filter((x) => !a.has(x));
  const extra = [...a].filter((x) => !e.has(x));
  const ok = missing.length === 0 && extra.length === 0;
  console.log(`\n${ok ? 'PASS' : 'FAIL'}  ${label}`);
  console.log(`   expected: ${[...e].sort().join(', ') || '(none)'}`);
  console.log(`   actual  : ${[...a].sort().join(', ') || '(none)'}`);
  if (missing.length) console.log(`   missing : ${missing.join(', ')}`);
  if (extra.length) console.log(`   extra   : ${extra.join(', ')}`);
  return ok;
}

async function waitFor(room, predicate, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate(translationTracks(room))) return true;
    await sleep(500);
  }
  return false;
}

async function main() {
  const roomName = arg('--room', 'fanout-test');
  const results = [];

  console.log(`[test] ${stamp()} joining A, B, C to "${roomName}"`);
  const A = await join(roomName, 'user-A');
  const B = await join(roomName, 'user-B');
  const C = await join(roomName, 'user-C');

  // B measures what it actually hears on the translation of A's speech.
  let bHeardFromA = 0;
  B.on(RoomEvent.TrackSubscribed, (track, pub) => {
    if (track.kind !== TrackKind.KIND_AUDIO || pub.name !== 'translation:user-A:ur') return;
    console.log(`[test] ${stamp()} B subscribed to translation:user-A:ur`);
    const stream = new AudioStream(track, { sampleRate: RATE, numChannels: 1 });
    void (async () => {
      for await (const frame of stream) {
        let peak = 0;
        for (let i = 0; i < frame.data.length; i++) peak = Math.max(peak, Math.abs(frame.data[i]));
        if (peak >= 200) {
          if (!firstHeardAt['user-B']) {
            firstHeardAt['user-B'] = Date.now();
            console.log(`[test] ${stamp()} user-B FIRST HEARD translation of user-A`);
          }
          bHeardFromA += frame.samplesPerChannel;
        }
      }
    })();
  });

  // ...and A measures what it hears on the translation of B's speech. Bug 2 is
  // about SYMMETRY, so proving only A->B would prove nothing.
  let aHeardFromB = 0;
  A.on(RoomEvent.TrackSubscribed, (track, pub) => {
    if (track.kind !== TrackKind.KIND_AUDIO || pub.name !== 'translation:user-B:en') return;
    console.log(`[test] ${stamp()} A subscribed to translation:user-B:en`);
    const stream = new AudioStream(track, { sampleRate: RATE, numChannels: 1 });
    void (async () => {
      for await (const frame of stream) {
        let peak = 0;
        for (let i = 0; i < frame.data.length; i++) peak = Math.max(peak, Math.abs(frame.data[i]));
        if (peak >= 200) {
          if (!firstHeardAt['user-A']) {
            firstHeardAt['user-A'] = Date.now();
            console.log(`[test] ${stamp()} user-A FIRST HEARD translation of user-B`);
          }
          aHeardFromB += frame.samplesPerChannel;
        }
      }
    })();
  });

  const heartbeat = startHeartbeat();
  const micA = await publishMic(A);
  const micB = await publishMic(B);

  // Everyone advertises their languages — C included, even with AI off.
  await announce(A, { on: true, speak: 'en', hear: 'en' });
  await announce(B, { on: true, speak: 'ur', hear: 'ur' });
  await announce(C, { on: false, speak: 'en', hear: 'en' });

  console.log(`[test] ${stamp()} phase 1: waiting for the agent to fan out`);
  await waitFor(C, (t) => t.includes('translation:user-A:ur') && t.includes('translation:user-B:en'), 30_000);
  await sleep(3000); // let any wrongly-produced extra tracks show up too
  results.push(
    expectSet(
      'Phase 1 — per-listener fan-out; C (AI off) causes no session',
      translationTracks(C),
      ['translation:user-A:ur', 'translation:user-B:en']
    )
  );

  console.log(`[test] ${stamp()} A speaks English, B speaks Urdu`);
  const [enPcm, urPcm] = await Promise.all([
    tts('Hello everyone, the project deadline is next Friday.', 'en-US-JennyNeural', 'en-US'),
    tts('السلام علیکم، کیا آپ مجھے سن سکتے ہیں؟', 'ur-PK-UzmaNeural', 'ur-PK'),
  ]);
  await Promise.all([speak(micA, enPcm, 'user-A'), speak(micB, urPcm, 'user-B')]);
  const speechEndedAt = Date.now();
  console.log(`[test] ${stamp()} speech ended; polling for translated audio (limit 15s)`);

  // Poll rather than sleep a fixed time, so this measures real latency.
  let firstBothAt = 0;
  while (Date.now() - speechEndedAt < 15_000) {
    if (!firstBothAt && bHeardFromA > RATE * 0.5 && aHeardFromB > RATE * 0.5) {
      firstBothAt = Date.now();
    }
    if (firstBothAt && Date.now() - firstBothAt > 3000) break; // let the rest play out
    await sleep(250);
  }
  if (firstBothAt) {
    console.log(
      `[test] both directions audible ${firstBothAt - speechEndedAt}ms after speech ended`
    );
  }

  const heardSeconds = bHeardFromA / RATE;
  const heardOk = heardSeconds > 0.5;
  console.log(`\n${heardOk ? 'PASS' : 'FAIL'}  A -> B: B actually receives A's English as Urdu audio`);
  console.log(`   non-silent translated audio received by B: ${heardSeconds.toFixed(2)}s`);
  results.push(heardOk);

  const reverseSeconds = aHeardFromB / RATE;
  const reverseOk = reverseSeconds > 0.5;
  console.log(`\n${reverseOk ? 'PASS' : 'FAIL'}  B -> A: A actually receives B's Urdu as English audio`);
  console.log(`   non-silent translated audio received by A: ${reverseSeconds.toFixed(2)}s`);
  results.push(reverseOk);

  console.log(`\n[test] ${stamp()} phase 2: C turns AI ON wanting French`);
  await announce(C, { on: true, speak: 'en', hear: 'fr' });
  await waitFor(C, (t) => t.includes('translation:user-A:fr') && t.includes('translation:user-B:fr'), 30_000);
  await sleep(2000);
  results.push(
    expectSet(
      'Phase 2 — a new listener language fans out for EVERY speaker',
      translationTracks(A),
      ['translation:user-A:fr', 'translation:user-A:ur', 'translation:user-B:en', 'translation:user-B:fr']
    )
  );

  console.log(`\n[test] ${stamp()} phase 3: C turns AI OFF again`);
  await announce(C, { on: false, speak: 'en', hear: 'fr' });
  await waitFor(A, (t) => !t.some((n) => n.endsWith(':fr')), 30_000);
  await sleep(2000);
  results.push(
    expectSet(
      'Phase 3 — French sessions close when no listener wants French',
      translationTracks(A),
      ['translation:user-A:ur', 'translation:user-B:en']
    )
  );

  console.log('\n=== END-TO-END: speaker stops -> listener RECEIVES translated audio (NFR <= 3000 ms) ===');
  for (const [speaker, listener, label] of [
    ['user-A', 'user-B', 'A (English) -> B hears Urdu  '],
    ['user-B', 'user-A', 'B (Urdu)    -> A hears English'],
  ]) {
    const end = speechEndedAtBy[speaker];
    const heard = firstHeardAt[listener];
    if (end && heard) {
      const ms = heard - end;
      console.log(`${label}: ${String(ms).padStart(5)} ms  ${ms <= 3000 ? 'MEETS NFR' : 'OVER NFR'}`);
    } else {
      console.log(`${label}: not measured`);
    }
  }

  const passed = results.filter(Boolean).length;
  console.log(`\n==================== ${passed}/${results.length} PASSED ====================`);

  clearInterval(heartbeat);
  await Promise.all([A.disconnect(), B.disconnect(), C.disconnect()]);
  await dispose();
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => {
  console.error('[test] fatal:', err);
  process.exit(1);
});
