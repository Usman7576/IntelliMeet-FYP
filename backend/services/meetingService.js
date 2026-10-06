/**
 * ============================================================
 * Meeting Service
 * ============================================================
 * Pure business logic for meetings. No Express objects here so
 * the same functions serve the REST controllers and the socket
 * layer (and later the LiveKit webhook handler).
 * ============================================================
 */

const Meeting = require('../models/Meeting');
const User = require('../models/User');
const ApiError = require('../utils/ApiError');
const { generateMeetingId } = require('../utils/meetingId');
const livekitService = require('./livekitService');

const MAX_ID_ATTEMPTS = 5;

/**
 * Create a meeting owned by `hostId`. Retries on the (astronomically
 * unlikely) duplicate-key collision.
 */
const createMeeting = async ({
  hostId, title, scheduledFor, durationMinutes, joinWindowMinutes, timezone, inviteeIds, reminders,
  sourceLanguage, targetLanguage,
}) => {
  const invitees = await normalizeInvitees(hostId, inviteeIds);
  for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt += 1) {
    const meetingId = generateMeetingId();
    try {
      const meeting = await Meeting.create({
        meetingId,
        roomName: meetingId,
        title: title && title.trim() ? title.trim() : 'Untitled meeting',
        hostId,
        scheduledFor: scheduledFor || null,
        // Keep CREATED for backwards-compatible API consumers; scheduledFor
        // is the authoritative scheduling marker and join policy below.
        status: 'CREATED',
        durationMinutes: durationMinutes || 60,
        joinWindowMinutes: joinWindowMinutes ?? 15,
        timezone: timezone || 'UTC',
        invitees,
        reminders: normalizeReminders(reminders),
        sourceLanguage: sourceLanguage || 'en',
        targetLanguage: targetLanguage || 'zh',
      });
      return meeting;
    } catch (err) {
      if (err.code === 11000) continue; // collision — try another id
      throw err;
    }
  }
  throw ApiError.of(500, 'ROOM_CREATION_FAILED', 'Could not allocate a meeting id. Please try again.');
};

const normalizeReminders = (reminders = []) => {
  if (!Array.isArray(reminders)) return [];
  const seen = new Set();
  return reminders.map((reminder) => {
    const minutesBefore = Number(reminder.minutesBefore);
    const channel = reminder.channel || 'IN_APP';
    const key = `${minutesBefore}:${channel}`;
    if (!Number.isInteger(minutesBefore) || minutesBefore < 0 || minutesBefore > 10080) {
      throw ApiError.of(422, 'INVALID_REMINDERS', 'Reminder minutesBefore must be between 0 and 10080.');
    }
    if (!['IN_APP', 'EMAIL'].includes(channel) || seen.has(key)) {
      throw ApiError.of(422, 'INVALID_REMINDERS', 'Reminder channels and times must be unique and supported.');
    }
    seen.add(key);
    return { minutesBefore, channel, sentAt: null };
  });
};

const normalizeInvitees = async (hostId, inviteeIds = []) => {
  if (!Array.isArray(inviteeIds)) return [];
  const ids = [...new Set(inviteeIds.map(String))];
  if (ids.includes(String(hostId))) {
    throw ApiError.of(422, 'INVALID_INVITEES', 'The host cannot be an invitee.');
  }
  if (!ids.length) return [];
  const users = await User.find({ _id: { $in: ids } }).select('_id').lean();
  if (users.length !== ids.length) {
    throw ApiError.of(422, 'INVALID_INVITEES', 'One or more invitees do not exist.');
  }
  return ids.map((userId) => ({ userId, status: 'INVITED', invitedAt: new Date() }));
};

/** Find by public code, with the host's name populated. Returns null if absent. */
const findByMeetingId = (meetingId) =>
  Meeting.findOne({ meetingId }).populate('hostId', 'fullName');

/**
 * Throw the right error if `user` may not join `meeting` right now.
 * Order matters: banned users are refused even from ended meetings.
 */
