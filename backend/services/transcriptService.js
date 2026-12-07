/**
 * ============================================================
 * Transcript Service
 * ============================================================
 * Storing, reading and exporting a meeting's transcript. No Express objects
 * here, so the minutes service and the tests can use it directly.
 * ============================================================
 */

const config = require('../config/environment');
const Meeting = require('../models/Meeting');
const Transcript = require('../models/Transcript');
const TranscriptSegment = require('../models/TranscriptSegment');
const { getLanguage } = require('../config/languages');

/** How long after a meeting ends the agent may still flush its last sentences. */
const LATE_FLUSH_MS = 2 * 60 * 1000;
const MAX_TRANSCRIPT_BYTES = 14 * 1024 * 1024;
const RECOVERY_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** True if sentences for this meeting may be stored right now. */
const acceptsSegments = (meeting, now = Date.now()) => {
  if (!meeting?.transcript?.enabled) return false;
  if (meeting.status === 'ACTIVE') return true;
  if (meeting.status === 'ENDED' && meeting.endedAt) {
    return now - new Date(meeting.endedAt).getTime() <= LATE_FLUSH_MS;
  }
  return false;
};

/**
 * Store sentences. Duplicates (same clientId, e.g. a retried upload) are
 * skipped rather than failing the batch.
 * @returns {Promise<number>} how many new sentences were stored
 */
const saveSegments = async (meeting, segments) => {
  if (!segments.length) return 0;
  const docs = segments.map((s) => ({ ...s, meeting: meeting._id, meetingId: meeting.meetingId }));
  try {
    const inserted = await TranscriptSegment.insertMany(docs, { ordered: false });
    await refreshFinalizedTranscript(meeting);
    return inserted.length;
  } catch (err) {
    // ordered:false keeps going past duplicates and reports them together.
    const writeErrors = err.writeErrors || [];
    const onlyDuplicates = writeErrors.length > 0 && writeErrors.every((e) => (e.code ?? e.err?.code) === 11000);
    if (onlyDuplicates) {
      await refreshFinalizedTranscript(meeting);
      return (err.insertedDocs || []).length || docs.length - writeErrors.length;
    }
    throw err;
  }
};

/** Every sentence of a meeting, in the order it was spoken. */
const listSegments = (meeting) =>
  TranscriptSegment.find({ meeting: meeting._id }).sort({ startedAt: 1, createdAt: 1 }).lean();

/** [mm:ss] relative to the first sentence (or the meeting start). */
const clock = (at, origin) => {
  const total = Math.max(0, Math.floor((new Date(at).getTime() - origin) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};

/** Time origin for the [mm:ss] stamps. */
const originOf = (meeting, segments) =>
  new Date(meeting.startedAt || segments[0]?.startedAt || Date.now()).getTime();

/** The transcript as "[mm:ss] Name: sentence" lines — what the minutes AI reads. */
const toLines = (meeting, segments) => {
  const origin = originOf(meeting, segments);
  return segments.map((s) => `[${clock(s.startedAt, origin)}] ${s.speakerName || 'Speaker'}: ${s.text}`);
};

/** Plain-text download: a header, then one line per sentence. */
const toText = (meeting, segments) => {
  const language = getLanguage(meeting.transcript?.language)?.label || meeting.transcript?.language || '';
  const header = [
    `Transcript — ${meeting.title || 'Untitled meeting'}`,
    `Meeting: ${meeting.meetingId}`,
    meeting.startedAt ? `Started: ${new Date(meeting.startedAt).toISOString()}` : null,
    meeting.endedAt ? `Ended: ${new Date(meeting.endedAt).toISOString()}` : null,
    language ? `Language: ${language}` : null,
    '',
  ].filter((line) => line !== null);
  const body = segments.length ? toLines(meeting, segments) : ['(No speech was transcribed.)'];
  return [...header, ...body, ''].join('\n');
};

/** Save one current, combined transcript document for the meeting. */
const saveFullTranscript = async (meeting) => {
  const segments = await listSegments(meeting);
  const text = toText(meeting, segments);
  if (Buffer.byteLength(text, 'utf8') > MAX_TRANSCRIPT_BYTES) {
    throw new Error(`Transcript for ${meeting.meetingId} exceeds the MongoDB document size limit.`);
  }

  const generatedAt = new Date();
  return Transcript.findOneAndUpdate(
    { meeting: meeting._id },
    {
      $set: {
        meetingId: meeting.meetingId,
        language: meeting.transcript?.language || meeting.sourceLanguage || 'en',
        text,
        segmentCount: segments.length,
        status: segments.length ? 'READY' : 'EMPTY',
        generatedAt,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
};

/** Keep late sentences in sync without rewriting the transcript during a live meeting. */
const refreshFinalizedTranscript = async (meeting) => {
  if (meeting.status !== 'ENDED') return;
  if (await Transcript.exists({ meeting: meeting._id })) await saveFullTranscript(meeting);
};

/** Find meetings whose stored transcript includes a speaker. */
const existingMeetingIdsForSpeaker = async (speakerId) => {
  const meetingIds = await TranscriptSegment.distinct('meeting', { speakerId });
  if (!meetingIds.length) return [];

  const transcripts = await Transcript.find({ meeting: { $in: meetingIds } }).select('meeting');
  return transcripts.map((doc) => doc.meeting);
};

/** Rebuild stored transcripts after their speaker attribution was anonymised. */
const rebuildForMeetings = async (meetingIds) => {
  if (!meetingIds.length) return 0;
  const transcripts = await Transcript.find({ meeting: { $in: meetingIds } }).select('meeting');
  for (const { meeting: meetingId } of transcripts) {
    const meeting = await Meeting.findById(meetingId);
    if (meeting) await saveFullTranscript(meeting);
  }
  return transcripts.length;
};

/**
 * Recover combined transcripts missed during a backend restart.
 * @returns {Promise<number>} how many transcripts were rebuilt
 */
const recoverMissing = async (now = new Date(), { limit = 3 } = {}) => {
  if (config.NODE_ENV === 'test') return 0;
  const settled = new Date(now.getTime() - Math.max(config.MINUTES_DELAY_MS, LATE_FLUSH_MS) - 60_000);
  const since = new Date(now.getTime() - RECOVERY_LOOKBACK_MS);
  const ended = await Meeting.find({
    status: 'ENDED',
    'transcript.enabled': true,
    endedAt: { $gte: since, $lte: settled },
  })
    .sort({ endedAt: -1 })
    .limit(50)
    .select('_id');
  if (!ended.length) return 0;

  const existing = await Transcript.find({ meeting: { $in: ended.map((m) => m._id) } }).select('meeting');
  const have = new Set(existing.map((doc) => String(doc.meeting)));
  const missing = ended.filter((meeting) => !have.has(String(meeting._id))).slice(0, limit);

  for (const { _id } of missing) {
    const meeting = await Meeting.findById(_id);
    if (meeting) await saveFullTranscript(meeting);
  }
  return missing.length;
};

module.exports = {
  acceptsSegments,
  saveSegments,
  listSegments,
  toLines,
  toText,
  saveFullTranscript,
  refreshFinalizedTranscript,
  existingMeetingIdsForSpeaker,
  rebuildForMeetings,
  recoverMissing,
  LATE_FLUSH_MS,
};
