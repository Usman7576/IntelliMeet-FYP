/**
 * ============================================================
 * Meeting Scheduler
 * ============================================================
 * A once-a-minute background job, started by server.js:
 *  - closes scheduled meetings whose window passed unused
 *  - delivers due reminders (EMAIL; IN_APP ones are shown by the
 *    dashboard itself, so they are only marked as delivered)
 *
 * Each reminder is claimed with a conditional update before it is
 * sent, so running several server instances never double-sends.
 * ============================================================
 */

const Meeting = require('../models/Meeting');
const meetingService = require('./meetingService');
const notifications = require('./meetingNotifications');
const minutesService = require('./minutesService');
const transcriptService = require('./transcriptService');

const TICK_MS = 60 * 1000;
const MINUTE = 60 * 1000;
/** A start-time reminder can fire up to this long after the start. */
const LATE_GRACE_MS = 5 * MINUTE;
const MAX_LEAD_MS = 10080 * MINUTE;

let timer = null;
let running = false;

const deliverDueReminders = async (now = new Date()) => {
  const meetings = await Meeting.find({
    status: 'SCHEDULED',
    scheduledFor: { $gte: new Date(now.getTime() - LATE_GRACE_MS), $lte: new Date(now.getTime() + MAX_LEAD_MS) },
    reminders: { $elemMatch: { sentAt: null } },
  }).populate('hostId', 'fullName');

  let sent = 0;
  for (const meeting of meetings) {
    const start = new Date(meeting.scheduledFor).getTime();
    const due = (meeting.reminders || [])
      .map((reminder, index) => ({ reminder, index }))
      .filter(({ reminder }) => !reminder.sentAt && start - reminder.minutesBefore * MINUTE <= now.getTime());
    if (!due.length) continue;

    // Claim every due reminder; a meeting created at short notice can have
    // several due at once, and only the closest one per channel is worth sending.
    const claimed = [];
    for (const { reminder, index } of due) {
      const result = await Meeting.updateOne(
        { _id: meeting._id, scheduledFor: meeting.scheduledFor, [`reminders.${index}.sentAt`]: null },
        { $set: { [`reminders.${index}.sentAt`]: now } }
      );
      if (result.modifiedCount) claimed.push(reminder);
    }

    const emailReminders = claimed.filter((r) => r.channel === 'EMAIL');
    if (!emailReminders.length) continue;
    const closest = Math.min(...emailReminders.map((r) => r.minutesBefore));
    const recipients = await meetingService.notificationRecipients(meeting);
    await notifications.sendReminder(meeting, recipients, closest);
    sent += 1;
  }
  return sent;
};

const tick = async () => {
  if (running) return; // a slow tick must not overlap the next one
  running = true;
  try {
    const now = new Date();
    const expired = await meetingService.expireOverdueMeetings(now);
    if (expired) console.log(`[Scheduler] closed ${expired} expired scheduled meeting(s)`);
    await deliverDueReminders(now);
    try {
      const recoveredTranscripts = await transcriptService.recoverMissing(now);
      if (recoveredTranscripts) {
        console.log(`[Scheduler] rebuilt missing transcripts for ${recoveredTranscripts} meeting(s)`);
      }
    } catch (err) {
      console.error('[Scheduler] transcript recovery failed:', err.message);
    }
    // Missing/stale minutes and setup failures are retried after recovery or configuration changes.
    const recovered = await minutesService.recoverMissing(now);
    if (recovered) console.log(`[Scheduler] recovered minutes for ${recovered} meeting(s)`);
  } catch (err) {
    console.error('[Scheduler] tick failed:', err.message);
  } finally {
    running = false;
  }
};

const start = () => {
  if (timer) return;
  timer = setInterval(tick, TICK_MS);
  timer.unref();
  tick();
  console.log('[Scheduler] meeting reminders and expiry running every minute');
};

const stop = () => {
  if (timer) clearInterval(timer);
  timer = null;
};

module.exports = { start, stop, tick, deliverDueReminders };
