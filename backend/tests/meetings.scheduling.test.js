const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let lk;
test.before(async () => {
  lk = h.stubLiveKit();
  await h.startServer();
});
test.after(async () => {
  await h.cleanupFixtures();
  await h.stopServer();
  lk.restore();
});

const create = (token, body) => h.api('/api/meetings', { method: 'POST', token, body });
const tokenPath = (id) => `/api/meetings/${id}/token`;

test('scheduled meetings persist a join policy and refuse tokens before the join window', async () => {
  const { token: hostToken } = await h.makeUser();
  const { token, email } = await h.makeUser();
  const when = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const created = await create(hostToken, {
    title: 'Future review',
    inviteeEmails: [email],
    scheduledFor: when,
    durationMinutes: 45,
    joinWindowMinutes: 10,
    timezone: 'Asia/Karachi',
    reminders: [
      { minutesBefore: 1440, channel: 'EMAIL' },
      { minutesBefore: 15, channel: 'IN_APP' },
    ],
  });

  assert.equal(created.status, 201);
  const meeting = created.body.data.meeting;
  assert.equal(meeting.status, 'SCHEDULED');
  assert.equal(meeting.durationMinutes, 45);
  assert.equal(meeting.joinWindowMinutes, 10);
  assert.equal(meeting.timezone, 'Asia/Karachi');
  assert.deepEqual(
    meeting.reminders.map(({ minutesBefore, channel, sentAt }) => ({ minutesBefore, channel, sentAt })),
    [
      { minutesBefore: 1440, channel: 'EMAIL', sentAt: null },
      { minutesBefore: 15, channel: 'IN_APP', sentAt: null },
    ]
  );

  const early = await h.api(tokenPath(meeting.meetingId), { method: 'POST', token });
  assert.equal(early.status, 425);
  assert.equal(early.body.code, 'MEETING_NOT_OPEN');
  assert.equal(lk.calls.filter((call) => call[0] === 'createParticipantToken').length, 0);
});

test('host can reschedule and cancel a meeting, and cancellation blocks joins', async () => {
  const { token } = await h.makeUser();
  const first = await create(token, {
    title: 'Reschedule me',
    scheduledFor: new Date(Date.now() + 3600000).toISOString(),
  });
  const id = first.body.data.meeting.meetingId;
  const nextTime = new Date(Date.now() + 7200000).toISOString();

  const moved = await h.api(`/api/meetings/${id}/reschedule`, {
    method: 'POST',
    token,
    body: {
      scheduledFor: nextTime,
      durationMinutes: 90,
      reminders: [{ minutesBefore: 30, channel: 'IN_APP' }],
    },
  });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.data.meeting.status, 'SCHEDULED');
  assert.equal(moved.body.data.meeting.durationMinutes, 90);
  assert.equal(moved.body.data.meeting.reminders[0].minutesBefore, 30);

  const cancelled = await h.api(`/api/meetings/${id}/cancel`, {
    method: 'POST',
    token,
    body: { reason: 'Conflict' },
  });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.data.meeting.status, 'CANCELLED');

  const join = await h.api(tokenPath(id), { method: 'POST', token });
  assert.equal(join.status, 410);
  assert.equal(join.body.code, 'MEETING_CANCELLED');
});

test('invitees are persisted and non-invitees cannot join scheduled meetings', async () => {
  const { token: hostToken } = await h.makeUser();
  const { user: invitee } = await h.makeUser();
  const { token: strangerToken } = await h.makeUser();
  const created = await create(hostToken, {
    title: 'Invite-only',
    scheduledFor: new Date(Date.now() + 3600000).toISOString(),
    durationMinutes: 60,
    joinWindowMinutes: 120,
    inviteeIds: [String(invitee._id)],
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.data.meeting.invitees[0].userId, String(invitee._id));

  // Move the fixture into the active join window without exposing a
  // production endpoint that permits past schedules.
  const Meeting = require('../models/Meeting');
  await Meeting.updateOne(
    { meetingId: created.body.data.meeting.meetingId },
    { $set: { scheduledFor: new Date(Date.now() - 60000) } }
  );

  const stranger = await h.api(tokenPath(created.body.data.meeting.meetingId), {
    method: 'POST',
    token: strangerToken,
  });
  assert.equal(stranger.status, 403);
  assert.equal(stranger.body.code, 'NOT_INVITED');
});
