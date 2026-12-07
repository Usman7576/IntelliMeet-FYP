/**
 * ============================================================
 * Meeting Model
 * ============================================================
 * Persistent record of a meeting. Presence, tracks, and mute
 * state are NOT stored here — they live in the real-time layer.
 *
 * Lifecycle:  CREATED | SCHEDULED → ACTIVE → ENDED
 *              SCHEDULED → CANCELLED
 *  - CREATED:   instant meeting, nobody has joined yet
 *  - SCHEDULED: has a future start time, nobody has joined yet
 *  - ACTIVE:    the host (or first participant) has joined
 *  - ENDED:     terminal; joins are refused (also set when a scheduled
 *               meeting's window passes without anyone joining)
 *  - CANCELLED: terminal; the host called the scheduled meeting off
 * ============================================================
 */

const mongoose = require('mongoose');
const { MEETING_ID_PATTERN } = require('../utils/meetingId');

const participantHistorySchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    displayName: { type: String, trim: true },
    firstJoinedAt: { type: Date, default: Date.now },
    lastLeftAt: { type: Date, default: null },
  },
  { _id: false }
);

/** An invitation. Addressed by email so people without an account can be
 * invited; userId is filled in when the address belongs to a registered user. */
const inviteeSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    email: { type: String, trim: true, lowercase: true, default: null },
    status: { type: String, enum: ['INVITED', 'ACCEPTED', 'DECLINED'], default: 'INVITED' },
    invitedAt: { type: Date, default: Date.now },
    respondedAt: { type: Date, default: null },
  },
  { _id: false }
);

const reminderSchema = new mongoose.Schema(
  {
    minutesBefore: { type: Number, required: true, min: 0, max: 10080 },
    channel: { type: String, enum: ['IN_APP', 'EMAIL'], default: 'IN_APP' },
    sentAt: { type: Date, default: null },
  },
  { _id: false }
);

const meetingSchema = new mongoose.Schema(
  {
    /** Public, shareable code — e.g. abc-defg-hij */
    meetingId: {
      type: String,
      required: true,
      unique: true,
      index: true,
      match: [MEETING_ID_PATTERN, 'Invalid meeting id format'],
    },

    title: {
      type: String,
      trim: true,
      maxlength: [100, 'Title must be at most 100 characters'],
      default: 'Untitled meeting',
    },

    /** The creator. The ONLY source of host authority. */
    hostId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },

    status: {
      type: String,
      enum: ['SCHEDULED', 'CREATED', 'ACTIVE', 'ENDED', 'CANCELLED'],
      default: 'CREATED',
      index: true,
    },

    /** Real-time room name (LiveKit later). Equals meetingId today. */
    roomName: { type: String, required: true },

    /** Scheduled start and join policy. A scheduled meeting is joinable from
     * joinWindowMinutes before this time until durationMinutes after it. */
    scheduledFor: { type: Date, default: null },
    durationMinutes: { type: Number, min: 1, max: 1440, default: 60 },
    joinWindowMinutes: { type: Number, min: 0, max: 1440, default: 15 },
    timezone: { type: String, trim: true, maxlength: 64, default: 'UTC' },

    /** Defaults shown to participants before they choose their own pair. */
    sourceLanguage: { type: String, required: true, default: 'en' },
    targetLanguage: { type: String, required: true, default: 'en' },

    startedAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },
    endedReason: {
      type: String,
      enum: ['HOST_ENDED', 'EMPTY_TIMEOUT', 'SCHEDULED_EXPIRED', null],
      default: null,
    },
    cancelledAt: { type: Date, default: null },
    cancelledReason: { type: String, trim: true, maxlength: 200, default: null },

    settings: {
      locked: { type: Boolean, default: false },
      screenShareHostOnly: { type: Boolean, default: false },
    },

    /**
     * Transcript capture, chosen by the host. When enabled, the translation
     * agent transcribes every speaker and stores each sentence in this
     * language (TranscriptSegment); minutes are generated when it ends.
     */
    transcript: {
      enabled: { type: Boolean, default: false },
      language: { type: String, default: null },
    },

    /** Users removed with "block" — the token/join path refuses them */
    bannedUserIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],

    /** Join history for the dashboard. Never used for presence. */
    participants: [participantHistorySchema],
    /** Persisted invitations; references existing User documents. */
    invitees: [inviteeSchema],
    /** Reminder schedule; delivered by services/meetingScheduler.js. */
    reminders: { type: [reminderSchema], default: [] },

    recording: {
      status: {
        type: String,
        enum: ['NOT_CONFIGURED', 'STARTING', 'RECORDING', 'STOPPING', 'COMPLETED', 'FAILED'],
        default: 'NOT_CONFIGURED',
      },
      egressId: { type: String, default: null },
      objectKey: { type: String, default: null },
      s3Uri: { type: String, default: null },
      startedAt: { type: Date, default: null },
      completedAt: { type: Date, default: null },
      error: { type: String, default: null },
    },
  },
  { timestamps: true }
);

meetingSchema.index({ hostId: 1, createdAt: -1 });
meetingSchema.index({ 'participants.userId': 1, createdAt: -1 });
meetingSchema.index({ 'invitees.userId': 1, scheduledFor: 1 });
meetingSchema.index({ 'invitees.email': 1, scheduledFor: 1 });
meetingSchema.index({ status: 1, scheduledFor: 1 });

/** True if the given user id is the host of this meeting */
meetingSchema.methods.isHostUser = function (userId) {
  return String(this.hostId?._id || this.hostId) === String(userId);
};

/** True if the given user id has been banned from this meeting */
meetingSchema.methods.isBanned = function (userId) {
  return (this.bannedUserIds || []).some((id) => String(id) === String(userId));
};

/** True if `user` (a User document, or just an id) is on the invite list */
meetingSchema.methods.isInvitee = function (user) {
  const userId = String(user?._id || user);
  const email = typeof user?.email === 'string' ? user.email.toLowerCase() : null;
  return (this.invitees || []).some(
    (invitee) =>
      (invitee.userId && String(invitee.userId) === userId) ||
      (email && invitee.email && invitee.email === email)
  );
};

module.exports = mongoose.model('Meeting', meetingSchema);
