/**
 * ============================================================
 * Internal Controller — used by the translation agent only
 * ============================================================
 *  GET  /api/internal/meetings/:meetingId             transcript settings
 *  POST /api/internal/meetings/:meetingId/transcript  store sentences
 *
 * Authenticated with AGENT_INTERNAL_SECRET (see middleware below), never
 * with a user JWT. The agent runs on the same server as the backend.
 * ============================================================
 */

const crypto = require('crypto');
const config = require('../config/environment');
const ApiError = require('../utils/ApiError');
const { sendSuccess } = require('../utils/apiResponse');
const meetingService = require('../services/meetingService');
const transcriptService = require('../services/transcriptService');
const translationService = require('../services/translationService');
const agentDispatcher = require('../services/agentDispatcher');
const { SUPPORTED_CODES } = require('../config/languages');

const MAX_BATCH = 50;
const MAX_TEXT = 5000;

/** Constant-time check of "Authorization: Bearer <AGENT_INTERNAL_SECRET>". */
const requireAgentSecret = (req, _res, next) => {
  if (!config.AGENT_INTERNAL_SECRET) {
    return next(ApiError.of(503, 'INTERNAL_NOT_CONFIGURED', 'AGENT_INTERNAL_SECRET is not set.'));
  }
  const header = req.get('Authorization') || '';
  const given = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : '');
  const expected = Buffer.from(config.AGENT_INTERNAL_SECRET);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return next(ApiError.of(401, 'UNAUTHORIZED', 'Invalid internal credentials.'));
  }
  next();
};

/** GET /api/internal/meetings/:meetingId */
const getMeetingConfig = async (req, res, next) => {
  try {
    const meeting = req.meeting;
    const languages = await translationService.getSupportedLanguages();
    return sendSuccess(res, 200, 'Meeting configuration', {
      meetingId: meeting.meetingId,
      status: meeting.status,
      supportedLanguages: languages.map(({ code }) => code),
      transcript: {
        enabled: !!meeting.transcript?.enabled,
        language: meeting.transcript?.enabled ? meetingService.transcriptLanguageOf(meeting) : null,
      },
    });
  } catch (err) {
    return next(err);
  }
};

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const date = (value) => {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** Validate one incoming sentence; returns the clean record or null. */
const cleanSegment = (raw, supportedCodes = SUPPORTED_CODES) => {
  if (!raw || typeof raw !== 'object') return null;
  const speakerId = text(raw.speakerId);
  const originalText = text(raw.originalText);
  const segmentText = text(raw.text) || originalText;
  const sourceLanguage = text(raw.sourceLanguage);
  const language = text(raw.language);
  const clientId = text(raw.clientId);
  const startedAt = date(raw.startedAt);
  const endedAt = date(raw.endedAt) || startedAt;
  if (!speakerId || speakerId.length > 64 || agentDispatcher.isAgentIdentity(speakerId)) return null;
  if (!originalText || !clientId || clientId.length > 128 || !startedAt) return null;
  const supported = supportedCodes instanceof Set ? supportedCodes : new Set(supportedCodes);
  if (!supported.has(sourceLanguage) || !supported.has(language)) return null;
  return {
    speakerId,
    speakerName: text(raw.speakerName).slice(0, 100),
    sourceLanguage,
    originalText: originalText.slice(0, MAX_TEXT),
    language,
    text: segmentText.slice(0, MAX_TEXT),
    startedAt,
    endedAt: endedAt < startedAt ? startedAt : endedAt,
    clientId,
  };
};

/** POST /api/internal/meetings/:meetingId/transcript  { segments: [...] } */
const saveTranscript = async (req, res, next) => {
  try {
    const meeting = req.meeting;
    const incoming = Array.isArray(req.body?.segments) ? req.body.segments : null;
    if (!incoming || incoming.length === 0 || incoming.length > MAX_BATCH) {
      throw ApiError.of(422, 'VALIDATION_FAILED', `segments must be an array of 1 to ${MAX_BATCH} sentences.`);
    }
    if (!transcriptService.acceptsSegments(meeting)) {
      throw ApiError.of(409, 'TRANSCRIPT_NOT_ACCEPTING', 'This meeting is not recording a transcript right now.');
    }

    const languages = await translationService.getSupportedLanguages();
    const supportedCodes = new Set(languages.map(({ code }) => code));
    const segments = incoming.map((segment) => cleanSegment(segment, supportedCodes)).filter(Boolean);
    const stored = await transcriptService.saveSegments(meeting, segments);
    return sendSuccess(res, 201, 'Transcript saved', {
      received: incoming.length,
      rejected: incoming.length - segments.length,
      stored,
    });
  } catch (err) {
    next(err);
  }
};

module.exports = { requireAgentSecret, getMeetingConfig, saveTranscript, cleanSegment };
