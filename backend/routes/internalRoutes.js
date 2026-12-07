/**
 * ============================================================
 * Internal Routes  (/api/internal) — translation agent only
 * ============================================================
 * Mounted before the general rate limiter: the agent posts sentences
 * throughout every meeting from the server itself, and it authenticates
 * with AGENT_INTERNAL_SECRET rather than a user JWT.
 * ============================================================
 */

const express = require('express');
const sanitize = require('../middleware/sanitize');
const { meetingIdParam, loadMeeting } = require('../middleware/meetingAuth');
const { requireAgentSecret, getMeetingConfig, saveTranscript } = require('../controllers/internalController');

const router = express.Router();

router.use(express.json({ limit: '256kb' }));
router.use(sanitize);
router.use(requireAgentSecret);

router.get('/meetings/:meetingId', meetingIdParam, loadMeeting, getMeetingConfig);
router.post('/meetings/:meetingId/transcript', meetingIdParam, loadMeeting, saveTranscript);

module.exports = router;