const assertJoinable = (meeting, user) => {
  if (meeting.isBanned(user._id)) {
    throw ApiError.of(403, 'PARTICIPANT_BANNED', "You were removed from this meeting and can't rejoin.");
  }
  if (meeting.status === 'CANCELLED') {
    throw ApiError.of(410, 'MEETING_CANCELLED', 'This meeting was cancelled.');
  }
  if (meeting.status === 'ENDED') {
    throw ApiError.of(410, 'MEETING_ENDED', 'This meeting has ended.');
  }
  if (meeting.scheduledFor) {
    const now = Date.now();
    const start = new Date(meeting.scheduledFor).getTime();
    const openAt = start - (meeting.joinWindowMinutes || 0) * 60 * 1000;
    const closeAt = start + (meeting.durationMinutes || 60) * 60 * 1000;
    if (now < openAt) {
      throw ApiError.of(425, 'MEETING_NOT_OPEN', 'This scheduled meeting is not open yet.');
    }
    if (now > closeAt) {
      throw ApiError.of(410, 'MEETING_EXPIRED', 'The scheduled meeting window has ended.');
    }
    if (!meeting.isHostUser(user._id) && (meeting.invitees || []).length && !meeting.isInvitee(user._id)) {
      throw ApiError.of(403, 'NOT_INVITED', 'You are not invited to this scheduled meeting.');
    }
  }
  if (meeting.settings?.locked && !meeting.isHostUser(user._id)) {
    throw ApiError.of(423, 'MEETING_LOCKED', 'The host has locked this meeting.');
  }
};

/** CREATED → ACTIVE (idempotent) */
const markActive = async (meeting) => {
  if (meeting.status !== 'CREATED') return meeting;
  meeting.status = 'ACTIVE';
  meeting.startedAt = meeting.startedAt || new Date();
  await meeting.save();
  await startMeetingRecording(meeting);
  return meeting;
};

/** ACTIVE/CREATED → ENDED (idempotent) */
const endMeeting = async (meeting, reason = 'HOST_ENDED') => {
  if (meeting.status === 'ENDED') return meeting;
  meeting.status = 'ENDED';
  meeting.endedAt = new Date();
  meeting.endedReason = reason;
  await meeting.save();
  await stopMeetingRecording(meeting);
  return meeting;
};

const startMeetingRecording = async (meeting) => {
  if (!livekitService.isRecordingConfigured()) return;
  const claimed = await Meeting.findOneAndUpdate(
    {
      _id: meeting._id,
      $or: [
        { 'recording.status': { $in: ['NOT_CONFIGURED', 'FAILED'] } },
        { recording: { $exists: false } },
      ],
    },
    { $set: { 'recording.status': 'STARTING', 'recording.error': null } },
    { new: true }
  );
  if (!claimed) return;

  try {
    const result = await livekitService.startRecording(meeting.roomName, meeting.meetingId);
    if (!result?.egress?.egressId) {
      throw new Error('LiveKit did not return a recording job.');
    }
    await Meeting.updateOne(
      { _id: meeting._id },
      {
        $set: {
          'recording.status': 'RECORDING',
          'recording.egressId': result.egress.egressId,
          'recording.objectKey': result.objectKey,
          'recording.s3Uri': `s3://${livekitService.recordingBucket()}/${result.objectKey}`,
          'recording.startedAt': new Date(),
        },
      }
    );
  } catch (err) {
    await Meeting.updateOne(
      { _id: meeting._id },
      { $set: { 'recording.status': 'FAILED', 'recording.error': err.message } }
    );
    console.error(`[Meeting] recording start failed for ${meeting.meetingId}:`, err.message);
  }
};

const completeMeetingRecording = async (meeting, status = 'COMPLETED', error = null) => {
  if (!meeting.recording?.egressId) return;
  await Meeting.updateOne(
    { _id: meeting._id, 'recording.egressId': meeting.recording.egressId },
    {
      $set: {
        'recording.status': status,
        'recording.completedAt': new Date(),
        'recording.error': error,
      },
    }
  );
};

const stopMeetingRecording = async (meeting) => {
  if (!meeting.recording?.egressId || !['RECORDING', 'STARTING'].includes(meeting.recording.status)) return;
  await Meeting.updateOne({ _id: meeting._id }, { $set: { 'recording.status': 'STOPPING' } });
  try {
    await livekitService.stopRecording(meeting.recording.egressId);
  } catch (err) {
    console.error(`[Meeting] recording stop failed for ${meeting.meetingId}:`, err.message);
  }
};

/**
 * Record that a user joined (history only) and flip CREATED → ACTIVE.
 *
 * Both writes are atomic and conditional, because this runs concurrently:
 * React StrictMode double-invokes the join effect in development, a user can
 * double-click Join, and a refresh re-requests a token. A read-then-push
 * would let two racing calls each append the same person, since Mongoose
 * translates array mutations into $push rather than a whole-array replace.
 *
 * Returns the refreshed document; callers should use the return value.
 */
const recordJoin = async (meeting, user) => {
  await Meeting.updateOne(
    // Only append when this user is not already in the history array.
    { _id: meeting._id, 'participants.userId': { $ne: user._id } },
    {
      $push: {
        participants: {
          userId: user._id,
          displayName: user.fullName,
          firstJoinedAt: new Date(),
        },
      },
    }
  );

  await Meeting.updateOne(
    { _id: meeting._id, status: { $in: ['CREATED', 'SCHEDULED'] } },
    { $set: { status: 'ACTIVE', startedAt: new Date() } }
  );

  const fresh = await Meeting.findById(meeting._id).populate('hostId', 'fullName');
  if (fresh) await startMeetingRecording(fresh);
  return fresh || meeting;
};

