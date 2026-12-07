/**
 * ============================================================
 * Agent configuration
 * ============================================================
 * Fails fast and loudly at startup rather than half-joining a room and dying
 * on the first utterance. Mirrors the validation style of
 * backend/config/environment.js so the two feel like one project.
 *
 * The agent is a server process, so AWS credentials stay here and are resolved
 * by the AWS SDK credential provider chain. They never reach a browser.
 * ============================================================
 */

const path = require('path');
const dotenv = require('dotenv');

// Load the agent's own .env, then fall back to the backend's, so a developer
// who already configured the backend does not have to copy credentials twice.
dotenv.config({ path: path.join(__dirname, '..', '.env') });
dotenv.config({ path: path.join(__dirname, '..', '..', 'backend', '.env') });

const REQUIRED = [
  'LIVEKIT_URL',
  'LIVEKIT_API_KEY',
  'LIVEKIT_API_SECRET',
  'AWS_REGION',
];

const missing = REQUIRED.filter((key) => !process.env[key]);
if (missing.length) {
  console.error(
    `\n❌  The translation agent cannot start — missing environment variables:\n   ${missing.join(
      '\n   '
    )}\n\n` +
      `   Set them in agent/.env (see agent/.env.example) or in backend/.env,\n` +
      `   which this agent also reads.\n`
  );
  process.exit(1);
}

const confidenceValue = process.env.MIN_TRANSCRIPT_CONFIDENCE;
const MIN_TRANSCRIPT_CONFIDENCE =
  confidenceValue === undefined || confidenceValue === '' ? 0.35 : Number(confidenceValue);
if (!Number.isFinite(MIN_TRANSCRIPT_CONFIDENCE) || MIN_TRANSCRIPT_CONFIDENCE < 0 || MIN_TRANSCRIPT_CONFIDENCE > 1) {
  console.error('\n❌  MIN_TRANSCRIPT_CONFIDENCE must be a number between 0 and 1.\n');
  process.exit(1);
}

/**
 * OPTIONAL static languages, always produced for every speaker.
 *
 * Empty by default: the languages normally come from LISTENERS, who announce
 * the language they want on the `ai-presence` data topic (see roomAgent.js).
 * A fixed room-wide list was the cause of the asymmetric-translation bug — it
 * produced one set of languages for everyone regardless of who was listening.
 * Set this only for testing, or to pre-warm a language you know is needed.
 */
const TARGET_LANGUAGES = (process.env.AGENT_TARGET_LANGUAGES || '')
  .split(',')
  .map((code) => code.trim().toLowerCase())
  .filter(Boolean);

module.exports = {
  LIVEKIT_URL: process.env.LIVEKIT_URL,
  LIVEKIT_API_KEY: process.env.LIVEKIT_API_KEY,
  LIVEKIT_API_SECRET: process.env.LIVEKIT_API_SECRET,

  AWS_REGION: process.env.AWS_REGION || process.env.MEETING_RECORDINGS_S3_REGION,

  /** Room to serve. Required — the agent joins one room per process. */
  ROOM_NAME: process.env.AGENT_ROOM || null,

  /** Identity prefix; the room sees e.g. "translator" as a participant. */
  AGENT_IDENTITY: process.env.AGENT_IDENTITY || 'translator',

  TARGET_LANGUAGES,
  MIN_TRANSCRIPT_CONFIDENCE,

  /**
   * FALLBACK recognition language, used only for a speaker who has not
   * announced `speak` yet. Each speaker's real language comes from their own
   * presence announcement.
   */
  SOURCE_LANGUAGE: (process.env.AGENT_SOURCE_LANGUAGE || 'en').toLowerCase(),

  /**
   * How long the agent waits in a room with no people before leaving, in ms.
   *
   * The agent is itself a participant, so while it stays LiveKit never sees
   * the room as empty: the room never closes, the meeting is never marked
   * ENDED, and the S3 recording keeps running. Leaving after this grace lets
   * the room close normally. The grace also covers the gap between the
   * backend starting the agent and the first person actually connecting.
   */
  EMPTY_ROOM_GRACE_MS: Math.max(1000, parseInt(process.env.AGENT_EMPTY_ROOM_GRACE_MS, 10) || 30000),

  /**
   * Transcript capture. The agent asks the backend whether the meeting is
   * being transcribed, and posts each finished sentence back to it. Both
   * values normally come from backend/.env, which this process also reads.
   */
  BACKEND_INTERNAL_URL: (
    process.env.BACKEND_INTERNAL_URL || `http://127.0.0.1:${process.env.PORT || 3001}/api`
  ).replace(/\/$/, ''),
  AGENT_INTERNAL_SECRET: process.env.AGENT_INTERNAL_SECRET || null,

  /** Transcribe Streaming input and Polly output use 16 kHz mono PCM. */
  AUDIO_SAMPLE_RATE: 16000,
  AUDIO_CHANNELS: 1,
};
