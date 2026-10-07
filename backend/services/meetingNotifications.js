/**
 * ============================================================
 * Meeting Notifications
 * ============================================================
 * Email for scheduled meetings: invitations, reschedules,
 * cancellations and reminders. Each message carries an iCalendar
 * event so Gmail / Outlook / Apple Calendar can add or update it.
 *
 * Delivery is best effort and never blocks or fails the API call
 * that triggered it: a meeting is still created when SMTP is down.
 * Nothing is sent under NODE_ENV=test or without SMTP settings.
 * ============================================================
 */

const config = require('../config/environment');
const { sendMail, isEmailConfigured } = require('../utils/email');

const isEnabled = () => config.NODE_ENV !== 'test' && isEmailConfigured();

const meetingUrl = (meetingId) => `${config.FRONTEND_URL}/meet/${meetingId}`;

const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** "Tuesday, 14 October 2026, 3:00 PM (Asia/Karachi)" in the meeting's own zone */
const formatWhen = (meeting) => {
  const timeZone = meeting.timezone || 'UTC';
  const opts = { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' };
  try {
    return `${new Intl.DateTimeFormat('en-GB', { ...opts, timeZone }).format(meeting.scheduledFor)} (${timeZone})`;
  } catch {
    return `${new Intl.DateTimeFormat('en-GB', { ...opts, timeZone: 'UTC' }).format(meeting.scheduledFor)} (UTC)`;
  }
};

const formatLead = (minutes) => {
  if (minutes === 0) return 'now';
  if (minutes % 1440 === 0) return `in ${minutes / 1440} day${minutes === 1440 ? '' : 's'}`;
  if (minutes % 60 === 0) return `in ${minutes / 60} hour${minutes === 60 ? '' : 's'}`;
  return `in ${minutes} minutes`;
};

// ---- iCalendar ----------------------------------------------------------

const icsDate = (date) => new Date(date).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const icsText = (value) => String(value ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');

/** RFC 5545 lines are at most 75 octets; longer ones continue with a space. */
const fold = (line) => {
  const out = [];
  let rest = line;
  while (Buffer.byteLength(rest) > 75) {
    let cut = 75;
    while (Buffer.byteLength(rest.slice(0, cut)) > 75) cut -= 1;
    out.push(rest.slice(0, cut));
    rest = ` ${rest.slice(cut)}`;
  }
  out.push(rest);
  return out.join('\r\n');
};

/**
 * One VEVENT per meeting, identified by a stable UID so later messages
 * update or cancel the same calendar entry. SEQUENCE must grow with each
 * change; the document's updatedAt (in minutes) does that.
 */
const buildIcs = (meeting, { method = 'REQUEST', hostName = 'IntelliMeet' } = {}) => {
  const start = new Date(meeting.scheduledFor);
  const end = new Date(start.getTime() + (meeting.durationMinutes || 60) * 60 * 1000);
  const url = meetingUrl(meeting.meetingId);
  const sequence = Math.floor(new Date(meeting.updatedAt || Date.now()).getTime() / 60000) - 29000000;
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//IntelliMeet//Meetings//EN',
    'CALSCALE:GREGORIAN',
    `METHOD:${method}`,
    'BEGIN:VEVENT',
    `UID:${meeting.meetingId}@intellimeet`,
    `SEQUENCE:${Math.max(0, sequence)}`,
    `DTSTAMP:${icsDate(new Date())}`,
    `DTSTART:${icsDate(start)}`,
    `DTEND:${icsDate(end)}`,
    `SUMMARY:${icsText(meeting.title)}`,
    `DESCRIPTION:${icsText(`Join the IntelliMeet meeting: ${url}\nMeeting code: ${meeting.meetingId}`)}`,
    `LOCATION:${icsText(url)}`,
    `URL:${url}`,
    `ORGANIZER;CN=${icsText(hostName)}:mailto:${process.env.SMTP_USER}`,
    `STATUS:${method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED'}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return lines.map(fold).join('\r\n');
};

// ---- Message layout ------------------------------------------------------

const layout = ({ heading, intro, meeting, showJoin = true, note = '' }) => {
  const url = meetingUrl(meeting.meetingId);
  const rows = [
    ['When', escapeHtml(formatWhen(meeting))],
    ['Duration', `${meeting.durationMinutes || 60} minutes`],
    ['Meeting code', `<span style="font-family:monospace">${escapeHtml(meeting.meetingId)}</span>`],
  ]
    .map(
      ([label, value]) =>
        `<tr><td style="padding:4px 12px 4px 0;color:#64748b;font-size:14px;white-space:nowrap">${label}</td><td style="padding:4px 0;color:#0f172a;font-size:14px">${value}</td></tr>`
    )
    .join('');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
<table width="100%" cellspacing="0" cellpadding="0" style="background:#f8fafc;padding:32px 15px"><tr><td align="center">
<table width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px"><tr><td style="padding:24px">
<h2 style="margin:0 0 8px;font-size:20px;color:#3b82f6">${escapeHtml(heading)}</h2>
<p style="margin:0 0 16px;font-size:15px;line-height:22px;color:#1e293b">${intro}</p>
<p style="margin:0 0 12px;font-size:17px;font-weight:600;color:#0f172a">${escapeHtml(meeting.title)}</p>
<table cellspacing="0" cellpadding="0" style="margin-bottom:20px">${rows}</table>
${showJoin ? `<div style="margin:24px 0"><a href="${url}" style="background:#3b82f6;color:#ffffff;padding:12px 24px;text-decoration:none;border-radius:6px;font-weight:600;font-size:15px;display:inline-block">Join meeting</a></div>
<p style="margin:0 0 12px;font-size:13px;color:#64748b;word-break:break-all">Or open: <a href="${url}" style="color:#3b82f6">${url}</a></p>` : ''}
${note ? `<p style="margin:0;font-size:13px;line-height:20px;color:#64748b">${note}</p>` : ''}
</td></tr></table></td></tr></table></body></html>`;
};

const plainText = ({ heading, intro, meeting, showJoin = true }) =>
  [
    heading,
    '',
    intro.replace(/<[^>]+>/g, ''),
    '',
    meeting.title,
    `When: ${formatWhen(meeting)}`,
    `Duration: ${meeting.durationMinutes || 60} minutes`,
    `Meeting code: ${meeting.meetingId}`,
    showJoin ? `Join: ${meetingUrl(meeting.meetingId)}` : '',
  ].join('\n');

/** Send one message per recipient so nobody sees anyone else's address. */
const deliver = async (recipients, build) => {
  if (!isEnabled() || !recipients.length) return { sent: 0, failed: 0 };
  let sent = 0;
  let failed = 0;
  for (const recipient of recipients) {
    try {
      await sendMail({ to: recipient.email, ...build(recipient) });
      sent += 1;
    } catch (err) {
      failed += 1;
      console.warn(`[MeetingMail] could not email ${recipient.email}:`, err.message);
    }
  }
  return { sent, failed };
};

const hostNameOf = (meeting) => meeting.hostId?.fullName || 'Your host';

// ---- Public API ----------------------------------------------------------

/** New invitations (on create, or people added while editing). */
const sendInvitations = (meeting, invitees) => {
  const host = hostNameOf(meeting);
  const content = {
    heading: "You're invited to a meeting",
    intro: `<strong>${escapeHtml(host)}</strong> invited you to a meeting on IntelliMeet.`,
    meeting,
    note: `You can join from ${meeting.joinWindowMinutes ?? 15} minutes before the start time. Sign in or create an IntelliMeet account with this email address.`,
  };
  return deliver(invitees, () => ({
    fromName: `${host} via IntelliMeet`,
    subject: `Invitation: ${meeting.title} — ${formatWhen(meeting)}`,
    html: layout(content),
    text: plainText(content),
    icalEvent: { method: 'REQUEST', filename: 'invite.ics', content: buildIcs(meeting, { hostName: host }) },
  }));
};

/** Time or duration changed. */
const sendRescheduled = (meeting, recipients) => {
  const host = hostNameOf(meeting);
  const content = {
    heading: 'Meeting time updated',
    intro: `<strong>${escapeHtml(host)}</strong> changed the time of this meeting. The new details are below.`,
    meeting,
  };
  return deliver(recipients, () => ({
    fromName: `${host} via IntelliMeet`,
    subject: `Updated: ${meeting.title} — ${formatWhen(meeting)}`,
    html: layout(content),
    text: plainText(content),
    icalEvent: { method: 'REQUEST', filename: 'invite.ics', content: buildIcs(meeting, { hostName: host }) },
  }));
};

const sendCancelled = (meeting, recipients) => {
  const host = hostNameOf(meeting);
  const reason = meeting.cancelledReason ? `Reason: ${escapeHtml(meeting.cancelledReason)}` : '';
  const content = {
    heading: 'Meeting cancelled',
    intro: `<strong>${escapeHtml(host)}</strong> cancelled this meeting.`,
    meeting,
    showJoin: false,
    note: reason,
  };
  return deliver(recipients, () => ({
    fromName: `${host} via IntelliMeet`,
    subject: `Cancelled: ${meeting.title} — ${formatWhen(meeting)}`,
    html: layout(content),
    text: plainText(content),
    icalEvent: { method: 'CANCEL', filename: 'cancel.ics', content: buildIcs(meeting, { method: 'CANCEL', hostName: host }) },
  }));
};

const sendReminder = (meeting, recipients, minutesBefore) => {
  const lead = formatLead(minutesBefore);
  const content = {
    heading: minutesBefore === 0 ? 'Your meeting is starting' : `Your meeting starts ${lead}`,
    intro: 'This is a reminder for your upcoming IntelliMeet meeting.',
    meeting,
  };
  return deliver(recipients, () => ({
    subject: `Reminder: ${meeting.title} starts ${lead}`,
    html: layout(content),
    text: plainText(content),
  }));
};

module.exports = {
  isEnabled,
  sendInvitations,
  sendRescheduled,
  sendCancelled,
  sendReminder,
  buildIcs,
  formatWhen,
};
