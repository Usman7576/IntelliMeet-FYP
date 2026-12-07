/**
 * Unit tests — services/meetingService.js
 * Join rules, scheduling, invitees, reminders, lifecycle and recording.
 * The Meeting/User models and LiveKit are stubbed; nothing touches MongoDB.
 */
const { stub, restoreAll, spy, query } = require('./_setup');
const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Meeting = require('../../models/Meeting');
const User = require('../../models/User');
const livekitService = require('../../services/livekitService');
const svc = require('../../services/meetingService');

afterEach(restoreAll);

const MIN = 60 * 1000;
const oid = () => new mongoose.Types.ObjectId();
const hostId = oid();
const guestId = oid();
const host = { _id: hostId, email: 'host@test.invalid', fullName: 'Host' };
const guest = { _id: guestId, email: 'guest@test.invalid', fullName: 'Guest' };

/** A real (unsaved) Meeting document with save() stubbed. */
function meeting(fields = {}) {
  const m = new Meeting({
    meetingId: 'abc-defg-hij',
    roomName: 'abc-defg-hij',
    hostId,
    ...fields,
  });
  m.save = spy(async () => m);
  return m;
}

const codeOf = (fn) => {
  try {
    fn();
  } catch (e) {
    return e.code;
  }
  return null;
};

// ============================================================
describe('joinWindow', () => {
  test('TC-MS-01 an instant meeting has no join window', () => {
    assert.equal(svc.joinWindow(meeting()), null);
  });

  test('TC-MS-02 opens joinWindowMinutes before the start and closes after the duration', () => {
    const start = new Date('2030-01-01T10:00:00Z');
    const w = svc.joinWindow(meeting({ scheduledFor: start, joinWindowMinutes: 10, durationMinutes: 30 }));
    assert.equal(w.opensAt.toISOString(), '2030-01-01T09:50:00.000Z');
    assert.equal(w.closesAt.toISOString(), '2030-01-01T10:30:00.000Z');
  });

  test('TC-MS-03 defaults to a 15-minute early window and 60-minute duration', () => {
    const start = new Date('2030-01-01T10:00:00Z');
    const m = meeting({ scheduledFor: start });
    m.joinWindowMinutes = undefined;
    m.durationMinutes = undefined;
    const w = svc.joinWindow(m);
    assert.equal(w.opensAt.toISOString(), '2030-01-01T09:45:00.000Z');
    assert.equal(w.closesAt.toISOString(), '2030-01-01T11:00:00.000Z');
  });
});

