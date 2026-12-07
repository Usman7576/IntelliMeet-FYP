/**
 * ============================================================
 * Transcript & Minutes Controller
 * ============================================================
 *  GET  /api/meetings/:meetingId/transcript[?format=txt]   host + attendees
 *  GET  /api/meetings/:meetingId/minutes[?format=txt]      host + attendees
 *  POST /api/meetings/:meetingId/minutes/regenerate        host, after it ends
 * ============================================================
 */

const ApiError = require('../utils/ApiError');
const { sendSuccess } = require('../utils/apiResponse');
const transcriptService = require('../services/transcriptService');
const minutesService = require('../services/minutesService');

const wantsText = (req) => req.query.format === 'txt';

/** Send a .txt download with a safe, predictable file name. */
const sendTextFile = (res, filename, body) => {
  res.set('Content-Type', 'text/plain; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  // A UTF-8 BOM so Notepad and Excel show Urdu / Arabic correctly.
  return res.status(200).send(`﻿${body}`);
};

const requireTranscriptEnabled = (meeting) => {
  if (!meeting.transcript?.enabled) {
    throw ApiError.of(404, 'TRANSCRIPT_NOT_ENABLED', 'This meeting was not transcribed.');
  }
};

/** GET /api/meetings/:meetingId/transcript */
const getTranscript = async (req, res, next) => {
  try {
    const meeting = req.meeting;
    requireTranscriptEnabled(meeting);
    const segments = await transcriptService.listSegments(meeting);

    if (wantsText(req)) {
      return sendTextFile(res, `transcript-${meeting.meetingId}.txt`, transcriptService.toText(meeting, segments));
    }
    return sendSuccess(res, 200, 'Transcript', {
      meetingId: meeting.meetingId,
      language: meeting.transcript.language,
      status: meeting.status,
      segments: segments.map((s) => ({
        speakerId: s.speakerId,
        speakerName: s.speakerName,
        sourceLanguage: s.sourceLanguage,
        originalText: s.originalText,
        language: s.language,
        text: s.text,
        startedAt: s.startedAt,
        endedAt: s.endedAt,
      })),
    });
  } catch (err) {
    next(err);
  }
};

/** GET /api/meetings/:meetingId/minutes */
const getMinutes = async (req, res, next) => {
  try {
    const meeting = req.meeting;
    requireTranscriptEnabled(meeting);
    const minutes = await minutesService.getMinutes(meeting);

    if (wantsText(req)) {
      if (!minutes || minutes.status !== 'READY') {
        throw ApiError.of(404, 'MINUTES_NOT_READY', 'The minutes are not ready yet.');
      }
      return sendTextFile(res, `minutes-${meeting.meetingId}.txt`, minutesService.toText(meeting, minutes));
    }
    return sendSuccess(res, 200, 'Minutes', {
      meetingId: meeting.meetingId,
      // NOT_STARTED: the meeting is still running, or ended moments ago.
      minutes: minutes ? minutesService.toPublic(minutes) : { status: 'NOT_STARTED' },
    });
  } catch (err) {
    next(err);
  }
};

/** POST /api/meetings/:meetingId/minutes/regenerate (host) */
const regenerateMinutes = async (req, res, next) => {
  try {
    const meeting = req.meeting;
    requireTranscriptEnabled(meeting);
    if (meeting.status !== 'ENDED') {
      throw ApiError.of(409, 'MEETING_NOT_ENDED', 'Minutes are written after the meeting ends.');
    }
    // Runs in the background: the AI call can take a while (with retries).
    minutesService
      .generateForMeeting(meeting, { force: true })
      .catch((err) => console.error('[Minutes] regenerate failed:', err.message));
    return sendSuccess(res, 202, 'Regenerating minutes', { minutes: { status: 'PENDING' } });
  } catch (err) {
    next(err);
  }
};

module.exports = { getTranscript, getMinutes, regenerateMinutes };
