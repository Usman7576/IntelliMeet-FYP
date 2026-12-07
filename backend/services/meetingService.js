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
const agentDispatcher = require('./agentDispatcher');
const minutesService = require('./minutesService');

const MAX_ID_ATTEMPTS = 5;
const MAX_INVITEES = 100;
const MINUTE = 60 * 1000;

/** States in which a scheduled meeting is still waiting for its first join. */
const PENDING_STATUSES = ['SCHEDULED', 'CREATED'];

/**
 * When a meeting may be joined. Unscheduled meetings have no window.
 * opensAt: joinWindowMinutes before the start; closesAt: start + duration.
 */
const joinWindow = (meeting) => {
  if (!meeting.scheduledFor) return null;
  const start = new Date(meeting.scheduledFor).getTime();
  return {
    opensAt: new Date(start - (meeting.joinWindowMinutes ?? 15) * MINUTE),
    closesAt: new Date(start + (meeting.durationMinutes || 60) * MINUTE),
  };
};

/**
 * Create a meeting owned by `hostId`. Retries on the (astronomically
 * unlikely) duplicate-key collision. A meeting with `scheduledFor` starts
 * life as SCHEDULED; one without is an instant meeting (CREATED).
 */
const createMeeting = async ({
  hostId, title, scheduledFor, durationMinutes, joinWindowMinutes, timezone, inviteeIds, inviteeEmails,
  reminders, sourceLanguage, targetLanguage, transcriptEnabled, transcriptLanguage,
}) => {
  const invitees = await normalizeInvitees(hostId, { inviteeIds, inviteeEmails });
  for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt += 1) {
    const meetingId = generateMeetingId();
    try {
      const meeting = await Meeting.create({
        meetingId,
        roomName: meetingId,
        title: title && title.trim() ? title.trim() : 'Untitled meeting',
        hostId,
        scheduledFor: scheduledFor || null,
        status: scheduledFor ? 'SCHEDULED' : 'CREATED',
        durationMinutes: durationMinutes || 60,
        joinWindowMinutes: joinWindowMinutes ?? 15,
        timezone: timezone || 'UTC',
        invitees,
        reminders: normalizeReminders(reminders),
        sourceLanguage: sourceLanguage || 'en',
        targetLanguage: targetLanguage || 'en',
        transcript: {
          enabled: transcriptEnabled === true,
          language: transcriptEnabled === true ? transcriptLanguage || sourceLanguage || 'en' : null,
        },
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

/**
 * Build the invitee list from user ids and/or email addresses.
 *
 * Emails are the primary way to invite: an address that belongs to a
 * registered user is linked to that account, any other address is kept as
 * is so the person can be invited before they sign up. The host is never an
 * invitee. `existing` carries over status/invitedAt for people who stay.
 */
const normalizeInvitees = async (hostId, { inviteeIds = [], inviteeEmails = [] } = {}, existing = []) => {
  const ids = [...new Set((Array.isArray(inviteeIds) ? inviteeIds : []).map(String))];
  const emails = [
    ...new Set(
      (Array.isArray(inviteeEmails) ? inviteeEmails : [])
        .filter((e) => typeof e === 'string')
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean)
    ),
  ];
  if (ids.includes(String(hostId))) {
    throw ApiError.of(422, 'INVALID_INVITEES', 'The host cannot be an invitee.');
  }
  if (!ids.length && !emails.length) return [];

  const byId = ids.length ? await User.find({ _id: { $in: ids } }).select('_id email').lean() : [];
  if (byId.length !== ids.length) {
    throw ApiError.of(422, 'INVALID_INVITEES', 'One or more invitees do not exist.');
  }
  const byEmail = emails.length ? await User.find({ email: { $in: emails } }).select('_id email').lean() : [];
  const userIdForEmail = new Map(byEmail.map((u) => [u.email.toLowerCase(), u._id]));

  // Merge both sources, keyed by account when there is one, else by address.
  const merged = new Map();
  for (const u of byId) merged.set(String(u._id), { userId: u._id, email: u.email.toLowerCase() });
  for (const email of emails) {
    const userId = userIdForEmail.get(email) || null;
    if (userId && String(userId) === String(hostId)) continue; // inviting yourself is a no-op
    const key = userId ? String(userId) : email;
    if (!merged.has(key)) merged.set(key, { userId, email });
  }
  if (merged.size > MAX_INVITEES) {
    throw ApiError.of(422, 'INVALID_INVITEES', `A meeting can have at most ${MAX_INVITEES} invitees.`);
  }

  const previous = (existing || []).map((inv) => (inv.toObject ? inv.toObject() : inv));
  return [...merged.values()].map(({ userId, email }) => {
    const prior = previous.find(
      (inv) => (userId && inv.userId && String(inv.userId) === String(userId)) || (email && inv.email === email)
    );
    return {
      userId,
      email,
      status: prior?.status || 'INVITED',
      invitedAt: prior?.invitedAt || new Date(),
      respondedAt: prior?.respondedAt || null,
    };
  });
};

/** The language the transcript is stored in: the host's choice, else the meeting default. */
const transcriptLanguageOf = (meeting) =>
  meeting.transcript?.language || meeting.sourceLanguage || 'en';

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
  const isHost = meeting.isHostUser(user._id);
  // The join window only gates a meeting that has not started yet. Once
  // someone is in (ACTIVE) it may overrun its planned duration, and people
  // must still be able to rejoin.
  const window = joinWindow(meeting);
  if (window && PENDING_STATUSES.includes(meeting.status)) {
    const now = Date.now();
    if (now > window.closesAt.getTime()) {
      throw ApiError.of(410, 'MEETING_EXPIRED', 'The scheduled meeting window has ended.');
    }
    // The host may open the room early; everyone else waits for the window.
    if (!isHost && now < window.opensAt.getTime()) {
      throw ApiError.of(425, 'MEETING_NOT_OPEN', 'This scheduled meeting is not open yet.');
    }
  }
  if (!isHost && (meeting.invitees || []).length && !meeting.isInvitee(user)) {
    throw ApiError.of(403, 'NOT_INVITED', 'You are not invited to this meeting.');
  }
  if (meeting.settings?.locked && !meeting.isHostUser(user._id)) {
    throw ApiError.of(423, 'MEETING_LOCKED', 'The host has locked this meeting.');
  }
};

/** CREATED/SCHEDULED → ACTIVE (idempotent) */
const markActive = async (meeting) => {
  if (!PENDING_STATUSES.includes(meeting.status)) return meeting;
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
  agentDispatcher.stopAgent(meeting.roomName);
  await stopMeetingRecording(meeting);
  // Minutes are written in the background once the last sentences are in.
  minutesService.scheduleForMeeting(meeting);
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

/**
 * Host edit of a meeting that has not started: time, duration, reminders,
 * invitees, title and default languages. Moving the time resets reminder
 * delivery. Returns { meeting, timeChanged, addedInvitees } so the caller
 * can notify the right people.
 */
const rescheduleMeeting = async (meeting, changes) => {
  if (!PENDING_STATUSES.includes(meeting.status)) {
    throw ApiError.of(409, 'MEETING_NOT_RESCHEDULABLE', 'This meeting can no longer be rescheduled.');
  }
  const when = new Date(changes.scheduledFor);
  if (Number.isNaN(when.getTime()) || when.getTime() <= Date.now()) {
    throw ApiError.of(422, 'INVALID_SCHEDULE', 'scheduledFor must be in the future.');
  }
  const before = {
    at: meeting.scheduledFor ? new Date(meeting.scheduledFor).getTime() : null,
    duration: meeting.durationMinutes,
  };

  meeting.scheduledFor = when;
  if (changes.title !== undefined && changes.title.trim()) meeting.title = changes.title.trim();
  if (changes.durationMinutes !== undefined) meeting.durationMinutes = changes.durationMinutes;
  if (changes.joinWindowMinutes !== undefined) meeting.joinWindowMinutes = changes.joinWindowMinutes;
  if (changes.timezone !== undefined) meeting.timezone = changes.timezone;
  if (changes.sourceLanguage !== undefined) meeting.sourceLanguage = changes.sourceLanguage;
  if (changes.targetLanguage !== undefined) meeting.targetLanguage = changes.targetLanguage;

  const timeChanged = before.at !== when.getTime() || before.duration !== meeting.durationMinutes;
  if (changes.reminders !== undefined) {
    meeting.reminders = normalizeReminders(changes.reminders);
  } else if (timeChanged) {
    // Same reminder plan at a new time: every reminder is due again.
    meeting.reminders = (meeting.reminders || []).map((r) => ({
      minutesBefore: r.minutesBefore,
      channel: r.channel,
      sentAt: null,
    }));
  }

  let addedInvitees = [];
  if (changes.inviteeEmails !== undefined || changes.inviteeIds !== undefined) {
    const previous = (meeting.invitees || []).map((inv) => (inv.toObject ? inv.toObject() : inv));
    const next = await normalizeInvitees(
      meeting.hostId?._id || meeting.hostId,
      { inviteeIds: changes.inviteeIds, inviteeEmails: changes.inviteeEmails },
      previous
    );
    const wasInvited = (inv) =>
      previous.some(
        (p) => (inv.userId && p.userId && String(p.userId) === String(inv.userId)) || (inv.email && p.email === inv.email)
      );
    addedInvitees = next.filter((inv) => !wasInvited(inv));
    meeting.invitees = next;
  }

  // Giving an instant meeting a time turns it into a scheduled one.
  meeting.status = 'SCHEDULED';
  meeting.startedAt = null;
  await meeting.save();
  return { meeting, timeChanged, addedInvitees };
};

const cancelMeeting = async (meeting, reason = null) => {
  if (['ENDED', 'ACTIVE'].includes(meeting.status)) {
    throw ApiError.of(
      409,
      'MEETING_NOT_CANCELLABLE',
      meeting.status === 'ACTIVE'
        ? 'This meeting is in progress. End it instead of cancelling.'
        : 'An ended meeting cannot be cancelled.'
    );
  }
  if (meeting.status === 'CANCELLED') return meeting;
  meeting.status = 'CANCELLED';
  meeting.cancelledAt = new Date();
  meeting.cancelledReason = reason || null;
  await meeting.save();
  return meeting;
};

/**
 * Close scheduled meetings whose window passed without anyone joining, so
 * they leave "upcoming" lists. Safe to call often: one indexed updateMany.
 */
const expireOverdueMeetings = async (now = new Date()) => {
  const result = await Meeting.updateMany(
    {
      status: { $in: PENDING_STATUSES },
      scheduledFor: { $ne: null, $lt: now },
      $expr: {
        $lt: [{ $add: ['$scheduledFor', { $multiply: [{ $ifNull: ['$durationMinutes', 60] }, MINUTE] }] }, now],
      },
    },
    { $set: { status: 'ENDED', endedAt: now, endedReason: 'SCHEDULED_EXPIRED' } }
  );
  return result.modifiedCount || 0;
};

/** Everyone who should hear about a meeting: invitees, plus the host if asked. */
const notificationRecipients = async (meeting, { includeHost = true } = {}) => {
  const hostId = meeting.hostId?._id || meeting.hostId;
  const ids = (meeting.invitees || []).filter((i) => i.userId).map((i) => i.userId);
  if (includeHost) ids.push(hostId);
  const users = ids.length ? await User.find({ _id: { $in: ids } }).select('fullName email').lean() : [];
  const out = new Map();
  for (const u of users) {
    out.set(u.email.toLowerCase(), { email: u.email, name: u.fullName, isHost: String(u._id) === String(hostId) });
  }
  for (const inv of meeting.invitees || []) {
    if (inv.email && !out.has(inv.email)) out.set(inv.email, { email: inv.email, name: null, isHost: false });
  }
  return [...out.values()];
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

/**
 * Meetings the user hosts, attended, or is invited to (by account or by
 * email address), newest first. Overdue scheduled meetings are closed first
 * so they never show up as upcoming.
 */
const listForUser = async (user, { status } = {}) => {
  await expireOverdueMeetings();
  const userId = user._id || user;
  const or = [{ hostId: userId }, { 'participants.userId': userId }, { 'invitees.userId': userId }];
  if (user.email) or.push({ 'invitees.email': user.email.toLowerCase() });
  const query = { $or: or };
  if (status) query.status = status;
  return Meeting.find(query).sort({ createdAt: -1 }).limit(200).populate('hostId', 'fullName');
};

/** Shape returned to clients. `viewerId` decides the isHost flag. */
const toPublic = (meeting, viewerId) => {
  const host = meeting.hostId && meeting.hostId.fullName !== undefined
    ? { id: String(meeting.hostId._id), name: meeting.hostId.fullName }
    : { id: String(meeting.hostId), name: null };
  const isHost = viewerId ? meeting.isHostUser(viewerId) : false;
  const window = joinWindow(meeting);
  return {
    meetingId: meeting.meetingId,
    title: meeting.title,
    status: meeting.status,
    host,
    isHost,
    /** The viewer has been in this meeting at least once */
    joined: viewerId ? (meeting.participants || []).some((p) => String(p.userId) === String(viewerId)) : false,
    locked: !!meeting.settings?.locked,
    scheduledFor: meeting.scheduledFor,
    durationMinutes: meeting.durationMinutes,
    joinWindowMinutes: meeting.joinWindowMinutes,
    timezone: meeting.timezone,
    // The host sees the guest list; guests only learn how many were invited.
    invitees: isHost
      ? (meeting.invitees || []).map((invitee) => ({
          userId: invitee.userId ? String(invitee.userId) : null,
          email: invitee.email || null,
          status: invitee.status,
          invitedAt: invitee.invitedAt,
          respondedAt: invitee.respondedAt,
        }))
      : [],
    inviteeCount: (meeting.invitees || []).length,
    inviteOnly: (meeting.invitees || []).length > 0,
    opensAt: window ? window.opensAt : null,
    closesAt: window ? window.closesAt : null,
    cancelledAt: meeting.cancelledAt || null,
    cancelledReason: meeting.cancelledReason || null,
    endedReason: meeting.endedReason || null,
    reminders: (meeting.reminders || []).map((reminder) => ({
      minutesBefore: reminder.minutesBefore,
      channel: reminder.channel,
      sentAt: reminder.sentAt,
    })),
    sourceLanguage: meeting.sourceLanguage,
    targetLanguage: meeting.targetLanguage,
    transcript: {
      enabled: !!meeting.transcript?.enabled,
      language: meeting.transcript?.enabled ? transcriptLanguageOf(meeting) : null,
    },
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
  expireOverdueMeetings,
  notificationRecipients,
  joinWindow,
  transcriptLanguageOf,
};
