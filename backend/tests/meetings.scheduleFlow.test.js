/**
 * Scheduled-meeting flow: join window, invitations by email, editing,
 * cancellation, expiry and reminder delivery.
 */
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

const Meeting = require('../models/Meeting');
const HOUR = 3600000;
const inHours = (n) => new Date(Date.now() + n * HOUR).toISOString();
const create = (token, body) => h.api('/api/meetings', { method: 'POST', token, body });
const tokenPath = (id) => `/api/meetings/${id}/token`;
const shiftStart = (meetingId, msFromNow) =>
  Meeting.updateOne({ meetingId }, { $set: { scheduledFor: new Date(Date.now() + msFromNow) } });

test('the host may open a scheduled meeting early, and guests can then join', async () => {
  const { token: hostToken } = await h.makeUser();
  const { token: guestToken } = await h.makeUser();
  const created = await create(hostToken, { title: 'Early start', scheduledFor: inHours(3) });
  const id = created.body.data.meeting.meetingId;

  const guestEarly = await h.api(tokenPath(id), { method: 'POST', token: guestToken });
  assert.equal(guestEarly.status, 425);
  assert.equal(guestEarly.body.code, 'MEETING_NOT_OPEN');

  const host = await h.api(tokenPath(id), { method: 'POST', token: hostToken });
  assert.equal(host.status, 200);
  assert.equal(host.body.data.meeting.status, 'ACTIVE');

  const guest = await h.api(tokenPath(id), { method: 'POST', token: guestToken });
  assert.equal(guest.status, 200, 'once the host has started, the window no longer applies');
});

test('an active meeting can still be rejoined after its planned duration', async () => {
  const { token } = await h.makeUser();
  const created = await create(token, { title: 'Runs long', scheduledFor: inHours(1), durationMinutes: 30 });
  const id = created.body.data.meeting.meetingId;
  await shiftStart(id, -5 * 60000);
  assert.equal((await h.api(tokenPath(id), { method: 'POST', token })).status, 200);

  await shiftStart(id, -2 * HOUR); // well past start + 30 minutes
  const rejoin = await h.api(tokenPath(id), { method: 'POST', token });
  assert.equal(rejoin.status, 200);
});

test('a scheduled meeting whose window passed unused is expired and leaves upcoming', async () => {
  const { token } = await h.makeUser();
  const created = await create(token, { title: 'Nobody came', scheduledFor: inHours(1), durationMinutes: 30 });
  const id = created.body.data.meeting.meetingId;
  await shiftStart(id, -2 * HOUR);

  const join = await h.api(tokenPath(id), { method: 'POST', token });
  assert.equal(join.status, 410);
  assert.equal(join.body.code, 'MEETING_EXPIRED');

  const list = await h.api('/api/meetings', { token });
  const listed = list.body.data.meetings.find((m) => m.meetingId === id);
  assert.equal(listed.status, 'ENDED');
  assert.equal(listed.endedReason, 'SCHEDULED_EXPIRED');
});

test('email invitations link accounts, keep unknown addresses, and hide the list from guests', async () => {
  const { token: hostToken, email: hostEmail } = await h.makeUser();
  const { token: guestToken, user: guest, email: guestEmail } = await h.makeUser();
  const created = await create(hostToken, {
    title: 'Email invites',
    scheduledFor: inHours(1),
    inviteeEmails: [guestEmail.toUpperCase(), 'not-registered-yet@test.invalid', hostEmail, guestEmail],
  });
  assert.equal(created.status, 201);
  const meeting = created.body.data.meeting;
  assert.equal(meeting.inviteeCount, 2, 'duplicates and the host are dropped');
  assert.equal(meeting.inviteOnly, true);
  const linked = meeting.invitees.find((i) => i.email === guestEmail.toLowerCase());
  assert.equal(linked.userId, String(guest._id));
  assert.ok(meeting.invitees.some((i) => i.email === 'not-registered-yet@test.invalid' && i.userId === null));
  assert.ok(meeting.opensAt && meeting.closesAt);

  const list = await h.api('/api/meetings', { token: guestToken });
  const seen = list.body.data.meetings.find((m) => m.meetingId === meeting.meetingId);
  assert.ok(seen, 'invited meetings appear for the invitee');
  assert.equal(seen.isHost, false);
  assert.deepEqual(seen.invitees, []);
  assert.equal(seen.inviteeCount, 2);
});

test('someone invited by email before having an account can join with it', async () => {
  const { token: hostToken } = await h.makeUser();
  const { token: lateToken, email: lateEmail } = await h.makeUser();
  const created = await create(hostToken, {
    title: 'Invite then sign up',
    scheduledFor: inHours(1),
    inviteeEmails: [lateEmail],
  });
  const id = created.body.data.meeting.meetingId;
  // As if the invitation was stored before the account existed.
  await Meeting.updateOne({ meetingId: id }, { $set: { 'invitees.0.userId': null } });
  await shiftStart(id, -60000);
  const join = await h.api(tokenPath(id), { method: 'POST', token: lateToken });
  assert.equal(join.status, 200);
});

