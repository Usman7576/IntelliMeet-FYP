/**
 * ============================================================
 * Minutes Service
 * ============================================================
 * Turns a meeting's stored transcript into minutes, once, when the meeting
 * ends (scheduled from meetingService.endMeeting), or again on request
 * (host "Regenerate").
 *
 *   transcript (MongoDB) → provider (services/minutes, e.g. Gemini)
 *                        → MeetingMinutes (MongoDB)
 *
 * The provider is swappable through MINUTES_PROVIDER; this file never
 * mentions a vendor.
 * ============================================================
 */

const config = require('../config/environment');
const Meeting = require('../models/Meeting');
const MeetingMinutes = require('../models/MeetingMinutes');
const transcriptService = require('./transcriptService');
const providers = require('./minutes');
const { getLanguage } = require('../config/languages');

/** Keep the request within free-tier limits; ~300k chars ≈ several hours of talk. */
const MAX_TRANSCRIPT_CHARS = 300_000;
const RETRY_BASE_DELAY_MS = 1000;
const RETRY_MAX_DELAY_MS = 30000;
const MAX_RETRIES = 3;
/** A PENDING claim older than this is treated as abandoned (e.g. a restart). */
const STALE_PENDING_MS = 10 * 60 * 1000;
const NOT_CONFIGURED_ERROR = 'Meeting minutes are not configured (set MINUTES_PROVIDER and its API key).';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const str = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const strList = (value, max = 50) =>
  (Array.isArray(value) ? value : []).map((v) => str(v, 2000)).filter(Boolean).slice(0, max);

/** Whatever the provider returned, reduce it to exactly the stored shape. */
const normalize = (raw) => ({
  summary: str(raw?.summary, 10000),
  keyPoints: strList(raw?.keyPoints),
  decisions: strList(raw?.decisions),
  actionItems: (Array.isArray(raw?.actionItems) ? raw.actionItems : [])
    .map((a) => ({
      task: str(a?.task, 1000),
      owner: str(a?.owner, 200) || null,
      dueDate: str(a?.dueDate, 100) || null,
    }))
    .filter((a) => a.task)
    .slice(0, 50),
  openQuestions: strList(raw?.openQuestions),
});

/** Keep whole lines up to the character budget. */
const fitLines = (lines) => {
  let total = 0;
  const kept = [];
  for (const line of lines) {
    total += line.length + 1;
    if (total > MAX_TRANSCRIPT_CHARS) break;
    kept.push(line);
  }
  return kept;
};

const languageOf = (meeting) => meeting.transcript?.language || meeting.sourceLanguage || 'en';

/**
 * Generate (or regenerate with force) the minutes for a meeting.
 * Never throws for provider problems: they are recorded as FAILED.
 * @returns {Promise<object|null>} the MeetingMinutes document, or null when
 *          the meeting is not transcribed
 */