// ============================================================
describe('assertJoinable — who may join a meeting', () => {
  test('TC-MS-04 anyone signed in may join an open instant meeting', () => {
    assert.doesNotThrow(() => svc.assertJoinable(meeting(), guest));
    assert.doesNotThrow(() => svc.assertJoinable(meeting(), host));
  });

  test('TC-MS-05 a banned user is refused with 403 PARTICIPANT_BANNED', () => {
    assert.equal(codeOf(() => svc.assertJoinable(meeting({ bannedUserIds: [guestId] }), guest)), 'PARTICIPANT_BANNED');
  });

  test('TC-MS-06 a cancelled meeting is refused with 410 MEETING_CANCELLED', () => {
    assert.equal(codeOf(() => svc.assertJoinable(meeting({ status: 'CANCELLED' }), host)), 'MEETING_CANCELLED');
  });

  test('TC-MS-07 an ended meeting is refused with 410 MEETING_ENDED, even for the host', () => {
    assert.equal(codeOf(() => svc.assertJoinable(meeting({ status: 'ENDED' }), host)), 'MEETING_ENDED');
  });

  test('TC-MS-08 a guest arriving before the join window gets 425 MEETING_NOT_OPEN', () => {
    const m = meeting({ status: 'SCHEDULED', scheduledFor: new Date(Date.now() + 60 * MIN), joinWindowMinutes: 15 });
    assert.equal(codeOf(() => svc.assertJoinable(m, guest)), 'MEETING_NOT_OPEN');
  });

  test('TC-MS-09 the host may open a scheduled meeting early', () => {
    const m = meeting({ status: 'SCHEDULED', scheduledFor: new Date(Date.now() + 60 * MIN) });
    assert.doesNotThrow(() => svc.assertJoinable(m, host));
  });

  test('TC-MS-10 a guest inside the join window is admitted', () => {
    const m = meeting({ status: 'SCHEDULED', scheduledFor: new Date(Date.now() + 5 * MIN), joinWindowMinutes: 15 });
    assert.doesNotThrow(() => svc.assertJoinable(m, guest));
  });

  test('TC-MS-11 a pending meeting past its window gets 410 MEETING_EXPIRED', () => {
    const m = meeting({ status: 'SCHEDULED', scheduledFor: new Date(Date.now() - 120 * MIN), durationMinutes: 60 });
    assert.equal(codeOf(() => svc.assertJoinable(m, host)), 'MEETING_EXPIRED');
  });

  test('TC-MS-12 an ACTIVE meeting may overrun its planned duration and still be rejoined', () => {
    const m = meeting({ status: 'ACTIVE', scheduledFor: new Date(Date.now() - 300 * MIN), durationMinutes: 30 });
    assert.doesNotThrow(() => svc.assertJoinable(m, guest));
  });

  test('TC-MS-13 an invite-only meeting refuses someone not on the list (403 NOT_INVITED)', () => {
    const m = meeting({ invitees: [{ email: 'someone@test.invalid' }] });
    assert.equal(codeOf(() => svc.assertJoinable(m, guest)), 'NOT_INVITED');
  });

  test('TC-MS-14 an invitee is admitted by account id or by email address', () => {
    assert.doesNotThrow(() => svc.assertJoinable(meeting({ invitees: [{ userId: guestId }] }), guest));
    assert.doesNotThrow(() => svc.assertJoinable(meeting({ invitees: [{ email: 'GUEST@test.invalid' }] }), guest));
  });

  test('TC-MS-15 a locked meeting refuses guests (423 MEETING_LOCKED) but not the host', () => {
    const m = meeting({ settings: { locked: true } });
    assert.equal(codeOf(() => svc.assertJoinable(m, guest)), 'MEETING_LOCKED');
    assert.doesNotThrow(() => svc.assertJoinable(m, host));
  });

  test('TC-MS-16 the ban check comes first: a banned invitee is still refused', () => {
    const m = meeting({ invitees: [{ userId: guestId }], bannedUserIds: [guestId] });
    assert.equal(codeOf(() => svc.assertJoinable(m, guest)), 'PARTICIPANT_BANNED');
  });
});

// ============================================================
describe('createMeeting', () => {
  const captureCreate = () =>
    stub(Meeting, 'create', spy(async (doc) => ({ ...doc })));

  test('TC-MS-17 an instant meeting gets CREATED status and sensible defaults', async () => {
    const create = captureCreate();
    const m = await svc.createMeeting({ hostId });
    assert.equal(m.status, 'CREATED');
    assert.equal(m.title, 'Untitled meeting');
    assert.equal(m.durationMinutes, 60);
    assert.equal(m.joinWindowMinutes, 15);
    assert.equal(m.timezone, 'UTC');
    assert.equal(m.sourceLanguage, 'en');
    assert.equal(m.targetLanguage, 'en');
    assert.equal(m.scheduledFor, null);
    assert.match(m.meetingId, /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
    assert.equal(m.roomName, m.meetingId);
    assert.equal(create.calls.length, 1);
  });

  test('TC-MS-18 a meeting with a start time gets SCHEDULED status', async () => {
    captureCreate();
    const when = new Date(Date.now() + 60 * MIN);
    const m = await svc.createMeeting({ hostId, scheduledFor: when, title: '  Viva  ' });
    assert.equal(m.status, 'SCHEDULED');
    assert.equal(m.title, 'Viva');
    assert.equal(m.scheduledFor, when);
  });

  test('TC-MS-19 a meeting-id collision is retried with a fresh id', async () => {
    let attempts = 0;
    stub(Meeting, 'create', async (doc) => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error('dup'), { code: 11000 });
      return doc;
    });
    const m = await svc.createMeeting({ hostId });
    assert.equal(attempts, 2);
    assert.ok(m.meetingId);
  });

  test('TC-MS-20 five collisions in a row give 500 ROOM_CREATION_FAILED', async () => {
    stub(Meeting, 'create', async () => {
      throw Object.assign(new Error('dup'), { code: 11000 });
    });
    await assert.rejects(svc.createMeeting({ hostId }), (e) => e.code === 'ROOM_CREATION_FAILED');
  });

  test('TC-MS-21 any other database error is passed through', async () => {
    stub(Meeting, 'create', async () => {
      throw new Error('disk full');
    });
    await assert.rejects(svc.createMeeting({ hostId }), /disk full/);
  });

  test('TC-MS-22 reminders are normalised with IN_APP as the default channel', async () => {
    captureCreate();
    const m = await svc.createMeeting({ hostId, reminders: [{ minutesBefore: 10 }, { minutesBefore: 60, channel: 'EMAIL' }] });
    assert.deepEqual(m.reminders, [
      { minutesBefore: 10, channel: 'IN_APP', sentAt: null },
      { minutesBefore: 60, channel: 'EMAIL', sentAt: null },
    ]);
  });

  test('TC-MS-23 duplicate reminders are rejected with 422 INVALID_REMINDERS', async () => {
    captureCreate();
    await assert.rejects(
      svc.createMeeting({ hostId, reminders: [{ minutesBefore: 10 }, { minutesBefore: 10 }] }),
      (e) => e.code === 'INVALID_REMINDERS'
    );
  });

  test('TC-MS-24 an out-of-range reminder is rejected with 422 INVALID_REMINDERS', async () => {
    captureCreate();
    await assert.rejects(
      svc.createMeeting({ hostId, reminders: [{ minutesBefore: 99999 }] }),
      (e) => e.code === 'INVALID_REMINDERS'
    );
  });
});

