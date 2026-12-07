/**
 * Unit tests — services/meetingNotifications.js and services/meetingScheduler.js
 * SMTP is replaced by an in-memory outbox; the Meeting model is stubbed.
 */
const { config, stub, restoreAll, spy, query } = require('./_setup');
const { describe, test, afterEach, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

// Patch the email module BEFORE meetingNotifications destructures it.
const email = require('../../utils/email');
const outbox = [];
let failFor = new Set();
email.isEmailConfigured = () => true;
email.sendMail = async (msg) => {
  if (failFor.has(msg.to)) throw new Error('SMTP rejected');
  outbox.push(msg);
};

const notifications = require('../../services/meetingNotifications');
const scheduler = require('../../services/meetingScheduler');
const meetingService = require('../../services/meetingService');
const Meeting = require('../../models/Meeting');

beforeEach(() => {
  outbox.length = 0;
  failFor = new Set();
  stub(config, 'NODE_ENV', 'production'); // notifications are switched off under NODE_ENV=test
  stub(config, 'FRONTEND_URL', 'https://intellimeet.app');
  stub(console, 'warn', () => {});
  stub(console, 'log', () => {});
});
afterEach(restoreAll);

const sample = (extra = {}) => ({
  meetingId: 'abc-defg-hij',
  title: 'FYP Viva',
  scheduledFor: new Date('2030-03-15T09:00:00Z'),
  durationMinutes: 45,
  joinWindowMinutes: 10,
  timezone: 'Asia/Karachi',
  hostId: { fullName: 'Dr. Ayesha' },
  updatedAt: new Date('2030-03-01T00:00:00Z'),
  ...extra,
});
const people = [{ email: 'a@test.invalid' }, { email: 'b@test.invalid' }];

// ============================================================
describe('Meeting emails', () => {
  test('TC-NT-01 email is disabled under NODE_ENV=test so test runs never send mail', async () => {
    stub(config, 'NODE_ENV', 'test');
    assert.equal(notifications.isEnabled(), false);
    assert.deepEqual(await notifications.sendInvitations(sample(), people), { sent: 0, failed: 0 });
    assert.equal(outbox.length, 0);
  });

  test('TC-NT-02 an invitation goes to every invitee with subject, join link and .ics', async () => {
    const result = await notifications.sendInvitations(sample(), people);
    assert.deepEqual(result, { sent: 2, failed: 0 });
    const msg = outbox[0];
    assert.equal(msg.to, 'a@test.invalid');
    assert.match(msg.subject, /^Invitation: FYP Viva — /);
    assert.equal(msg.fromName, 'Dr. Ayesha via IntelliMeet');
    assert.match(msg.html, /https:\/\/intellimeet\.app\/meet\/abc-defg-hij/);
    assert.match(msg.text, /Meeting code: abc-defg-hij/);
    assert.match(msg.html, /join from 10 minutes before/);
    assert.equal(msg.icalEvent.method, 'REQUEST');
  });

  test('TC-NT-03 one failing address does not stop the others', async () => {
    failFor = new Set(['a@test.invalid']);
    const result = await notifications.sendInvitations(sample(), people);
    assert.deepEqual(result, { sent: 1, failed: 1 });
  });

  test('TC-NT-04 an empty recipient list sends nothing', async () => {
    assert.deepEqual(await notifications.sendInvitations(sample(), []), { sent: 0, failed: 0 });
  });

  test('TC-NT-05 a hostile meeting title is HTML-escaped in the email body', async () => {
    await notifications.sendInvitations(sample({ title: '<script>alert(1)</script>' }), people.slice(0, 1));
    assert.doesNotMatch(outbox[0].html, /<script>/);
    assert.match(outbox[0].html, /&lt;script&gt;/);
  });

  test('TC-NT-06 the time is shown in the meeting time zone', () => {
    assert.match(notifications.formatWhen(sample()), /14:00.*\(Asia\/Karachi\)/);
  });

  test('TC-NT-07 an invalid time zone falls back to UTC instead of crashing', () => {
    assert.match(notifications.formatWhen(sample({ timezone: 'Not/AZone' })), /\b9:00.*\(UTC\)/);
  });

  test('TC-NT-08 the reschedule email says the time was updated', async () => {
    await notifications.sendRescheduled(sample(), people.slice(0, 1));
    assert.match(outbox[0].subject, /^Updated: FYP Viva/);
    assert.match(outbox[0].html, /changed the time/);
  });

  test('TC-NT-09 the cancellation email has no join button, shows the reason and a CANCEL .ics', async () => {
    await notifications.sendCancelled(sample({ cancelledReason: 'Examiner ill' }), people.slice(0, 1));
    const msg = outbox[0];
    assert.match(msg.subject, /^Cancelled: FYP Viva/);
    assert.doesNotMatch(msg.html, /Join meeting/);
    assert.match(msg.html, /Reason: Examiner ill/);
    assert.equal(msg.icalEvent.method, 'CANCEL');
    assert.match(msg.icalEvent.content, /STATUS:CANCELLED/);
  });

  test('TC-NT-10 reminder subjects describe the lead time in words', async () => {
    const cases = [
      [0, 'now'],
      [10, 'in 10 minutes'],
      [60, 'in 1 hour'],
      [120, 'in 2 hours'],
      [1440, 'in 1 day'],
      [2880, 'in 2 days'],
    ];
    for (const [minutes, words] of cases) {
      outbox.length = 0;
      await notifications.sendReminder(sample(), people.slice(0, 1), minutes);
      assert.equal(outbox[0].subject, `Reminder: FYP Viva starts ${words}`, String(minutes));
    }
  });
});

// ============================================================
describe('Calendar (.ics) attachment', () => {
  test('TC-NT-11 contains a VEVENT with UTC start/end, summary and URL', () => {
    const ics = notifications.buildIcs(sample(), { hostName: 'Dr. Ayesha' });
    assert.match(ics, /^BEGIN:VCALENDAR\r\n/);
    assert.match(ics, /METHOD:REQUEST/);
    assert.match(ics, /UID:abc-defg-hij@intellimeet/);
    assert.match(ics, /DTSTART:20300315T090000Z/);
    assert.match(ics, /DTEND:20300315T094500Z/);
    assert.match(ics, /SUMMARY:FYP Viva/);
    assert.match(ics, /STATUS:CONFIRMED/);
    assert.match(ics, /END:VCALENDAR$/);
  });

  test('TC-NT-12 commas, semicolons and newlines in the title are escaped', () => {
    const ics = notifications.buildIcs(sample({ title: 'Plan; review, then\nship' }));
    assert.match(ics, /SUMMARY:Plan\\; review\\, then\\nship/);
  });

  test('TC-NT-13 no line is longer than 75 bytes (RFC 5545 folding)', () => {
    const ics = notifications.buildIcs(sample({ title: 'Long '.repeat(40) }));
    for (const line of ics.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, line);
  });
});

// ============================================================
describe('Reminder scheduler', () => {
  const MIN = 60 * 1000;
  const now = new Date('2030-03-15T08:50:00Z');

  function scheduled(reminders) {
    return {
      _id: new mongoose.Types.ObjectId(),
      ...sample(),
      status: 'SCHEDULED',
      reminders,
    };
  }

  test('TC-SC-01 a due EMAIL reminder is claimed and emailed to host and invitees', async () => {
    const m = scheduled([{ minutesBefore: 10, channel: 'EMAIL', sentAt: null }]);
    stub(Meeting, 'find', () => query([m]));
    const claims = stub(Meeting, 'updateOne', spy(async () => ({ modifiedCount: 1 })));
    stub(meetingService, 'notificationRecipients', async () => people);
    const send = stub(notifications, 'sendReminder', spy(async () => ({})));
    assert.equal(await scheduler.deliverDueReminders(now), 1);
    assert.deepEqual(claims.calls[0][1], { $set: { 'reminders.0.sentAt': now } });
    assert.equal(send.calls[0][2], 10);
  });

  test('TC-SC-02 a reminder that is not due yet is left alone', async () => {
    stub(Meeting, 'find', () => query([scheduled([{ minutesBefore: 5, channel: 'EMAIL', sentAt: null }])]));
    const claims = stub(Meeting, 'updateOne', spy(async () => ({ modifiedCount: 1 })));
    assert.equal(await scheduler.deliverDueReminders(now), 0);
    assert.equal(claims.calls.length, 0);
  });

  test('TC-SC-03 an IN_APP reminder is claimed but sends no email', async () => {
    stub(Meeting, 'find', () => query([scheduled([{ minutesBefore: 30, channel: 'IN_APP', sentAt: null }])]));
    const claims = stub(Meeting, 'updateOne', spy(async () => ({ modifiedCount: 1 })));
    const send = stub(notifications, 'sendReminder', spy(async () => ({})));
    assert.equal(await scheduler.deliverDueReminders(now), 0);
    assert.equal(claims.calls.length, 1);
    assert.equal(send.calls.length, 0);
  });

  test('TC-SC-04 a reminder another server already claimed is not sent twice', async () => {
    stub(Meeting, 'find', () => query([scheduled([{ minutesBefore: 10, channel: 'EMAIL', sentAt: null }])]));
    stub(Meeting, 'updateOne', async () => ({ modifiedCount: 0 }));
    const send = stub(notifications, 'sendReminder', spy(async () => ({})));
    await scheduler.deliverDueReminders(now);
    assert.equal(send.calls.length, 0);
  });

  test('TC-SC-05 several due reminders send ONE email using the closest lead time', async () => {
    const m = scheduled([
      { minutesBefore: 60, channel: 'EMAIL', sentAt: null },
      { minutesBefore: 30, channel: 'EMAIL', sentAt: null },
    ]);
    stub(Meeting, 'find', () => query([m]));
    stub(Meeting, 'updateOne', async () => ({ modifiedCount: 1 }));
    stub(meetingService, 'notificationRecipients', async () => people);
    const send = stub(notifications, 'sendReminder', spy(async () => ({})));
    await scheduler.deliverDueReminders(now);
    assert.equal(send.calls.length, 1);
    assert.equal(send.calls[0][2], 30);
  });

  test('TC-SC-06 the query only looks at SCHEDULED meetings with unsent reminders', async () => {
    let filter;
    stub(Meeting, 'find', (f) => {
      filter = f;
      return query([]);
    });
    await scheduler.deliverDueReminders(now);
    assert.equal(filter.status, 'SCHEDULED');
    assert.deepEqual(filter.reminders, { $elemMatch: { sentAt: null } });
    assert.equal(filter.scheduledFor.$gte.getTime(), now.getTime() - 5 * MIN);
  });

  test('TC-SC-07 each tick expires overdue meetings, then delivers reminders, and survives errors', async () => {
    const expire = stub(meetingService, 'expireOverdueMeetings', spy(async () => {
      throw new Error('db down');
    }));
    stub(console, 'error', () => {});
    await scheduler.tick();
    assert.equal(expire.calls.length, 1);
  });

  test('TC-SC-08 start() is idempotent and stop() clears the timer', async () => {
    stub(meetingService, 'expireOverdueMeetings', async () => 0);
    stub(Meeting, 'find', () => query([]));
    scheduler.start();
    scheduler.start();
    scheduler.stop();
    scheduler.stop();
  });
});
