/**
 * ============================================================
 * Agent configuration
 * ============================================================
 * Fails fast and loudly at startup rather than half-joining a room and dying
 * on the first utterance. Mirrors the validation style of
 * backend/config/environment.js so the two feel like one project.
 *
 * The agent is a SERVER process, so it legitimately holds the LiveKit API
 * secret and the Azure Speech key. Neither ever reaches a browser.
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
  'AZURE_SPEECH_KEY',
  'AZURE_SPEECH_REGION',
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

  AZURE_SPEECH_KEY: process.env.AZURE_SPEECH_KEY,
  AZURE_SPEECH_REGION: process.env.AZURE_SPEECH_REGION,

  /** Room to serve. Required — the agent joins one room per process. */
  ROOM_NAME: process.env.AGENT_ROOM || null,

  /** Identity prefix; the room sees e.g. "translator" as a participant. */
  AGENT_IDENTITY: process.env.AGENT_IDENTITY || 'translator',

  TARGET_LANGUAGES,

  /**
   * FALLBACK recognition language, used only for a speaker who has not
   * announced `speak` yet. Each speaker's real language comes from their own
   * presence announcement.
   */
  SOURCE_LANGUAGE: (process.env.AGENT_SOURCE_LANGUAGE || 'en').toLowerCase(),

  /**
   * How long a pause ends a sentence, in ms. Every sentence waits this long
   * after the speaker stops before translation begins, so it is a direct
   * latency lever. Lower (500-600) = faster but long sentences get split into
   * fragments; higher = whole sentences but slower. Azure accepts 100-5000.
   */
  SEGMENTATION_SILENCE_MS: String(
    Math.min(5000, Math.max(100, parseInt(process.env.AGENT_SEGMENTATION_SILENCE_MS, 10) || 800))
  ),

  /** Azure emits 16 kHz mono PCM for translation synthesis (measured). */
  AUDIO_SAMPLE_RATE: 16000,
  AUDIO_CHANNELS: 1,
};
