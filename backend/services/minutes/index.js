/**
 * ============================================================
 * Minutes providers
 * ============================================================
 * Picks the AI that writes meeting minutes from MINUTES_PROVIDER. To add
 * another (Bedrock, Claude, OpenAI-compatible, a local Ollama…), create a
 * file with the same exports as geminiProvider.js and register it below.
 * Nothing else in the backend changes.
 * ============================================================
 */

const config = require('../../config/environment');
const gemini = require('./geminiProvider');

const PROVIDERS = { gemini };

/** The configured provider, or null when minutes are off / unknown. */
const current = () => (config.MINUTES_PROVIDER === 'none' ? null : PROVIDERS[config.MINUTES_PROVIDER] || null);

module.exports = { current, PROVIDERS };