const rescheduleMeeting = async (meeting, changes) => {
  if (['ACTIVE', 'ENDED', 'CANCELLED'].includes(meeting.status)) {
    throw ApiError.of(409, 'MEETING_NOT_RESCHEDULABLE', 'This meeting can no longer be rescheduled.');
  }
  const when = new Date(changes.scheduledFor);
  if (Number.isNaN(when.getTime()) || when.getTime() <= Date.now()) {
    throw ApiError.of(422, 'INVALID_SCHEDULE', 'scheduledFor must be in the future.');
  }
  meeting.scheduledFor = when;
  if (changes.durationMinutes !== undefined) meeting.durationMinutes = changes.durationMinutes;
  if (changes.joinWindowMinutes !== undefined) meeting.joinWindowMinutes = changes.joinWindowMinutes;
  if (changes.timezone !== undefined) meeting.timezone = changes.timezone;
  if (changes.reminders !== undefined) meeting.reminders = normalizeReminders(changes.reminders);
  // Existing clients treat a newly created meeting as CREATED even when it
  // carries a schedule. Preserve that lifecycle state until the first join.
  meeting.status = meeting.status === 'SCHEDULED' ? 'SCHEDULED' : 'CREATED';
  meeting.startedAt = null;
  await meeting.save();
  return meeting;
};

const cancelMeeting = async (meeting, reason = null) => {
  if (meeting.status === 'ENDED') {
    throw ApiError.of(409, 'MEETING_NOT_CANCELLABLE', 'An ended meeting cannot be cancelled.');
  }
  if (meeting.status === 'CANCELLED') return meeting;
  meeting.status = 'CANCELLED';
  meeting.cancelledAt = new Date();
  meeting.cancelledReason = reason || null;
  await meeting.save();
  return meeting;
};

const recordLeave = async (meeting, userId) => {
  const entry = meeting.participants.find((p) => String(p.userId) === String(userId));
  if (entry) {
    entry.lastLeftAt = new Date();
    await meeting.save();
  }
  return meeting;
};

const banUser = async (meeting, userId) => {
  if (!meeting.isBanned(userId)) {
    meeting.bannedUserIds.push(userId);
    await meeting.save();
  }
  return meeting;
};

/** Meetings the user hosted or attended, newest first */
const listForUser = (userId, { status } = {}) => {
  const query = {
    $or: [{ hostId: userId }, { 'participants.userId': userId }, { 'invitees.userId': userId }],
  };
  if (status) query.status = status;
  return Meeting.find(query).sort({ createdAt: -1 }).limit(100).populate('hostId', 'fullName');
};

/** Shape returned to clients. `viewerId` decides the isHost flag. */
const toPublic = (meeting, viewerId) => {
  const host = meeting.hostId && meeting.hostId.fullName !== undefined
    ? { id: String(meeting.hostId._id), name: meeting.hostId.fullName }
    : { id: String(meeting.hostId), name: null };
  return {
    meetingId: meeting.meetingId,
    title: meeting.title,
    status: meeting.status,
    host,
    isHost: viewerId ? meeting.isHostUser(viewerId) : false,
    locked: !!meeting.settings?.locked,
    scheduledFor: meeting.scheduledFor,
    durationMinutes: meeting.durationMinutes,
    joinWindowMinutes: meeting.joinWindowMinutes,
    timezone: meeting.timezone,
    invitees: (meeting.invitees || []).map((invitee) => ({
      userId: String(invitee.userId),
      status: invitee.status,
      invitedAt: invitee.invitedAt,
      respondedAt: invitee.respondedAt,
    })),
    reminders: (meeting.reminders || []).map((reminder) => ({
      minutesBefore: reminder.minutesBefore,
      channel: reminder.channel,
      sentAt: reminder.sentAt,
    })),
    sourceLanguage: meeting.sourceLanguage,
    targetLanguage: meeting.targetLanguage,
    startedAt: meeting.startedAt,
    endedAt: meeting.endedAt,
    createdAt: meeting.createdAt,
    participantCount: meeting.participants.length,
  };
};

module.exports = {
  createMeeting,
  findByMeetingId,
  assertJoinable,
  markActive,
  endMeeting,
  recordJoin,
  recordLeave,
  banUser,
  listForUser,
  toPublic,
  completeMeetingRecording,
  rescheduleMeeting,
  cancelMeeting,
};
