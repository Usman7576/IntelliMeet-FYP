/**
 * ============================================================
 * AI Controller — translation and capability probe
 * ============================================================
 * Thin request/response layer. AWS speech processing stays in the server-side
 * LiveKit agent; text translation is exposed through translationService.js.
 * ============================================================
 */

const { sendSuccess } = require('../utils/apiResponse');
const config = require('../config/environment');
const translationService = require('../services/translationService');

/**
 * GET /api/ai/config
 *
 * Tells the client what this deployment can actually do, so the UI can show
 * "AI translation is not configured" instead of offering a control that will
 * fail on click. AWS deployments get their language choices from Translate's
 * live catalog; credentials, region, and provider details are never exposed.
 */
const getAiConfig = async (_req, res, next) => {
  try {
    const languages = await translationService.getSupportedLanguages();
    return sendSuccess(res, 200, 'AI configuration', {
      speechEnabled: Boolean(
        config.AWS_REGION && config.LIVEKIT_URL && config.AGENT_AUTOSTART
      ),
      translationEnabled: translationService.isConfigured(),
      agentIdentityPrefix: config.TRANSLATION_AGENT_IDENTITY,
      languages: languages.map(({ code, label, rtl, transcriptionSupported, speechSynthesisSupported, targetSupported }) => ({
        code,
        label,
        rtl,
        transcriptionSupported,
        speechSynthesisSupported,
        translationSupported: targetSupported,
      })),
    });
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /api/ai/translate  { text, sourceLanguage, targetLanguage }
 *
 * Returns ONLY the translated text. Called once per finalised utterance —
 * never for interim recognition results.
 */
const translate = async (req, res, next) => {
  try {
    const { text, sourceLanguage, targetLanguage } = req.body;

    const translatedText = await translationService.translateText(
      text,
      sourceLanguage,
      targetLanguage
    );

    // Log that a translation happened and how big it was — never the text
    // itself, which is the content of a private meeting.
    console.log(`[AI] Translated ${sourceLanguage} → ${targetLanguage} (${text.length} chars)`);

    return sendSuccess(res, 200, 'Translated', {
      translatedText,
      sourceLanguage,
      targetLanguage,
    });
  } catch (err) {
    return next(err);
  }
};

module.exports = { getAiConfig, translate };
