/**
 * ============================================================
 * AI Routes  (/api/ai)
 * ============================================================
 * Endpoints backing the in-meeting real-time translation feature.
 *
 * Every route requires a valid JWT because translation calls incur cost.
 * ============================================================
 */

const express = require('express');

const { protect } = require('../middleware/authMiddleware');
const { translationLimiter } = require('../middleware/rateLimiter');
const { translateValidation } = require('../validators/aiValidators');
const { getAiConfig, translate } = require('../controllers/aiController');

const router = express.Router();

/** Every AI endpoint is for signed-in users only. */
router.use(protect);

/** What this deployment supports. Cheap, and safe to call on meeting load. */
router.get('/config', getAiConfig);

/** One call per finalised utterance — see translationLimiter for the maths. */
router.post('/translate', translationLimiter, translateValidation, translate);

module.exports = router;