// ============================================================
describe('Invitees (via createMeeting)', () => {
  const create = () => stub(Meeting, 'create', async (doc) => doc);

  test('TC-MS-25 the host cannot invite themselves by id (422 INVALID_INVITEES)', async () => {
    create();
    await assert.rejects(
      svc.createMeeting({ hostId, inviteeIds: [String(hostId)] }),
      (e) => e.code === 'INVALID_INVITEES'
    );
  });

  test('TC-MS-26 an invitee id that does not exist is rejected', async () => {
    create();
    stub(User, 'find', () => query([]));
    await assert.rejects(svc.createMeeting({ hostId, inviteeIds: [String(guestId)] }), /do not exist/);
  });

  test('TC-MS-27 emails are trimmed, lower-cased, de-duplicated and linked to accounts', async () => {
    create();
    stub(User, 'find', () => query([{ _id: guestId, email: 'guest@test.invalid' }]));
    const m = await svc.createMeeting({
      hostId,
      inviteeEmails: [' Guest@Test.invalid ', 'guest@test.invalid', 'stranger@test.invalid'],
    });
    assert.equal(m.invitees.length, 2);
    const linked = m.invitees.find((i) => i.email === 'guest@test.invalid');
    assert.equal(String(linked.userId), String(guestId));
    const unknown = m.invitees.find((i) => i.email === 'stranger@test.invalid');
    assert.equal(unknown.userId, null);
    assert.ok(m.invitees.every((i) => i.status === 'INVITED'));
  });

  test("TC-MS-28 the host's own email in the list is silently ignored", async () => {
    create();
    stub(User, 'find', () => query([{ _id: hostId, email: 'host@test.invalid' }]));
    const m = await svc.createMeeting({ hostId, inviteeEmails: ['host@test.invalid'] });
    assert.equal(m.invitees.length, 0);
  });

  test('TC-MS-29 the same person invited by id and by email counts once', async () => {
    create();
    stub(User, 'find', () => query([{ _id: guestId, email: 'guest@test.invalid' }]));
    const m = await svc.createMeeting({ hostId, inviteeIds: [String(guestId)], inviteeEmails: ['guest@test.invalid'] });
    assert.equal(m.invitees.length, 1);
  });

  test('TC-MS-30 more than 100 distinct invitees is rejected', async () => {
    create();
    stub(User, 'find', () => query([]));
    const emails = Array.from({ length: 101 }, (_, i) => `p${i}@test.invalid`);
    await assert.rejects(svc.createMeeting({ hostId, inviteeEmails: emails }), /at most 100/);
  });
});