test('invalid invitee emails, time zones and far-future dates are rejected', async () => {
  const { token } = await h.makeUser();
  const badEmail = await create(token, { scheduledFor: inHours(1), inviteeEmails: ['not-an-email'] });
  assert.equal(badEmail.status, 422);

  const badZone = await create(token, { scheduledFor: inHours(1), timezone: 'Mars/Olympus_Mons' });
  assert.equal(badZone.status, 422);

  const tooFar = await create(token, { scheduledFor: inHours(400 * 24) });
  assert.equal(tooFar.status, 422);
});

test('editing a scheduled meeting updates details and invitees and re-arms reminders', async () => {
  const { token } = await h.makeUser();
  const { email: guestEmail } = await h.makeUser();
  const created = await create(token, {
    title: 'Before edit',
    scheduledFor: inHours(1),
    reminders: [{ minutesBefore: 15, channel: 'EMAIL' }],
  });
  const id = created.body.data.meeting.meetingId;
  await Meeting.updateOne({ meetingId: id }, { $set: { 'reminders.0.sentAt': new Date() } });

  const edited = await h.api(`/api/meetings/${id}/reschedule`, {
    method: 'POST',
    token,
    body: {
      title: 'After edit',
      scheduledFor: inHours(2),
      inviteeEmails: [guestEmail],
      sourceLanguage: 'en',
      targetLanguage: 'fr',
    },
  });
  assert.equal(edited.status, 200);
  const m = edited.body.data.meeting;
  assert.equal(m.title, 'After edit');
  assert.equal(m.targetLanguage, 'fr');
  assert.equal(m.inviteeCount, 1);
  assert.equal(m.reminders[0].sentAt, null, 'a new time makes the reminder due again');
});

test('an instant meeting can be given a time, but a live one cannot be cancelled', async () => {
  const { token } = await h.makeUser();
  const instant = await h.makeMeeting(token, 'Instant');
  assert.equal(instant.status, 'CREATED');

  const scheduled = await h.api(`/api/meetings/${instant.meetingId}/reschedule`, {
    method: 'POST',
    token,
    body: { scheduledFor: inHours(1) },
  });
  assert.equal(scheduled.body.data.meeting.status, 'SCHEDULED');

  const live = await h.makeMeeting(token, 'Live');
  await h.api(tokenPath(live.meetingId), { method: 'POST', token });
  const cancel = await h.api(`/api/meetings/${live.meetingId}/cancel`, { method: 'POST', token, body: {} });
  assert.equal(cancel.status, 409);
  assert.equal(cancel.body.code, 'MEETING_NOT_CANCELLABLE');
});

test('only the host can reschedule or cancel', async () => {
  const { token: hostToken } = await h.makeUser();
  const { token: otherToken } = await h.makeUser();
  const created = await create(hostToken, { scheduledFor: inHours(1) });
  const id = created.body.data.meeting.meetingId;

  const r = await h.api(`/api/meetings/${id}/reschedule`, {
    method: 'POST',
    token: otherToken,
    body: { scheduledFor: inHours(2) },
  });
  assert.equal(r.status, 403);
  const c = await h.api(`/api/meetings/${id}/cancel`, { method: 'POST', token: otherToken, body: {} });
  assert.equal(c.status, 403);
});

test('due reminders are claimed exactly once and later ones wait', async () => {
  const scheduler = require('../services/meetingScheduler');
  const { token } = await h.makeUser();
  const created = await create(token, {
    title: 'Remind me',
    scheduledFor: inHours(1),
    reminders: [
      { minutesBefore: 1440, channel: 'EMAIL' }, // already due
      { minutesBefore: 10, channel: 'IN_APP' }, // not yet
    ],
  });
  const id = created.body.data.meeting.meetingId;

  await scheduler.deliverDueReminders(new Date());
  const first = await Meeting.findOne({ meetingId: id }).lean();
  assert.ok(first.reminders[0].sentAt, 'the due reminder is marked sent');
  assert.equal(first.reminders[1].sentAt, null, 'the later reminder waits');

  await scheduler.deliverDueReminders(new Date());
  const second = await Meeting.findOne({ meetingId: id }).lean();
  assert.equal(String(second.reminders[0].sentAt), String(first.reminders[0].sentAt), 'not re-sent');
});

test('calendar attachments are valid iCalendar with folded lines', () => {
  const { buildIcs } = require('../services/meetingNotifications');
  const ics = buildIcs({
    meetingId: 'abc-defg-hij',
    title: 'A very long title, with commas; and semicolons '.repeat(3),
    scheduledFor: new Date('2026-12-01T10:00:00Z'),
    durationMinutes: 45,
    updatedAt: new Date(),
  });
  assert.match(ics, /^BEGIN:VCALENDAR\r\n/);
  assert.match(ics, /DTSTART:20261201T100000Z/);
  assert.match(ics, /DTEND:20261201T104500Z/);
  assert.match(ics, /UID:abc-defg-hij@intellimeet/);
  for (const line of ics.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, line);
});
