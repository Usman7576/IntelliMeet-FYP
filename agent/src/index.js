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

/** Same SDK and grant shape the backend uses, plus publish rights. */
async function mintAgentToken(roomName) {
  const at = new AccessToken(config.LIVEKIT_API_KEY, config.LIVEKIT_API_SECRET, {
    identity: config.AGENT_IDENTITY,
    name: 'AI Translator',
    ttl: 60 * 60, // an agent stays for the whole meeting, unlike a browser join
  });

  at.addGrant({
    room: roomName,
    roomJoin: true,
    canSubscribe: true, // read the speakers
    canPublish: true, // publish translated tracks
    canPublishData: false,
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

  const agent = new RoomAgent();
  const token = await mintAgentToken(roomName);
  await agent.connect(config.LIVEKIT_URL, token);

  let shuttingDown = false;
  const stop = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[agent] ${signal} — shutting down`);
    try {
      await agent.shutdown();
      await dispose(); // release the native FFI client
    } catch (err) {
      console.error('[agent] shutdown error:', err.message);
    }
    process.exit(0);
  };

  process.on('SIGINT', () => void stop('SIGINT'));
  process.on('SIGTERM', () => void stop('SIGTERM'));
}

main().catch((err) => {
  console.error('[agent] fatal:', err);
  process.exit(1);
});