// ============================================================
describe('Lifecycle: markActive, endMeeting, cancelMeeting', () => {
  test('TC-MS-31 markActive flips CREATED → ACTIVE and stamps startedAt', async () => {
    stub(livekitService, 'isRecordingConfigured', () => false);
    const m = meeting({ status: 'CREATED' });
    await svc.markActive(m);
    assert.equal(m.status, 'ACTIVE');
    assert.ok(m.startedAt instanceof Date);
  });

  test('TC-MS-32 markActive leaves an ENDED meeting alone', async () => {
    const m = meeting({ status: 'ENDED' });
    await svc.markActive(m);
    assert.equal(m.status, 'ENDED');
    assert.equal(m.save.calls.length, 0);
  });

  test('TC-MS-33 endMeeting sets ENDED, endedAt and the reason', async () => {
    const m = meeting({ status: 'ACTIVE' });
    await svc.endMeeting(m, 'HOST_ENDED');
    assert.equal(m.status, 'ENDED');
    assert.equal(m.endedReason, 'HOST_ENDED');
    assert.ok(m.endedAt instanceof Date);
  });

  test('TC-MS-34 ending an already ended meeting is a no-op', async () => {
    const m = meeting({ status: 'ENDED', endedReason: 'EMPTY_TIMEOUT' });
    await svc.endMeeting(m, 'HOST_ENDED');
    assert.equal(m.endedReason, 'EMPTY_TIMEOUT');
    assert.equal(m.save.calls.length, 0);
  });

  test('TC-MS-35 cancelMeeting cancels a scheduled meeting and stores the reason', async () => {
    const m = meeting({ status: 'SCHEDULED' });
    await svc.cancelMeeting(m, 'Supervisor unavailable');
    assert.equal(m.status, 'CANCELLED');
    assert.equal(m.cancelledReason, 'Supervisor unavailable');
    assert.ok(m.cancelledAt instanceof Date);
  });

  test('TC-MS-36 an ACTIVE meeting cannot be cancelled (409, "End it instead")', async () => {
    await assert.rejects(
      svc.cancelMeeting(meeting({ status: 'ACTIVE' })),
      (e) => e.code === 'MEETING_NOT_CANCELLABLE' && /End it instead/.test(e.message)
    );
  });

  test('TC-MS-37 an ENDED meeting cannot be cancelled', async () => {
    await assert.rejects(svc.cancelMeeting(meeting({ status: 'ENDED' })), (e) => e.statusCode === 409);
  });

  test('TC-MS-38 cancelling twice is idempotent', async () => {
    const m = meeting({ status: 'CANCELLED' });
    await svc.cancelMeeting(m);
    assert.equal(m.save.calls.length, 0);
  });
});

// ============================================================
describe('rescheduleMeeting', () => {
  const future = (mins) => new Date(Date.now() + mins * MIN);

  test('TC-MS-39 only SCHEDULED/CREATED meetings can be rescheduled (409 otherwise)', async () => {
    for (const status of ['ACTIVE', 'ENDED', 'CANCELLED']) {
      await assert.rejects(
        svc.rescheduleMeeting(meeting({ status }), { scheduledFor: future(60) }),
        (e) => e.code === 'MEETING_NOT_RESCHEDULABLE',
        status
      );
    }
  });

  test('TC-MS-40 a past time is rejected with 422 INVALID_SCHEDULE', async () => {
    await assert.rejects(
      svc.rescheduleMeeting(meeting({ status: 'SCHEDULED' }), { scheduledFor: future(-5) }),
      (e) => e.code === 'INVALID_SCHEDULE'
    );
  });

  test('TC-MS-41 a new time re-arms every reminder and reports timeChanged', async () => {
    const m = meeting({
      status: 'SCHEDULED',
      scheduledFor: future(60),
      reminders: [{ minutesBefore: 10, channel: 'EMAIL', sentAt: new Date() }],
    });
    const { timeChanged } = await svc.rescheduleMeeting(m, { scheduledFor: future(120) });
    assert.equal(timeChanged, true);
    assert.equal(m.reminders[0].sentAt, null);
  });

  test('TC-MS-42 an unchanged time keeps reminders and reports timeChanged=false', async () => {
    const at = future(60);
    const sent = new Date();
    const m = meeting({ status: 'SCHEDULED', scheduledFor: at, reminders: [{ minutesBefore: 10, sentAt: sent }] });
    const { timeChanged } = await svc.rescheduleMeeting(m, { scheduledFor: at.toISOString(), title: 'New title' });
    assert.equal(timeChanged, false);
    assert.equal(m.title, 'New title');
    assert.deepEqual(m.reminders[0].sentAt, sent);
  });

  test('TC-MS-43 giving an instant meeting a time turns it into a SCHEDULED one', async () => {
    const m = meeting({ status: 'CREATED' });
    await svc.rescheduleMeeting(m, { scheduledFor: future(30), durationMinutes: 90, timezone: 'Asia/Karachi' });
    assert.equal(m.status, 'SCHEDULED');
    assert.equal(m.durationMinutes, 90);
    assert.equal(m.timezone, 'Asia/Karachi');
  });

  test('TC-MS-44 only newly added invitees are reported, existing ones keep their status', async () => {
    stub(User, 'find', () => query([]));
    const m = meeting({
      status: 'SCHEDULED',
      scheduledFor: future(60),
      invitees: [{ email: 'old@test.invalid', status: 'ACCEPTED' }],
    });
    const { addedInvitees } = await svc.rescheduleMeeting(m, {
      scheduledFor: future(60),
      inviteeEmails: ['old@test.invalid', 'new@test.invalid'],
    });
    assert.deepEqual(addedInvitees.map((i) => i.email), ['new@test.invalid']);
    assert.equal(m.invitees.find((i) => i.email === 'old@test.invalid').status, 'ACCEPTED');
  });
});

