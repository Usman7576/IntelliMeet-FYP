/**
 * Integration tests — transcripts and minutes through the real Express app
 * and database: the agent's internal API, attendee-only access, ending the
 * meeting and (re)generating minutes. LiveKit and the AI provider are stubbed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

const config = require('../config/environment');
const providers = require('../services/minutes');
const Meeting = require('../models/Meeting');
const Transcript = require('../models/Transcript');
const TranscriptSegment = require('../models/TranscriptSegment');
const MeetingMinutes = require('../models/MeetingMinutes');

const SECRET = 'integration-test-agent-secret-0123456789';
let lk;
const restorers = [];
const meetingIds = [];

test.before(async () => {
  lk = h.stubLiveKit();
  const saved = { secret: config.AGENT_INTERNAL_SECRET, current: providers.current };
  config.AGENT_INTERNAL_SECRET = SECRET;
  providers.current = () => ({
    name: 'fake',
    model: () => 'test',
    isConfigured: () => true,
    generate: async ({ lines }) => ({
      summary: `Discussed ${lines.length} points.`,
      keyPoints: ['Release date'],
      decisions: ['Release on Friday'],
      actionItems: [{ task: 'Prepare the build', owner: 'Guest', dueDate: 'Thursday' }],
      openQuestions: [],
    }),
  });
  restorers.push(() => {
    config.AGENT_INTERNAL_SECRET = saved.secret;
    providers.current = saved.current;
  });
  await h.startServer();
});

test.after(async () => {
  const ids = (await Meeting.find({ meetingId: { $in: meetingIds } }).select('_id')).map((m) => m._id);
  await TranscriptSegment.deleteMany({ meeting: { $in: ids } });
  await Transcript.deleteMany({ meeting: { $in: ids } });
  await MeetingMinutes.deleteMany({ meeting: { $in: ids } });
  await h.cleanupFixtures();
  await h.stopServer();
  lk.restore();
  restorers.forEach((r) => r());
});

const agent = (path, body) =>
  h.api(`/api/internal${path}`, { method: body ? 'POST' : 'GET', body, headers: { Authorization: `Bearer ${SECRET}` } });

const sentence = (n, speakerId, speakerName, text) => ({
  clientId: `it:${n}`,
  speakerId: String(speakerId),
  speakerName,
  sourceLanguage: 'en',
  originalText: text,
  language: 'en',
  text,
  startedAt: new Date(Date.now() + n * 1000).toISOString(),
  endedAt: new Date(Date.now() + n * 1000 + 800).toISOString(),
});

test('a transcribed meeting stores sentences, shows them only to attendees, and gets minutes', async () => {
  const { token: hostToken } = await h.makeUser();
  const { token: guestToken, user: guest } = await h.makeUser();
  const { token: strangerToken } = await h.makeUser();

  const created = await h.api('/api/meetings', {
    method: 'POST',
    token: hostToken,
    body: { title: 'Release planning', transcriptEnabled: true, transcriptLanguage: 'en' },
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.body.data.meeting.transcript, { enabled: true, language: 'en' });
  const id = created.body.data.meeting.meetingId;
  meetingIds.push(id);

  // The guest joins, which makes the meeting ACTIVE and the guest an attendee.
  assert.equal((await h.api(`/api/meetings/${id}/token`, { method: 'POST', token: guestToken })).status, 200);

  // The agent reads the settings and saves sentences.
  const cfg = await agent(`/meetings/${id}`);
  assert.equal(cfg.status, 200);
  assert.deepEqual(cfg.body.data.transcript, { enabled: true, language: 'en' });
  const wrong = await h.api(`/api/internal/meetings/${id}`, { headers: { Authorization: 'Bearer not-the-secret' } });
  assert.equal(wrong.status, 401);

  const batch = [
    sentence(1, guest._id, 'Guest', 'Let us release on Friday.'),
    sentence(2, guest._id, 'Guest', 'I will prepare the build by Thursday.'),
    sentence(3, 'translator', 'AI Translator', 'This must be rejected.'),
  ];
  const saved = await agent(`/meetings/${id}/transcript`, { segments: batch });
  assert.equal(saved.status, 201);
  assert.deepEqual(saved.body.data, { received: 3, rejected: 1, stored: 2 });
  const again = await agent(`/meetings/${id}/transcript`, { segments: batch.slice(0, 2) });
  assert.equal(again.body.data.stored, 0, 'a retried upload stores nothing twice');

  // Attendees can read it; others cannot.
  const forGuest = await h.api(`/api/meetings/${id}/transcript`, { token: guestToken });
  assert.equal(forGuest.status, 200);
  assert.deepEqual(forGuest.body.data.segments.map((s) => s.text), [
    'Let us release on Friday.',
    'I will prepare the build by Thursday.',
  ]);
  assert.equal((await h.api(`/api/meetings/${id}/transcript`, { token: hostToken })).status, 200);
  const stranger = await h.api(`/api/meetings/${id}/transcript`, { token: strangerToken });
  assert.equal(stranger.status, 403);
  assert.equal(stranger.body.code, 'NOT_ATTENDEE');

  // Minutes are written after the meeting ends.
  const early = await h.api(`/api/meetings/${id}/minutes/regenerate`, { method: 'POST', token: hostToken });
  assert.equal(early.body.code, 'MEETING_NOT_ENDED');
  assert.equal((await h.api(`/api/meetings/${id}/end`, { method: 'POST', token: hostToken })).status, 200);

  const notHost = await h.api(`/api/meetings/${id}/minutes/regenerate`, { method: 'POST', token: guestToken });
  assert.equal(notHost.status, 403);
  const regen = await h.api(`/api/meetings/${id}/minutes/regenerate`, { method: 'POST', token: hostToken });
  assert.equal(regen.status, 202);

  let minutes;
  for (let i = 0; i < 40; i += 1) {
    minutes = (await h.api(`/api/meetings/${id}/minutes`, { token: guestToken })).body.data.minutes;
    if (minutes.status === 'READY' || minutes.status === 'FAILED') break;
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.equal(minutes.status, 'READY');
  assert.equal(minutes.summary, 'Discussed 2 points.');
  assert.deepEqual(minutes.decisions, ['Release on Friday']);
  assert.equal(minutes.generatedBy, 'fake:test');
  assert.equal(minutes.segmentCount, 2);
  const meeting = await Meeting.findOne({ meetingId: id });
  const transcript = await Transcript.findOne({ meeting: meeting._id });
  assert.equal(transcript.segmentCount, 2);
  assert.match(transcript.text, /Guest: Let us release on Friday\./);
});

test('a meeting without transcription refuses sentences and has no transcript', async () => {
  const { token } = await h.makeUser();
  const created = await h.api('/api/meetings', { method: 'POST', token, body: { title: 'Plain meeting' } });
  const id = created.body.data.meeting.meetingId;
  meetingIds.push(id);
  assert.deepEqual(created.body.data.meeting.transcript, { enabled: false, language: null });
  await h.api(`/api/meetings/${id}/token`, { method: 'POST', token });

  const refused = await agent(`/meetings/${id}/transcript`, { segments: [sentence(1, 'u', 'U', 'Hello')] });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'TRANSCRIPT_NOT_ACCEPTING');
  const none = await h.api(`/api/meetings/${id}/transcript`, { token });
  assert.equal(none.status, 404);
  assert.equal(none.body.code, 'TRANSCRIPT_NOT_ENABLED');
});

test('the host can switch transcription on before the meeting, and it is validated', async () => {
  const { token } = await h.makeUser();
  const id = (await h.api('/api/meetings', { method: 'POST', token, body: { title: 'Later' } })).body.data.meeting.meetingId;
  meetingIds.push(id);
  const bad = await h.api(`/api/meetings/${id}`, { method: 'PATCH', token, body: { transcriptLanguage: 'xx' } });
  assert.equal(bad.status, 422);
  const on = await h.api(`/api/meetings/${id}`, { method: 'PATCH', token, body: { transcriptEnabled: true, transcriptLanguage: 'ur' } });
  assert.equal(on.status, 200);
  assert.deepEqual(on.body.data.meeting.transcript, { enabled: true, language: 'ur' });
});
