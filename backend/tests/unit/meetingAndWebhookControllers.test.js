/**
 * Unit tests — controllers/meetingController.js, controllers/aiController.js,
 * controllers/livekitWebhookController.js
 * Services are stubbed so each controller's own decisions are tested in isolation.
 */
const { stub, restoreAll, spy, query, invoke, config } = require('./_setup');
const { describe, test, afterEach, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const meetingService = require('../../services/meetingService');
const notifications = require('../../services/meetingNotifications');
const livekitService = require('../../services/livekitService');
const translationService = require('../../services/translationService');
const Meeting = require('../../models/Meeting');
const User = require('../../models/User');
const ctrl = require('../../controllers/meetingController');
const ai = require('../../controllers/aiController');
const { handleWebhook } = require('../../controllers/livekitWebhookController');

beforeEach(() => {
  stub(console, 'warn', () => {});
  stub(console, 'log', () => {});
  stub(console, 'error', () => {});
  stub(config, 'FRONTEND_URL', 'https://intellimeet.app');
});
afterEach(restoreAll);

const hostId = new mongoose.Types.ObjectId();
const guestId = new mongoose.Types.ObjectId();
const host = { _id: hostId, fullName: 'Host', email: 'host@test.invalid' };
const guest = { _id: guestId, fullName: 'Guest', email: 'guest@test.invalid' };

function meeting(fields = {}) {
  const m = new Meeting({ meetingId: 'abc-defg-hij', roomName: 'abc-defg-hij', hostId, ...fields });
  m.save = spy(async () => m);
  m.populate = async () => m;
  return m;
}
const appWith = (realtime) => ({ get: (k) => (k === 'realtime' ? realtime : undefined) });

// ============================================================
describe('Meeting controller', () => {
  test('TC-MC-01 create returns 201 with the meeting and its share link', async () => {
    stub(meetingService, 'createMeeting', async () => meeting({ title: 'Sync' }));
    const { res } = await invoke(ctrl.createMeeting, { user: host, body: { title: 'Sync' } });
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.data.meeting.url, 'https://intellimeet.app/meet/abc-defg-hij');
    assert.equal(res.body.data.meeting.isHost, true);
  });

  test('TC-MC-02 invitations are emailed only for a scheduled meeting that has invitees', async () => {
    const send = stub(notifications, 'sendInvitations', spy(async () => ({})));
    stub(meetingService, 'createMeeting', async () => meeting());
    await invoke(ctrl.createMeeting, { user: host });
    assert.equal(send.calls.length, 0);
    stub(meetingService, 'createMeeting', async () =>
      meeting({ scheduledFor: new Date(Date.now() + 3600e3), invitees: [{ email: 'a@test.invalid' }] })
    );
    await invoke(ctrl.createMeeting, { user: host });
    assert.equal(send.calls.length, 1);
  });

  test('TC-MC-03 an email failure never fails meeting creation', async () => {
    stub(notifications, 'sendInvitations', async () => {
      throw new Error('SMTP down');
    });
    stub(meetingService, 'createMeeting', async () =>
      meeting({ scheduledFor: new Date(Date.now() + 3600e3), invitees: [{ email: 'a@test.invalid' }] })
    );
    const { res } = await invoke(ctrl.createMeeting, { user: host });
    assert.equal(res.statusCode, 201);
  });

  test('TC-MC-04 get meeting returns the public view; a banned user is told they were removed', async () => {
    const { res } = await invoke(ctrl.getMeeting, { user: guest, meeting: meeting() });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.meeting.isHost, false);
    const banned = await invoke(ctrl.getMeeting, { user: guest, meeting: meeting({ bannedUserIds: [guestId] }) });
    assert.equal(banned.err.code, 'PARTICIPANT_BANNED');
  });

  test('TC-MC-05 the host can rename and lock the meeting', async () => {
    const m = meeting();
    await invoke(ctrl.updateMeeting, { user: host, meeting: m, body: { title: 'Renamed', locked: true } });
    assert.equal(m.title, 'Renamed');
    assert.equal(m.settings.locked, true);
  });

  test('TC-MC-06 issuing a token: host gets role HOST, guest gets PARTICIPANT', async () => {
    stub(livekitService, 'isConfigured', () => true);
    stub(livekitService, 'ensureRoom', async () => ({}));
    const create = stub(livekitService, 'createParticipantToken', spy(async () => 'lk-token'));
    stub(meetingService, 'recordJoin', async (m) => m);
    const h = await invoke(ctrl.issueToken, { user: host, meeting: meeting() });
    const g = await invoke(ctrl.issueToken, { user: guest, meeting: meeting() });
    assert.equal(h.res.body.data.role, 'HOST');
    assert.equal(g.res.body.data.role, 'PARTICIPANT');
    assert.equal(g.res.body.data.identity, String(guestId));
    assert.equal(g.res.body.data.expiresIn, 180);
    assert.equal(create.calls[1][0].name, 'Guest');
  });

  test('TC-MC-07 issuing a token when LiveKit is not configured gives 503', async () => {
    stub(livekitService, 'isConfigured', () => false);
    const { err } = await invoke(ctrl.issueToken, { user: host, meeting: meeting() });
    assert.equal(err.code, 'LIVEKIT_NOT_CONFIGURED');
  });

  test('TC-MC-08 no token is minted for an ended meeting', async () => {
    stub(livekitService, 'isConfigured', () => true);
    const create = stub(livekitService, 'createParticipantToken', spy(async () => 't'));
    const { err } = await invoke(ctrl.issueToken, { user: host, meeting: meeting({ status: 'ENDED' }) });
    assert.equal(err.code, 'MEETING_ENDED');
    assert.equal(create.calls.length, 0);
  });

  test('TC-MC-09 ending a meeting deletes the LiveKit room and tells mesh clients', async () => {
    stub(livekitService, 'isConfigured', () => true);
    const del = stub(livekitService, 'deleteRoom', spy(async () => {}));
    stub(meetingService, 'endMeeting', async (m) => {
      m.status = 'ENDED';
      return m;
    });
    const endRoom = spy();
    const { res } = await invoke(ctrl.endMeeting, { user: host, meeting: meeting(), app: appWith({ endRoom }) });
    assert.equal(res.body.message, 'Meeting ended');
    assert.deepEqual(del.calls[0], ['abc-defg-hij']);
    assert.deepEqual(endRoom.calls[0], ['abc-defg-hij', String(hostId)]);
  });

  test('TC-MC-10 ending an already-ended meeting succeeds without touching LiveKit', async () => {
    const del = stub(livekitService, 'deleteRoom', spy(async () => {}));
    const { res } = await invoke(ctrl.endMeeting, { user: host, meeting: meeting({ status: 'ENDED' }) });
    assert.equal(res.body.message, 'Meeting already ended');
    assert.equal(del.calls.length, 0);
  });

  test('TC-MC-11 the host cannot remove themselves', async () => {
    const { err } = await invoke(ctrl.removeParticipant, {
      user: host,
      meeting: meeting(),
      params: { identity: String(hostId) },
    });
    assert.equal(err.code, 'CANNOT_REMOVE_SELF');
  });

  test('TC-MC-12 remove with ban=true records the ban, then disconnects', async () => {
    stub(livekitService, 'isConfigured', () => true);
    const order = [];
    stub(meetingService, 'banUser', async () => order.push('ban'));
    stub(livekitService, 'removeParticipant', async () => order.push('kick'));
    const { res } = await invoke(ctrl.removeParticipant, {
      user: host,
      meeting: meeting(),
      params: { identity: String(guestId) },
      query: { ban: 'true' },
    });
    assert.deepEqual(order, ['ban', 'kick']);
    assert.deepEqual(res.body.data, { removed: true, banned: true, disconnected: true });
  });

  test('TC-MC-13 a ban still holds if LiveKit cannot disconnect the person', async () => {
    stub(livekitService, 'isConfigured', () => true);
    const ban = stub(meetingService, 'banUser', spy(async () => {}));
    stub(livekitService, 'removeParticipant', async () => {
      throw new Error('LiveKit down');
    });
    const { res } = await invoke(ctrl.removeParticipant, {
      user: host,
      meeting: meeting(),
      params: { identity: String(guestId) },
      query: { ban: '1' },
    });
    assert.equal(ban.calls.length, 1);
    assert.equal(res.body.data.disconnected, false);
    assert.match(res.body.message, /blocked/);
  });

  test('TC-MC-14 without a ban, a LiveKit failure is reported as an error', async () => {
    stub(livekitService, 'isConfigured', () => true);
    stub(livekitService, 'removeParticipant', async () => {
      throw new Error('LiveKit down');
    });
    const { err } = await invoke(ctrl.removeParticipant, {
      user: host,
      meeting: meeting(),
      params: { identity: String(guestId) },
    });
    assert.match(err.message, /LiveKit down/);
  });

  test('TC-MC-15 remove also kicks the person from the peer-to-peer mesh', async () => {
    stub(livekitService, 'isConfigured', () => false);
    const kick = spy();
    await invoke(ctrl.removeParticipant, {
      user: host,
      meeting: meeting(),
      params: { identity: String(guestId) },
      app: appWith({ removeParticipant: kick }),
    });
    assert.deepEqual(kick.calls[0], ['abc-defg-hij', String(guestId), false]);
  });

  test('TC-MC-16 mute uses LiveKit; source defaults to microphone', async () => {
    stub(livekitService, 'isConfigured', () => true);
    const mute = stub(livekitService, 'muteTrack', spy(async () => {}));
    const { res } = await invoke(ctrl.muteParticipant, { user: host, meeting: meeting(), params: { identity: 'u' } });
    assert.deepEqual(mute.calls[0], ['abc-defg-hij', 'u', 'microphone']);
    assert.deepEqual(res.body.data, { muted: true, source: 'microphone' });
  });

  test('TC-MC-17 without LiveKit, mute/camera-off goes to the mesh as force-media', async () => {
    stub(livekitService, 'isConfigured', () => false);
    const force = spy();
    await invoke(ctrl.muteParticipant, {
      user: host,
      meeting: meeting(),
      params: { identity: 'u' },
      body: { source: 'camera' },
      app: appWith({ forceMedia: force }),
    });
    assert.deepEqual(force.calls[0], ['abc-defg-hij', 'u', 'video-off']);
  });

  test('TC-MC-18 mute with neither LiveKit nor mesh available gives 503', async () => {
    stub(livekitService, 'isConfigured', () => false);
    const { err } = await invoke(ctrl.muteParticipant, { user: host, meeting: meeting(), params: { identity: 'u' } });
    assert.equal(err.statusCode, 503);
  });

  test('TC-MC-19 cancelling emails invitees once, and never on a repeat cancel', async () => {
    const send = stub(notifications, 'sendCancelled', spy(async () => ({})));
    stub(meetingService, 'notificationRecipients', async () => [{ email: 'a@test.invalid' }]);
    const scheduled = meeting({
      status: 'SCHEDULED',
      scheduledFor: new Date(Date.now() + 3600e3),
      invitees: [{ email: 'a@test.invalid' }],
    });
    stub(meetingService, 'cancelMeeting', async (m) => {
      m.status = 'CANCELLED';
      return m;
    });
    await invoke(ctrl.cancelMeeting, { user: host, meeting: scheduled });
    await new Promise((r) => setImmediate(r));
    assert.equal(send.calls.length, 1);
    await invoke(ctrl.cancelMeeting, { user: host, meeting: scheduled });
    await new Promise((r) => setImmediate(r));
    assert.equal(send.calls.length, 1);
  });

  test('TC-MC-20 rescheduling invites new guests and tells existing ones about the new time', async () => {
    const m = meeting({ status: 'SCHEDULED', scheduledFor: new Date(Date.now() + 3600e3) });
    stub(meetingService, 'rescheduleMeeting', async () => ({
      meeting: m,
      timeChanged: true,
      addedInvitees: [{ email: 'new@test.invalid' }],
    }));
    stub(meetingService, 'notificationRecipients', async () => [
      { email: 'old@test.invalid' },
      { email: 'new@test.invalid' },
    ]);
    const invite = stub(notifications, 'sendInvitations', spy(async () => ({})));
    const moved = stub(notifications, 'sendRescheduled', spy(async () => ({})));
    const { res } = await invoke(ctrl.rescheduleMeeting, { user: host, meeting: m, body: {} });
    await new Promise((r) => setImmediate(r));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(invite.calls[0][1], [{ email: 'new@test.invalid' }]);
    assert.deepEqual(moved.calls[0][1], [{ email: 'old@test.invalid' }], 'new guest is not emailed twice');
  });

  test('TC-MC-21 listing returns each meeting with its join url', async () => {
    stub(meetingService, 'listForUser', async () => [meeting()]);
    const { res } = await invoke(ctrl.listMyMeetings, { user: host, query: {} });
    assert.equal(res.body.data.meetings.length, 1);
    assert.match(res.body.data.meetings[0].url, /\/meet\/abc-defg-hij$/);
  });
});