// ============================================================
describe('Participants: recordLeave, banUser, recordJoin', () => {
  test('TC-MS-45 recordLeave stamps lastLeftAt for a known participant', async () => {
    const m = meeting({ participants: [{ userId: guestId, displayName: 'Guest' }] });
    await svc.recordLeave(m, guestId);
    assert.ok(m.participants[0].lastLeftAt instanceof Date);
  });

  test('TC-MS-46 recordLeave ignores someone who never joined', async () => {
    const m = meeting();
    await svc.recordLeave(m, guestId);
    assert.equal(m.save.calls.length, 0);
  });

  test('TC-MS-47 banUser adds the user once', async () => {
    const m = meeting();
    await svc.banUser(m, guestId);
    await svc.banUser(m, guestId);
    assert.equal(m.bannedUserIds.length, 1);
    assert.equal(m.save.calls.length, 1);
  });

  test('TC-MS-48 recordJoin appends history only for new users and activates the meeting', async () => {
    const updates = [];
    stub(Meeting, 'updateOne', async (filter, update) => {
      updates.push({ filter, update });
      return { modifiedCount: 1 };
    });
    const fresh = meeting({ status: 'ACTIVE' });
    stub(Meeting, 'findById', () => query(fresh));
    stub(livekitService, 'isRecordingConfigured', () => false);
    const result = await svc.recordJoin(meeting(), guest);
    assert.equal(result, fresh);
    assert.deepEqual(updates[0].filter['participants.userId'], { $ne: guestId });
    assert.equal(updates[0].update.$push.participants.displayName, 'Guest');
    assert.deepEqual(updates[1].filter.status, { $in: ['CREATED', 'SCHEDULED'] });
    assert.equal(updates[1].update.$set.status, 'ACTIVE');
  });
});

// ============================================================
describe('Recording to S3', () => {
  test('TC-MS-49 nothing is recorded when S3 recording is not configured', async () => {
    stub(livekitService, 'isRecordingConfigured', () => false);
    const claim = stub(Meeting, 'findOneAndUpdate', spy(async () => null));
    await svc.markActive(meeting({ status: 'CREATED' }));
    assert.equal(claim.calls.length, 0);
  });

  test('TC-MS-50 a started recording is saved as RECORDING with its S3 location', async () => {
    stub(livekitService, 'isRecordingConfigured', () => true);
    stub(livekitService, 'recordingBucket', () => 'bucket');
    stub(Meeting, 'findOneAndUpdate', async () => ({ _id: 'x' }));
    stub(livekitService, 'startRecording', async () => ({
      egress: { egressId: 'EG_1' },
      objectKey: 'meetings/abc/1.mp4',
    }));
    const update = stub(Meeting, 'updateOne', spy(async () => ({})));
    await svc.markActive(meeting({ status: 'CREATED' }));
    const set = update.calls[0][1].$set;
    assert.equal(set['recording.status'], 'RECORDING');
    assert.equal(set['recording.egressId'], 'EG_1');
    assert.equal(set['recording.s3Uri'], 's3://bucket/meetings/abc/1.mp4');
  });

  test('TC-MS-51 a recording that fails to start is marked FAILED with the error', async () => {
    stub(livekitService, 'isRecordingConfigured', () => true);
    stub(Meeting, 'findOneAndUpdate', async () => ({ _id: 'x' }));
    stub(livekitService, 'startRecording', async () => {
      throw new Error('egress down');
    });
    const update = stub(Meeting, 'updateOne', spy(async () => ({})));
    const original = console.error;
    console.error = () => {};
    try {
      await svc.markActive(meeting({ status: 'CREATED' }));
    } finally {
      console.error = original;
    }
    const set = update.calls[0][1].$set;
    assert.equal(set['recording.status'], 'FAILED');
    assert.equal(set['recording.error'], 'egress down');
  });

  test('TC-MS-52 a second start is skipped when another request already claimed it', async () => {
    stub(livekitService, 'isRecordingConfigured', () => true);
    stub(Meeting, 'findOneAndUpdate', async () => null);
    const start = stub(livekitService, 'startRecording', spy(async () => ({})));
    await svc.markActive(meeting({ status: 'CREATED' }));
    assert.equal(start.calls.length, 0);
  });

  test('TC-MS-53 ending a meeting stops its running recording', async () => {
    stub(Meeting, 'updateOne', async () => ({}));
    const stop = stub(livekitService, 'stopRecording', spy(async () => ({})));
    const m = meeting({ status: 'ACTIVE', recording: { status: 'RECORDING', egressId: 'EG_9' } });
    await svc.endMeeting(m);
    assert.deepEqual(stop.calls, [['EG_9']]);
  });

  test('TC-MS-54 completeMeetingRecording marks COMPLETED / FAILED, and ignores meetings never recorded', async () => {
    const update = stub(Meeting, 'updateOne', spy(async () => ({})));
    await svc.completeMeetingRecording(meeting(), 'COMPLETED');
    assert.equal(update.calls.length, 0);
    await svc.completeMeetingRecording(meeting({ recording: { egressId: 'EG_2' } }), 'FAILED', 'S3 denied');
    assert.equal(update.calls[0][1].$set['recording.status'], 'FAILED');
    assert.equal(update.calls[0][1].$set['recording.error'], 'S3 denied');
  });
});

