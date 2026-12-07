/**
 * ============================================================
 * Account Cleanup — what "delete my account" removes
 * ============================================================
 * Deleting a user used to remove only the User document, leaving meetings
 * that pointed at a host who no longer exists, join history and invitations
 * naming them, and transcripts quoting them by name.
 *
 * Policy (run before the User document is deleted):
 *  - Meetings the user HOSTS are ended if live, then deleted together with
 *    their transcripts and minutes. They cannot work without their host.
 *  - In OTHER people's meetings the user is removed from the join history,
 *    invitations and block list, and their transcript sentences are kept
 *    (the meeting's record stays readable) but anonymised.
 *  - Any unfinished sign-up for the same email is removed.
 * ============================================================
 */

const Meeting = require('../models/Meeting');
const PendingUser = require('../models/PendingUser');
const Transcript = require('../models/Transcript');
const TranscriptSegment = require('../models/TranscriptSegment');
const MeetingMinutes = require('../models/MeetingMinutes');
const livekitService = require('./livekitService');
const agentDispatcher = require('./agentDispatcher');
const transcriptService = require('./transcriptService');

const LIVE_STATUSES = ['ACTIVE', 'CREATED', 'SCHEDULED'];
const ANONYMOUS_NAME = 'Former participant';

/**
 * @param {object} user               the User document being deleted
 * @param {object} [opts.realtime]    legacy mesh controls (app.get('realtime'))
 * @returns {Promise<{hostedMeetingsDeleted: number}>}
 */
const removeUserData = async (user, { realtime } = {}) => {
  const userId = user._id;
  const email = typeof user.email === 'string' ? user.email.toLowerCase() : null;

  // ---- Meetings this user hosts ----
  const hosted = await Meeting.find({ hostId: userId }).select('_id meetingId roomName status');
  for (const meeting of hosted) {
    if (!LIVE_STATUSES.includes(meeting.status)) continue;
    agentDispatcher.stopAgent(meeting.roomName);
    if (livekitService.isConfigured()) {
      await livekitService.deleteRoom(meeting.roomName).catch(() => {});
    }
    if (realtime && typeof realtime.endRoom === 'function') {
      realtime.endRoom(meeting.meetingId, String(userId));
    }
  }
  const hostedIds = hosted.map((m) => m._id);
  if (hostedIds.length) {
    await TranscriptSegment.deleteMany({ meeting: { $in: hostedIds } });
    await Transcript.deleteMany({ meeting: { $in: hostedIds } });
    await MeetingMinutes.deleteMany({ meeting: { $in: hostedIds } });
    await Meeting.deleteMany({ _id: { $in: hostedIds } });
  }

  // ---- Other people's meetings ----
  await Meeting.updateMany(
    { 'participants.userId': userId },
    { $pull: { participants: { userId } } }
  );
  await Meeting.updateMany({ 'invitees.userId': userId }, { $pull: { invitees: { userId } } });
  if (email) await Meeting.updateMany({ 'invitees.email': email }, { $pull: { invitees: { email } } });
  await Meeting.updateMany({ bannedUserIds: userId }, { $pull: { bannedUserIds: userId } });

  const affectedTranscriptMeetings = await transcriptService.existingMeetingIdsForSpeaker(String(userId));
  await TranscriptSegment.updateMany(
    { speakerId: String(userId) },
    { $set: { speakerId: 'deleted-user', speakerName: ANONYMOUS_NAME } }
  );
  await transcriptService.rebuildForMeetings(affectedTranscriptMeetings);

  if (email) await PendingUser.deleteMany({ email });

  return { hostedMeetingsDeleted: hostedIds.length };
};

module.exports = { removeUserData, ANONYMOUS_NAME };