// ============================================================
describe('AI controller', () => {
  test('TC-AI-01 config reports what is enabled and the language list, without secrets', async () => {
    stub(config, 'AWS_REGION', 'ap-southeast-2');
    stub(config, 'LIVEKIT_URL', 'wss://example.livekit.cloud');
    stub(config, 'AGENT_AUTOSTART', true);
    stub(translationService, 'isConfigured', () => false);
    stub(translationService, 'getSupportedLanguages', async () => [
      {
        code: 'en', label: 'English', rtl: false, transcriptionSupported: true,
        speechSynthesisSupported: true, targetSupported: true,
      },
      {
        code: 'ur', label: 'Urdu', rtl: true, transcriptionSupported: false,
        speechSynthesisSupported: false, targetSupported: true,
      },
      ...Array.from({ length: 6 }, (_, index) => ({
        code: `x${index}`, label: `Language ${index}`, rtl: false,
        transcriptionSupported: false, speechSynthesisSupported: false, targetSupported: true,
      })),
      {
        code: 'pt-PT', label: 'Portuguese', rtl: false, transcriptionSupported: false,
        speechSynthesisSupported: false, targetSupported: true,
      },
    ]);
    const { res } = await invoke(ai.getAiConfig);
    assert.equal(res.body.data.speechEnabled, true);
    assert.equal(res.body.data.translationEnabled, false);
    assert.equal(res.body.data.languages.length, 9);
    assert.deepEqual(Object.keys(res.body.data.languages[0]).sort(), [
      'code', 'label', 'rtl', 'speechSynthesisSupported', 'transcriptionSupported', 'translationSupported',
    ]);
    assert.equal(res.body.data.languages.find((language) => language.code === 'ur').transcriptionSupported, false);
    assert.equal(res.body.data.languages.find((language) => language.code === 'pt-PT').translationSupported, true);
  });

  test('TC-AI-02 translate returns the translated text and never logs the meeting content', async () => {
    stub(translationService, 'translateText', async () => 'ہیلو');
    const logs = [];
    stub(console, 'log', (...a) => logs.push(a.join(' ')));
    const { res } = await invoke(ai.translate, {
      body: { text: 'Secret plan', sourceLanguage: 'en', targetLanguage: 'ur' },
    });
    assert.equal(res.body.data.translatedText, 'ہیلو');
    assert.doesNotMatch(logs.join('\n'), /Secret plan/);
  });

  test('TC-AI-03 service errors are forwarded to the error handler', async () => {
    stub(translationService, 'translateText', async () => {
      throw Object.assign(new Error('x'), { code: 'TRANSLATION_UNAVAILABLE' });
    });
    const { err } = await invoke(ai.translate, { body: { text: 'a', sourceLanguage: 'en', targetLanguage: 'ur' } });
    assert.equal(err.code, 'TRANSLATION_UNAVAILABLE');
  });
});