// ============================================================
describe('toPublic — what the API reveals', () => {
  const invited = () =>
    meeting({
      title: 'Viva',
      invitees: [{ email: 'a@test.invalid' }, { email: 'b@test.invalid' }],
      participants: [{ userId: guestId }],
    });

  test('TC-MS-55 the host sees the guest list and isHost=true', () => {
    const dto = svc.toPublic(invited(), hostId);
    assert.equal(dto.isHost, true);
    assert.equal(dto.invitees.length, 2);
    assert.equal(dto.inviteeCount, 2);
    assert.equal(dto.inviteOnly, true);
  });

  test('TC-MS-56 a guest only sees how many were invited, not who', () => {
    const dto = svc.toPublic(invited(), guestId);
    assert.equal(dto.isHost, false);
    assert.deepEqual(dto.invitees, []);
    assert.equal(dto.inviteeCount, 2);
    assert.equal(dto.joined, true);
  });

  test('TC-MS-57 never exposes ban lists, recording credentials or internal fields', () => {
    const dto = svc.toPublic(meeting({ bannedUserIds: [guestId] }), hostId);
    for (const key of ['bannedUserIds', 'recording', 'roomName', '_id', 'settings']) {
      assert.equal(key in dto, false, key);
    }
  });

  test('TC-MS-58 includes the join window for a scheduled meeting', () => {
    const start = new Date('2030-05-01T12:00:00Z');
    const dto = svc.toPublic(meeting({ scheduledFor: start, joinWindowMinutes: 15, durationMinutes: 60 }), hostId);
    assert.equal(dto.opensAt.toISOString(), '2030-05-01T11:45:00.000Z');
    assert.equal(dto.closesAt.toISOString(), '2030-05-01T13:00:00.000Z');
  });
});

// ============================================================
describe('expireOverdueMeetings and listForUser', () => {
  test('TC-MS-59 expiry targets only pending meetings whose window has passed', async () => {
    const update = stub(Meeting, 'updateMany', spy(async () => ({ modifiedCount: 3 })));
    const n = await svc.expireOverdueMeetings(new Date('2030-01-01T00:00:00Z'));
    assert.equal(n, 3);
    const [filter, change] = update.calls[0];
    assert.deepEqual(filter.status, { $in: ['SCHEDULED', 'CREATED'] });
    assert.equal(change.$set.status, 'ENDED');
    assert.equal(change.$set.endedReason, 'SCHEDULED_EXPIRED');
  });

  test('TC-MS-60 a user sees meetings they host, joined, or were invited to (by id or email)', async () => {
    stub(Meeting, 'updateMany', async () => ({ modifiedCount: 0 }));
    let captured;
    stub(Meeting, 'find', (q) => {
      captured = q;
      return query([]);
    });
    await svc.listForUser(guest, { status: 'ENDED' });
    const keys = captured.$or.map((c) => Object.keys(c)[0]);
    assert.deepEqual(keys, ['hostId', 'participants.userId', 'invitees.userId', 'invitees.email']);
    assert.equal(captured.status, 'ENDED');
  });
});