const generateForMeeting = async (meeting, { force = false, sleepFn = sleep, randomFn = Math.random } = {}) => {
  if (!meeting?.transcript?.enabled) return null;

  const existing = await MeetingMinutes.findOne({ meeting: meeting._id });
  if (existing && !force) {
    const stalePending =
      existing.status === 'PENDING' && Date.now() - new Date(existing.updatedAt).getTime() > STALE_PENDING_MS;
    if (existing.status !== 'FAILED' && !stalePending) return existing;
  }

  const language = languageOf(meeting);
  try {
    await transcriptService.saveFullTranscript(meeting);
  } catch (err) {
    console.error(`[Transcript] ${meeting.meetingId} finalization failed:`, err.message);
    const failed = await MeetingMinutes.findOneAndUpdate(
      { meeting: meeting._id },
      { $set: { meetingId: meeting.meetingId, status: 'FAILED', language, error: 'Transcript could not be saved.' } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    Object.assign(failed, {
      status: 'FAILED',
      segmentCount: existing?.segmentCount || 0,
      error: String(err.message || 'Transcript could not be saved.').slice(0, 1000),
    });
    await failed.save();
    return failed;
  }

  const minutes = await MeetingMinutes.findOneAndUpdate(
    { meeting: meeting._id },
    { $set: { meetingId: meeting.meetingId, status: 'PENDING', language, error: null } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );

  const finish = async (fields) => {
    Object.assign(minutes, fields);
    await minutes.save();
    return minutes;
  };

  const segments = await transcriptService.listSegments(meeting);
  if (!segments.length) {
    return finish({ status: 'EMPTY', segmentCount: 0, generatedAt: new Date() });
  }

  const provider = providers.current();
  if (!provider || !provider.isConfigured()) {
    return finish({
      status: 'FAILED',
      segmentCount: segments.length,
      error: NOT_CONFIGURED_ERROR,
    });
  }

  const lines = fitLines(transcriptService.toLines(meeting, segments));
  const input = {
    title: meeting.title,
    language,
    languageLabel: getLanguage(language)?.label || language,
    lines,
  };

  const generateWithRetries = async (model) => {
    let lastError = null;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
      try {
        const options = model ? { model } : undefined;
        const result = normalize(await provider.generate(input, options));
        return { result, model: model || (provider.model ? provider.model() : '') };
      } catch (err) {
        lastError = err;
        if (!err.retryable || attempt === MAX_RETRIES) break;
        const baseDelay = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** attempt);
        const jitter = 0.5 + Math.max(0, Math.min(1, Number(randomFn()) || 0));
        await sleepFn(Math.round(baseDelay * jitter));
      }
    }
    throw lastError;
  };

  let generated;
  try {
    try {
      generated = await generateWithRetries();
    } catch (primaryError) {
      const primaryModel = provider.model ? provider.model() : '';
      const fallbackModel =
        provider.name === 'gemini' &&
        config.GEMINI_FALLBACK_MODEL &&
        config.GEMINI_FALLBACK_MODEL !== primaryModel
          ? config.GEMINI_FALLBACK_MODEL
          : null;
      if (!fallbackModel) throw primaryError;
      console.warn(
        `[Minutes] ${meeting.meetingId} primary model ${primaryModel} failed; trying ${fallbackModel}:`,
        primaryError.message
      );
      generated = await generateWithRetries(fallbackModel);
    }

    return finish({
      ...generated.result,
      status: 'READY',
      segmentCount: segments.length,
      generatedBy: `${provider.name}:${generated.model}`.replace(/:$/, ''),
      generatedAt: new Date(),
      error: null,
    });
  } catch (err) {
    console.error(`[Minutes] ${meeting.meetingId} failed:`, err?.message);
    return finish({
      status: 'FAILED',
      segmentCount: segments.length,
      error: String(err?.message || 'Minutes could not be generated.').slice(0, 1000),
    });
  }
};

/**
 * Called when a meeting ends. Waits MINUTES_DELAY_MS so the agent's last
 * sentences arrive, then generates in the background. Never blocks or
 * fails the caller.
 */
const scheduleForMeeting = (meeting) => {
  if (config.NODE_ENV === 'test' || !meeting?.transcript?.enabled) return false;
  const id = meeting._id;
  const timer = setTimeout(async () => {
    try {
      const fresh = await Meeting.findById(id);
      if (fresh) await generateForMeeting(fresh);
    } catch (err) {
      console.error('[Minutes] background generation failed:', err.message);
    }
  }, config.MINUTES_DELAY_MS);
  if (typeof timer.unref === 'function') timer.unref();
  return true;
};

/**
 * Safety net, run by the once-a-minute scheduler: recovers meetings that
 * ended without minutes, have a stale PENDING record, or failed only because
 * the minutes provider was not configured. Looks back 24 hours, a few at a time.
 * @returns {Promise<number>} how many meetings were processed
 */
const recoverMissing = async (now = new Date(), { limit = 3 } = {}) => {
  if (config.NODE_ENV === 'test') return 0;
  const settled = new Date(now.getTime() - config.MINUTES_DELAY_MS - 60_000);
  const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const ended = await Meeting.find({
    status: 'ENDED',
    'transcript.enabled': true,
    endedAt: { $gte: since, $lte: settled },
  })
    .sort({ endedAt: -1 })
    .limit(50)
    .select('_id');
  if (!ended.length) return 0;

  const existing = await MeetingMinutes.find({ meeting: { $in: ended.map((m) => m._id) } })
    .select('meeting status error updatedAt');
  const byMeeting = new Map(existing.map((doc) => [String(doc.meeting), doc]));
  const provider = providers.current();
  const canGenerate = Boolean(provider && provider.isConfigured());
  const recoverable = ended.filter((meeting) => {
    const minutes = byMeeting.get(String(meeting._id));
    if (!minutes) return true;
    if (
      minutes.status === 'PENDING' &&
      minutes.updatedAt &&
      now.getTime() - new Date(minutes.updatedAt).getTime() > STALE_PENDING_MS
    ) {
      return true;
    }
    return canGenerate && minutes.status === 'FAILED' && minutes.error === NOT_CONFIGURED_ERROR;
  }).slice(0, limit);

  for (const { _id } of recoverable) {
    const meeting = await Meeting.findById(_id);
    if (meeting) await generateForMeeting(meeting);
  }
  return recoverable.length;
};

const getMinutes = (meeting) => MeetingMinutes.findOne({ meeting: meeting._id });

const toPublic = (minutes) =>
  minutes && {
    status: minutes.status,
    language: minutes.language,
    summary: minutes.summary,
    keyPoints: minutes.keyPoints,
    decisions: minutes.decisions,
    actionItems: minutes.actionItems.map((a) => ({ task: a.task, owner: a.owner, dueDate: a.dueDate })),
    openQuestions: minutes.openQuestions,
    generatedBy: minutes.generatedBy,
    generatedAt: minutes.generatedAt,
    segmentCount: minutes.segmentCount,
    error: minutes.error,
  };

/** Plain-text download of the minutes. */
const toText = (meeting, minutes) => {
  const section = (heading, items) => (items.length ? ['', heading, ...items.map((i) => `- ${i}`)] : []);
  return [
    `Meeting minutes — ${meeting.title || 'Untitled meeting'}`,
    `Meeting: ${meeting.meetingId}`,
    meeting.startedAt ? `Date: ${new Date(meeting.startedAt).toISOString()}` : null,
    '',
    'Summary',
    minutes.summary || '(none)',
    ...section('Key points', minutes.keyPoints),
    ...section('Decisions', minutes.decisions),
    ...section(
      'Action items',
      minutes.actionItems.map(
        (a) => `${a.task}${a.owner ? ` — ${a.owner}` : ''}${a.dueDate ? ` (due: ${a.dueDate})` : ''}`
      )
    ),
    ...section('Open questions', minutes.openQuestions),
    '',
    minutes.generatedBy ? `Generated by ${minutes.generatedBy} from the meeting transcript.` : null,
    '',
  ]
    .filter((line) => line !== null)
    .join('\n');
};

module.exports = { generateForMeeting, scheduleForMeeting, recoverMissing, getMinutes, toPublic, toText, normalize };
