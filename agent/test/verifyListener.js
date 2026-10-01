/**
 * Closes the loop: joins as a LISTENER, subscribes ONLY to the agent's
 * translated track, and counts the audio it actually receives.
 *
 * "The agent published a track" and "a listener hears translated speech" are
 * different claims. This verifies the second one.
 *
 *   node test/verifyListener.js --room agent-test-room --lang ur
 */

const {
  Room,
  RoomEvent,
  TrackKind,
  AudioStream,
  dispose,
} = require('@livekit/rtc-node');
const { AccessToken } = require('livekit-server-sdk');

const config = require('../src/config');

const arg = (flag, fallback) => {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

async function main() {
  const roomName = arg('--room', config.ROOM_NAME);
  const lang = arg('--lang', 'ur');
  const seconds = Number(arg('--seconds', '35'));
  if (!roomName) throw new Error('pass --room <meeting-id>');

  const at = new AccessToken(config.LIVEKIT_API_KEY, config.LIVEKIT_API_SECRET, {
    identity: 'verify-listener',
    name: 'Verifying Listener',
    ttl: 600,
  });
  at.addGrant({ room: roomName, roomJoin: true, canPublish: false, canSubscribe: true });

  const room = new Room();
  const stats = { originalFrames: 0, translatedFrames: 0, translatedSamples: 0, tracks: [] };

  room.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
    if (track.kind !== TrackKind.KIND_AUDIO) return;

    const name = publication.name || '(unnamed)';
    stats.tracks.push(`${participant.identity} / "${name}"`);
    const isTranslation = name.startsWith('translation:');
    const wanted = isTranslation && name.endsWith(`:${lang}`);

    console.log(
      `[listener] subscribed: ${participant.identity} "${name}"` +
        (isTranslation ? (wanted ? '  <- MY LANGUAGE' : '  (other language)') : '  (original voice)')
    );

    const stream = new AudioStream(track, { sampleRate: 16000, numChannels: 1 });
    void (async () => {
      for await (const frame of stream) {
        // Count only frames carrying actual signal, so silence padding does
        // not masquerade as translated speech.
        let peak = 0;
        for (let i = 0; i < frame.data.length; i++) {
          const v = Math.abs(frame.data[i]);
          if (v > peak) peak = v;
        }
        if (peak < 200) continue;

        if (wanted) {
          stats.translatedFrames++;
          stats.translatedSamples += frame.samplesPerChannel;
        } else if (!isTranslation) {
          stats.originalFrames++;
        }
      }
    })();
  });

  await room.connect(config.LIVEKIT_URL, await at.toJwt(), {
    autoSubscribe: true,
    dynacast: false,
  });
  console.log(`[listener] connected to "${roomName}", want language "${lang}"`);
  console.log(`[listener] listening for ${seconds}s...`);

  await new Promise((r) => setTimeout(r, seconds * 1000));

  console.log('\n================ RESULT ================');
  console.log('audio tracks seen:');
  for (const t of stats.tracks) console.log(`   ${t}`);
  console.log(`\nnon-silent frames of ORIGINAL voice   : ${stats.originalFrames}`);
  console.log(`non-silent frames of TRANSLATED voice : ${stats.translatedFrames}`);
  console.log(
    `translated audio received             : ${(stats.translatedSamples / 16000).toFixed(2)}s`
  );
  console.log(
    `\n${
      stats.translatedFrames > 0
        ? 'PASS — a listener really does receive synthesised translated audio.'
        : 'FAIL — no translated audio arrived.'
    }`
  );

  await room.disconnect();
  await dispose();
}

main().catch((err) => {
  console.error('[listener] fatal:', err);
  process.exit(1);
});
