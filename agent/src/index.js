/**
 * ============================================================
 * IntelliMeet translation agent — entry point
 * ============================================================
 * One process serves one room:
 *
 *   node src/index.js --room abc-defg-hij
 *   AGENT_ROOM=abc-defg-hij node src/index.js
 *
 * It mints its own LiveKit token from the API key/secret, joins as a
 * participant, and publishes one translated audio track per
 * (speaker x target language).
 * ============================================================
 */

const { AccessToken } = require('livekit-server-sdk');
const { dispose } = require('@livekit/rtc-node');

const config = require('./config');
const { RoomAgent } = require('./roomAgent');
const { fetchTranscriptConfig, createTranscriptUploader } = require('./backendClient');

/** How often to re-read the meeting's transcript settings from the backend. */
const TRANSCRIPT_REFRESH_MS = 30_000;

/** Same SDK and grant shape the backend uses, plus publish rights. */
async function mintAgentToken(roomName) {
  const at = new AccessToken(config.LIVEKIT_API_KEY, config.LIVEKIT_API_SECRET, {
    identity: config.AGENT_IDENTITY,
    name: 'AI Translator',
    ttl: 60 * 60, // an agent stays for the whole meeting, unlike a browser join
  });
  // Join as an AGENT participant, so the meeting recording can put the
  // translated voices on their own channel instead of over people's speech.
  at.kind = 'agent';

  at.addGrant({
    room: roomName,
    roomJoin: true,
    canSubscribe: true, // read the speakers
    canPublish: true, // publish translated tracks
    canPublishData: true, // required for live transcript packets on the transcript topic
    roomAdmin: false, // no more authority than it needs
  });

  return at.toJwt(); // a Promise in livekit-server-sdk 2.x
}

function roomNameFromArgs() {
  const index = process.argv.indexOf('--room');
  if (index !== -1 && process.argv[index + 1]) return process.argv[index + 1];
  return config.ROOM_NAME;
}

async function main() {
  const roomName = roomNameFromArgs();
  if (!roomName) {
    console.error(
      '\n❌  No room specified.\n\n' +
        '   node src/index.js --room <meeting-id>\n' +
        '   or set AGENT_ROOM in agent/.env\n'
    );
    process.exit(1);
  }

  config.ROOM_NAME = roomName;

  let shuttingDown = false;
  // Defined before the agent so its onIdle callback can call it. `agent` is
  // assigned before any idle event can fire (they need a connected room).
  let agent = null;
  let refreshTimer = null;
  const uploader = createTranscriptUploader(roomName);
  const stop = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[agent] ${signal} — shutting down`);
    try {
      if (refreshTimer) clearInterval(refreshTimer);
      await agent.shutdown();
      // Deliver the last sentences before the process goes away.
      await uploader.close();
      await dispose(); // release the native FFI client
    } catch (err) {
      console.error('[agent] shutdown error:', err.message);
    }
    process.exit(0);
  };

  process.on('SIGINT', () => void stop('SIGINT'));
  process.on('SIGTERM', () => void stop('SIGTERM'));

  // Leave when the room has no people (or was closed), so LiveKit can close
  // the room, the meeting can end and the recording can stop.
  agent = new RoomAgent({
    onIdle: (reason) => void stop(reason),
    onTranscript: (sentence) => uploader.add(sentence),
  });

  // Is this meeting being transcribed? Asked before joining, so the first
  // sentence is already captured, then re-checked in case the host changes it.
  const applyTranscriptConfig = async () => {
    const t = await fetchTranscriptConfig(roomName);
    if (t.reason) console.warn(`[agent] transcript settings unavailable (${t.reason}); transcription off`);
    agent.setSupportedLanguages(t.supportedLanguages);
    agent.setTranscript(t);
  };
  await applyTranscriptConfig();
  refreshTimer = setInterval(() => void applyTranscriptConfig(), TRANSCRIPT_REFRESH_MS);
  if (typeof refreshTimer.unref === 'function') refreshTimer.unref();

  const token = await mintAgentToken(roomName);
  await agent.connect(config.LIVEKIT_URL, token);
}

// Run only when started as a program (node src/index.js), so tests can
// require this file to check the token without joining a room.
if (require.main === module) {
  main().catch((err) => {
    console.error('[agent] fatal:', err);
    process.exit(1);
  });
}

module.exports = { mintAgentToken };
