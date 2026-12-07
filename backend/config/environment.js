/**
 * ============================================================
 * Environment Configuration
 * ============================================================
 * Centralises all environment variable access behind a single
 * validated module. The server will fail-fast at startup if any
 * required variable is missing or invalid, preventing silent
 * misconfiguration in production.
 * ============================================================
 */

const dotenv = require('dotenv');
const path = require('path');
const { parseTrustProxy } = require('../utils/trustProxy');

// Load .env from the backend root directory
dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

// ---- Required variable validation ----
const REQUIRED_VARS = [
  'MONGODB_URI',
  'JWT_SECRET',
  'GOOGLE_CLIENT_ID',
];

const missing = REQUIRED_VARS.filter((key) => !process.env[key]);

if (missing.length > 0) {
  console.error(
    `\n❌  Missing required environment variables:\n   ${missing.join('\n   ')}\n`
  );
  console.error('   → Copy .env.example to .env and fill in the values.\n');
  process.exit(1);
}

// ---- Warn if using default JWT secret in production ----
if (
  process.env.NODE_ENV === 'production' &&
  process.env.JWT_SECRET === 'CHANGE_ME_TO_A_STRONG_RANDOM_SECRET'
) {
  console.error(
    '\n❌  JWT_SECRET must be changed from its default value in production.\n'
  );
  process.exit(1);
}

// ---- Export typed configuration ----
module.exports = {
  /** Current runtime environment */
  NODE_ENV: process.env.NODE_ENV || 'development',

  /** Server port */
  PORT: parseInt(process.env.PORT, 10) || 3001,

  /**
   * Which proxies in front of Node to trust for the client IP (Nginx on
   * EC2). Without this every user shares one rate-limit bucket. See
   * utils/trustProxy.js for the accepted values.
   */
  TRUST_PROXY: parseTrustProxy(process.env.TRUST_PROXY, process.env.NODE_ENV || 'development'),

  /** MongoDB connection URI */
  MONGODB_URI: process.env.MONGODB_URI,

  /** Secret key used to sign JWTs */
  JWT_SECRET: process.env.JWT_SECRET,

  /** JWT token lifetime (e.g. '7d', '24h', '30m') */
  JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN || '7d',

  /** Bcrypt cost factor — higher = slower + more secure */
  BCRYPT_SALT_ROUNDS: parseInt(process.env.BCRYPT_SALT_ROUNDS, 10) || 10,

  /** Google OAuth client id (audience for ID-token verification) */
  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,

  /**
   * Public URL of the frontend. Used to build links we put in emails
   * (password reset) and meeting invitations. NEVER derived from
   * request headers, which an attacker controls.
   */
  FRONTEND_URL: (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, ''),

  /** LiveKit (optional until the media migration lands) */
  LIVEKIT_URL: process.env.LIVEKIT_URL || null,
  LIVEKIT_API_KEY: process.env.LIVEKIT_API_KEY || null,
  LIVEKIT_API_SECRET: process.env.LIVEKIT_API_SECRET || null,

  /**
   * Server-side translation agent (agent/). Its LiveKit identity starts with
   * this prefix; the backend uses it to tell the agent apart from people, so
   * the agent never counts as a meeting participant. Must match the agent's
   * own AGENT_IDENTITY.
   */
  TRANSLATION_AGENT_IDENTITY: process.env.AGENT_IDENTITY || 'translator',

  /**
   * The backend starts one agent process per active meeting by default.
   * Set AGENT_AUTOSTART=false when managing the agent process manually.
   */
  AGENT_AUTOSTART: process.env.AGENT_AUTOSTART !== 'false',

  /**
   * Shared secret the translation agent presents to /api/internal when it
   * saves transcript sentences. Only the backend and the agent know it; the
   * agent reads it from this same backend/.env. Unset = transcript capture
   * from the agent is refused (503).
   */
  AGENT_INTERNAL_SECRET: process.env.AGENT_INTERNAL_SECRET || null,

  /**
   * Meeting minutes. MINUTES_PROVIDER picks the AI that writes them
   * (services/minutes/); 'none' turns minutes off but still stores the
   * transcript. Swap providers by changing these, not code.
   */
  MINUTES_PROVIDER: (process.env.MINUTES_PROVIDER || 'gemini').toLowerCase(),
  GEMINI_API_KEY: process.env.GEMINI_API_KEY || null,
  GEMINI_MODEL: process.env.GEMINI_MODEL || 'gemini-3.8-flash',
  GEMINI_FALLBACK_MODEL: process.env.GEMINI_FALLBACK_MODEL || 'gemini-2.5-flash',
  /** Wait after a meeting ends before writing minutes, so the agent's last sentences land. */
  MINUTES_DELAY_MS: Math.max(0, parseInt(process.env.MINUTES_DELAY_MS, 10) || 15000),

  /** Most agent processes this server runs at once. */
  AGENT_MAX_ROOMS: Math.max(1, parseInt(process.env.AGENT_MAX_ROOMS, 10) || 5),

  /** Agent entry point. Defaults to the agent/ folder next to backend/. */
  AGENT_ENTRY: process.env.AGENT_ENTRY || path.resolve(__dirname, '..', '..', 'agent', 'src', 'index.js'),

  /**
   * Optional S3 destination for LiveKit Egress recordings. Credentials are
   * used only by the backend to ask LiveKit to write into S3.
   */
  MEETING_RECORDINGS_S3_BUCKET: process.env.MEETING_RECORDINGS_S3_BUCKET || null,
  MEETING_RECORDINGS_S3_REGION: process.env.MEETING_RECORDINGS_S3_REGION || null,
  MEETING_RECORDINGS_S3_ACCESS_KEY: process.env.MEETING_RECORDINGS_S3_ACCESS_KEY || null,
  MEETING_RECORDINGS_S3_SECRET: process.env.MEETING_RECORDINGS_S3_SECRET || null,
  MEETING_RECORDINGS_S3_SESSION_TOKEN: process.env.MEETING_RECORDINGS_S3_SESSION_TOKEN || null,

  /** AWS region used by Transcribe Streaming, Translate, and Polly. */
  AWS_REGION: process.env.AWS_REGION || process.env.MEETING_RECORDINGS_S3_REGION || null,

  /**
   * Translation provider. AWS Translate is preferred; Google Cloud Translation
   * remains an optional fallback for deployments without an AWS region.
   */
  GOOGLE_TRANSLATE_API_KEY: process.env.GOOGLE_TRANSLATE_API_KEY || null,

  /**
   * Allowed CORS origins (parsed into an array).
   *
   * Development accepts this machine on any port, over http or https, plus
   * private-network addresses (10.x, 172.16–31.x, 192.168.x) so a second
   * device on the same Wi-Fi can use `npm run dev:lan`. Production never takes
   * this branch — it uses the explicit CORS_ORIGIN list only.
   */
  CORS_ORIGIN: process.env.NODE_ENV === 'development' || !process.env.NODE_ENV
    ? [
        /^https?:\/\/localhost(:\d+)?$/,
        /^https?:\/\/127\.0\.0\.1(:\d+)?$/,
        /^https?:\/\/10\.\d{1,3}\.\d{1,3}\.\d{1,3}(:\d+)?$/,
        /^https?:\/\/172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}(:\d+)?$/,
        /^https?:\/\/192\.168\.\d{1,3}\.\d{1,3}(:\d+)?$/,
        ...(process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(',').map((origin) => origin.trim()) : []),
      ]
    : process.env.CORS_ORIGIN
      ? process.env.CORS_ORIGIN.split(',').map((origin) => origin.trim())
      : ['http://localhost:5173', 'http://localhost:5174'],
};
