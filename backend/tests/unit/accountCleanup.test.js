/**
 * Unit tests — services/accountCleanup.js
 * What deleting an account removes, and what it keeps (anonymised).
 */
const { stub, restoreAll, spy, query } = require('./_setup');
const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Meeting = require('../../models/Meeting');
const PendingUser = require('../../models/PendingUser');
const Transcript = require('../../models/Transcript');
const TranscriptSegment = require('../../models/TranscriptSegment');
const MeetingMinutes = require('../../models/MeetingMinutes');
const livekitService = require('../../services/livekitService');
const { removeUserData } = require('../../services/accountCleanup');

afterEach(restoreAll);

const userId = new mongoose.Types.ObjectId();
const user = { _id: userId, email: 'Ali@Test.invalid' };

const setup = (hosted = []) => {
  stub(Meeting, 'find', () => query(hosted));
  const calls = {
    meetingUpdates: stub(Meeting, 'updateMany', spy(async () => ({}))),
    meetingDeletes: stub(Meeting, 'deleteMany', spy(async () => ({}))),
    segmentDeletes: stub(TranscriptSegment, 'deleteMany', spy(async () => ({}))),
    segmentUpdates: stub(TranscriptSegment, 'updateMany', spy(async () => ({}))),
    segmentDistinct: stub(TranscriptSegment, 'distinct', async () => []),
    transcriptDeletes: stub(Transcript, 'deleteMany', spy(async () => ({}))),
    minutesDeletes: stub(MeetingMinutes, 'deleteMany', spy(async () => ({}))),
    pendingDeletes: stub(PendingUser, 'deleteMany', spy(async () => ({}))),
  };
  return calls;
};

describe('Deleting an account', () => {
  test('TC-CL-01 hosted meetings are deleted with their transcripts and minutes; live ones are closed first', async () => {
    const live = { _id: new mongoose.Types.ObjectId(), meetingId: 'aaa-aaaa-aaa', roomName: 'aaa-aaaa-aaa', status: 'ACTIVE' };
    const past = { _id: new mongoose.Types.ObjectId(), meetingId: 'bbb-bbbb-bbb', roomName: 'bbb-bbbb-bbb', status: 'ENDED' };
    const calls = setup([live, past]);
    stub(livekitService, 'isConfigured', () => true);
    const closed = stub(livekitService, 'deleteRoom', spy(async () => {}));
    const endRoom = spy(() => {});

    const out = await removeUserData(user, { realtime: { endRoom } });

    assert.deepEqual(closed.calls, [['aaa-aaaa-aaa']], 'only the live meeting is closed');
    assert.equal(endRoom.calls[0][0], 'aaa-aaaa-aaa');
    const ids = [live._id, past._id];
    assert.deepEqual(calls.segmentDeletes.calls[0][0], { meeting: { $in: ids } });
    assert.deepEqual(calls.transcriptDeletes.calls[0][0], { meeting: { $in: ids } });
    assert.deepEqual(calls.minutesDeletes.calls[0][0], { meeting: { $in: ids } });
    assert.deepEqual(calls.meetingDeletes.calls[0][0], { _id: { $in: ids } });
    assert.equal(out.hostedMeetingsDeleted, 2);
  });

  test("TC-CL-02 in other people's meetings the user is removed from history, invitations and block lists", async () => {
    const calls = setup([]);
    await removeUserData(user);
    const updates = calls.meetingUpdates.calls.map(([, update]) => update);
    assert.deepEqual(updates, [
      { $pull: { participants: { userId } } },
      { $pull: { invitees: { userId } } },
      { $pull: { invitees: { email: 'ali@test.invalid' } } },
      { $pull: { bannedUserIds: userId } },
    ]);
    assert.equal(calls.meetingDeletes.calls.length, 0, 'nobody else\'s meeting is deleted');
  });

  test('TC-CL-03 their sentences in other meetings are kept but anonymised; pending sign-ups removed', async () => {
    const calls = setup([]);
    await removeUserData(user);
    assert.deepEqual(calls.segmentUpdates.calls[0], [
      { speakerId: String(userId) },
      { $set: { speakerId: 'deleted-user', speakerName: 'Former participant' } },
    ]);
    assert.deepEqual(calls.pendingDeletes.calls[0][0], { email: 'ali@test.invalid' });
  });

  test('TC-CL-04 anonymising a speaker rebuilds existing combined transcripts', async () => {
    const calls = setup([]);
    const meetingId = new mongoose.Types.ObjectId();
    stub(require('../../services/transcriptService'), 'existingMeetingIdsForSpeaker', async () => [meetingId]);
    const rebuild = stub(require('../../services/transcriptService'), 'rebuildForMeetings', spy(async () => {}));

    await removeUserData(user);

    assert.equal(rebuild.calls.length, 1);
    assert.deepEqual(rebuild.calls[0][0], [meetingId]);
  });
});