// ============================================================
describe('LiveKit webhook controller', () => {
  const receives = (event) =>
    stub(livekitService, 'webhookReceiver', () => ({ receive: async () => event }));
  const call = () =>
    invoke(handleWebhook, { body: Buffer.from('{}'), get: () => 'signed-jwt' });

  test('TC-WH-01 returns 503 when LiveKit is not configured', async () => {
    stub(livekitService, 'webhookReceiver', () => null);
    const { res } = await call();
    assert.equal(res.statusCode, 503);
  });

  test('TC-WH-02 a bad signature is rejected with 401', async () => {
    stub(livekitService, 'webhookReceiver', () => ({
      receive: async () => {
        throw new Error('invalid signature');
      },
    }));
    const { res } = await call();
    assert.equal(res.statusCode, 401);
  });

  test('TC-WH-03 an event for an unknown room is acknowledged and ignored', async () => {
    receives({ event: 'participant_joined', room: { name: 'zzz-zzzz-zzz' }, participant: { identity: 'u' } });
    stub(meetingService, 'findByMeetingId', async () => null);
    const { res } = await call();
    assert.equal(res.statusCode, 200);
  });

  test('TC-WH-04 participant_joined records the join for a known user', async () => {
    receives({ event: 'participant_joined', room: { name: 'abc-defg-hij' }, participant: { identity: String(guestId) } });
    stub(meetingService, 'findByMeetingId', async () => meeting());
    stub(User, 'findById', () => query(guest));
    const join = stub(meetingService, 'recordJoin', spy(async () => {}));
    await call();
    assert.equal(join.calls[0][1], guest);
  });

  test('TC-WH-05 an unknown identity just marks the meeting active', async () => {
    receives({ event: 'participant_joined', room: { name: 'abc-defg-hij' }, participant: { identity: 'agent' } });
    stub(meetingService, 'findByMeetingId', async () => meeting());
    stub(User, 'findById', () => ({ catch: async () => null }));
    const active = stub(meetingService, 'markActive', spy(async () => {}));
    await call();
    assert.equal(active.calls.length, 1);
  });

  test('TC-WH-06 someone joining an ENDED meeting is removed and the room closed again', async () => {
    receives({ event: 'participant_joined', room: { name: 'abc-defg-hij' }, participant: { identity: 'u' } });
    stub(meetingService, 'findByMeetingId', async () => meeting({ status: 'ENDED' }));
    const kick = stub(livekitService, 'removeParticipant', spy(async () => {}));
    const del = stub(livekitService, 'deleteRoom', spy(async () => {}));
    await call();
    assert.equal(kick.calls.length, 1);
    assert.equal(del.calls.length, 1);
  });

  test('TC-WH-07 a banned user reconnecting with an old token is ejected again', async () => {
    receives({ event: 'participant_joined', room: { name: 'abc-defg-hij' }, participant: { identity: String(guestId) } });
    stub(meetingService, 'findByMeetingId', async () => meeting({ bannedUserIds: [guestId] }));
    const kick = stub(livekitService, 'removeParticipant', spy(async () => {}));
    const join = stub(meetingService, 'recordJoin', spy(async () => {}));
    await call();
    assert.deepEqual(kick.calls[0], ['abc-defg-hij', String(guestId)]);
    assert.equal(join.calls.length, 0);
  });

  test('TC-WH-08 participant_left records the leave time', async () => {
    receives({ event: 'participant_left', room: { name: 'abc-defg-hij' }, participant: { identity: 'u1' } });
    stub(meetingService, 'findByMeetingId', async () => meeting());
    const leave = stub(meetingService, 'recordLeave', spy(async () => {}));
    await call();
    assert.equal(leave.calls[0][1], 'u1');
  });

  test('TC-WH-09 room_finished with nobody connected ends the meeting as EMPTY_TIMEOUT', async () => {
    receives({ event: 'room_finished', room: { name: 'abc-defg-hij' } });
    stub(meetingService, 'findByMeetingId', async () => meeting({ status: 'ACTIVE' }));
    stub(livekitService, 'listParticipants', async () => []);
    const end = stub(meetingService, 'endMeeting', spy(async () => {}));
    await call();
    assert.equal(end.calls[0][1], 'EMPTY_TIMEOUT');
  });

  test('TC-WH-10 a stale room_finished is ignored while people are still connected', async () => {
    receives({ event: 'room_finished', room: { name: 'abc-defg-hij' } });
    stub(meetingService, 'findByMeetingId', async () => meeting({ status: 'ACTIVE' }));
    stub(livekitService, 'listParticipants', async () => [{ identity: 'u' }]);
    const end = stub(meetingService, 'endMeeting', spy(async () => {}));
    await call();
    assert.equal(end.calls.length, 0);
  });

  test('TC-WH-11 egress_ended / egress_failed update the recording status', async () => {
    stub(meetingService, 'findByMeetingId', async () => meeting());
    const done = stub(meetingService, 'completeMeetingRecording', spy(async () => {}));
    receives({ event: 'egress_ended', room: { name: 'abc-defg-hij' } });
    await call();
    receives({ event: 'egress_failed', room: { name: 'abc-defg-hij' }, egressInfo: { error: 'S3 denied' } });
    await call();
    assert.equal(done.calls[0][1], 'COMPLETED');
    assert.deepEqual(done.calls[1].slice(1), ['FAILED', 'S3 denied']);
  });

  test('TC-WH-12 an internal error still answers 200 so LiveKit does not retry forever', async () => {
    receives({ event: 'participant_left', room: { name: 'abc-defg-hij' }, participant: { identity: 'u' } });
    stub(meetingService, 'findByMeetingId', async () => {
      throw new Error('db down');
    });
    const { res } = await call();
    assert.equal(res.statusCode, 200);
  });

  test('TC-WH-13 the translation agent joining is not recorded as a participant', async () => {
    receives({ event: 'participant_joined', room: { name: 'abc-defg-hij' }, participant: { identity: 'translator' } });
    stub(meetingService, 'findByMeetingId', async () => meeting());
    const lookup = stub(User, 'findById', spy(() => query(guest)));
    const join = stub(meetingService, 'recordJoin', spy(async () => {}));
    const active = stub(meetingService, 'markActive', spy(async () => {}));
    await call();
    assert.equal(lookup.calls.length, 0);
    assert.equal(join.calls.length, 0);
    assert.equal(active.calls.length, 0);
  });

  test('TC-WH-14 the translation agent leaving is not recorded as a leave', async () => {
    receives({ event: 'participant_left', room: { name: 'abc-defg-hij' }, participant: { identity: 'translator' } });
    stub(meetingService, 'findByMeetingId', async () => meeting());
    const leave = stub(meetingService, 'recordLeave', spy(async () => {}));
    await call();
    assert.equal(leave.calls.length, 0);
  });

  test('TC-WH-15 room_finished ends the meeting when only the translation agent is left', async () => {
    receives({ event: 'room_finished', room: { name: 'abc-defg-hij' } });
    stub(meetingService, 'findByMeetingId', async () => meeting({ status: 'ACTIVE' }));
    stub(livekitService, 'listParticipants', async () => [{ identity: 'translator' }]);
    const end = stub(meetingService, 'endMeeting', spy(async () => {}));
    await call();
    assert.equal(end.calls[0][1], 'EMPTY_TIMEOUT');
  });

  test('TC-WH-16 the agent joining an ENDED meeting still closes the room', async () => {
    receives({ event: 'participant_joined', room: { name: 'abc-defg-hij' }, participant: { identity: 'translator' } });
    stub(meetingService, 'findByMeetingId', async () => meeting({ status: 'ENDED' }));
    const kick = stub(livekitService, 'removeParticipant', spy(async () => {}));
    const del = stub(livekitService, 'deleteRoom', spy(async () => {}));
    await call();
    assert.equal(kick.calls.length, 1);
    assert.equal(del.calls.length, 1);
  });
});
