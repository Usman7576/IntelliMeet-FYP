/**
 * Unit tests — server.js (Socket.io signalling server for the peer-to-peer
 * mesh fallback): authentication, joining, chat, media state, host controls
 * and WebRTC signal relay. MongoDB and the scheduler are stubbed; real
 * socket.io clients connect to the server on a random local port.
 */
const { stub, restoreAll, spy, query, config } = require('./_setup');
const { describe, test, before, after, afterEach, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const mongoose = require('mongoose');
const { io: connect } = require('socket.io-client');

const User = require('../../models/User');
const Meeting = require('../../models/Meeting');
const meetingService = require('../../services/meetingService');
const meetingScheduler = require('../../services/meetingScheduler');
const { generateToken } = require('../../utils/jwt');

// ---- boot server.js offline ----
require.cache[require.resolve('../../config/db')] = {
  id: 'db',
  filename: require.resolve('../../config/db'),
  loaded: true,
  exports: async () => {},
};
meetingScheduler.start = () => {};
config.PORT = 0;
let httpServer;
const realCreate = http.createServer;
http.createServer = (...args) => (httpServer = realCreate(...args));

const users = new Map();
const mkUser = (name) => {
  const u = { _id: new mongoose.Types.ObjectId(), fullName: name, email: `${name}@test.invalid`, passwordChangedAfter: () => false };
  users.set(String(u._id), u);
  return u;
};
const host = mkUser('Host');
const alice = mkUser('Alice');
const bob = mkUser('Bob');

let meeting;
let baseUrl;
const sockets = [];

before(async () => {
  User.findById = (id) => query(users.get(String(id)) || null);
  const origLog = console.log;
  console.log = () => {};
  require('../../server');
  http.createServer = realCreate;
  await new Promise((resolve) => {
    const check = () => (httpServer.listening ? resolve() : setTimeout(check, 10));
    check();
  });
  console.log = origLog;
  baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
});

after(async () => {
  for (const s of sockets) s.disconnect();
  httpServer.closeAllConnections?.();
  await new Promise((r) => httpServer.close(r));
});

beforeEach(() => {
  stub(console, 'log', () => {});
  stub(console, 'warn', () => {});
  const code = randomCode();
  meeting = new Meeting({ meetingId: code, roomName: code, hostId: host._id, title: 'Standup' });
  stub(meetingService, 'findByMeetingId', async (id) => (id === meeting.meetingId ? meeting : null));
  stub(meetingService, 'recordJoin', async () => meeting);
  stub(meetingService, 'recordLeave', async () => meeting);
});
afterEach(() => {
  while (sockets.length) sockets.pop().disconnect();
  restoreAll();
});

function randomCode() {
  const l = () => String.fromCharCode(97 + Math.floor(Math.random() * 26));
  const run = (n) => Array.from({ length: n }, l).join('');
  return `${run(3)}-${run(4)}-${run(3)}`;
}

function client(user, token = user ? generateToken(String(user._id)) : undefined) {
  const s = connect(baseUrl, { auth: token ? { token } : {}, transports: ['websocket'], reconnection: false, forceNew: true });
  sockets.push(s);
  return s;
}
const once = (socket, event, ms = 2000) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out waiting for ${event}`)), ms);
    socket.once(event, (...args) => {
      clearTimeout(t);
      resolve(args.length > 1 ? args : args[0]);
    });
  });
const nothing = (socket, event, ms = 300) =>
  new Promise((resolve, reject) => {
    const handler = () => reject(new Error(`unexpected ${event}`));
    socket.once(event, handler);
    setTimeout(() => {
      socket.off(event, handler);
      resolve();
    }, ms);
  });

async function joined(user, clientUser = {}) {
  const s = client(user);
  await once(s, 'connect');
  const state = once(s, 'room-state');
  s.emit('join-room', meeting.meetingId, clientUser);
  return { s, state: await state };
}

// ============================================================
describe('Socket authentication', () => {
  test('TC-SK-01 a connection with no token is refused', async () => {
    const err = await once(client(null), 'connect_error');
    assert.equal(err.message, 'UNAUTHORIZED');
  });

  test('TC-SK-02 a connection with a forged token is refused', async () => {
    const err = await once(client(null, 'forged.jwt.token'), 'connect_error');
    assert.equal(err.message, 'UNAUTHORIZED');
  });

  test('TC-SK-03 a token for a deleted user is refused', async () => {
    const err = await once(client(null, generateToken(String(new mongoose.Types.ObjectId()))), 'connect_error');
    assert.equal(err.message, 'UNAUTHORIZED');
  });

  test('TC-SK-04 a valid token connects', async () => {
    const s = client(alice);
    await once(s, 'connect');
    assert.equal(s.connected, true);
  });
});

// ============================================================
describe('Joining a room', () => {
  test('TC-SK-05 a malformed meeting code gets join-error INVALID_MEETING_ID', async () => {
    const s = client(alice);
    await once(s, 'connect');
    s.emit('join-room', 'hello', {});
    assert.equal((await once(s, 'join-error')).code, 'INVALID_MEETING_ID');
  });

  test('TC-SK-06 an unknown meeting gets join-error MEETING_NOT_FOUND', async () => {
    const s = client(alice);
    await once(s, 'connect');
    s.emit('join-room', 'zzz-zzzz-zzz', {});
    assert.equal((await once(s, 'join-error')).code, 'MEETING_NOT_FOUND');
  });

  test('TC-SK-07 a banned user gets join-error PARTICIPANT_BANNED', async () => {
    meeting.bannedUserIds.push(alice._id);
    const s = client(alice);
    await once(s, 'connect');
    s.emit('join-room', meeting.meetingId, {});
    assert.equal((await once(s, 'join-error')).code, 'PARTICIPANT_BANNED');
  });

  test('TC-SK-08 a locked meeting refuses guests via the mesh too', async () => {
    meeting.settings.locked = true;
    const s = client(alice);
    await once(s, 'connect');
    s.emit('join-room', meeting.meetingId, {});
    assert.equal((await once(s, 'join-error')).code, 'MEETING_LOCKED');
  });

  test('TC-SK-09 joining returns room-state with the title, participants and host flag', async () => {
    const { state } = await joined(host);
    assert.equal(state.title, 'Standup');
    assert.equal(state.participants.length, 1);
    assert.equal(state.participants[0].isHost, true);
    assert.equal(state.participants[0].name, 'Host');
  });

  test('TC-SK-10 others are told when someone joins', async () => {
    const { s: h } = await joined(host);
    const seen = once(h, 'user-joined');
    await joined(alice);
    const p = await seen;
    assert.equal(p.name, 'Alice');
    assert.equal(p.isHost, false);
  });

  test('TC-SK-11 a client cannot spoof its id, name or host status', async () => {
    const { state } = await joined(alice, { id: String(host._id), name: 'Host', isHost: true, initials: 'AL' });
    const me = state.participants[0];
    assert.equal(me.id, String(alice._id));
    assert.equal(me.name, 'Alice');
    assert.equal(me.isHost, false);
    assert.equal(me.initials, 'AL');
  });

  test('TC-SK-12 joining from a second tab replaces the first (duplicate-session)', async () => {
    const { s: first } = await joined(alice);
    const dup = once(first, 'duplicate-session');
    const { state } = await joined(alice);
    await dup;
    assert.equal(state.participants.filter((p) => p.id === String(alice._id)).length, 1);
  });

  test('TC-SK-13 leaving tells the others (user-left)', async () => {
    const { s: h } = await joined(host);
    const { s: a } = await joined(alice);
    const left = once(h, 'user-left');
    a.emit('leave-room');
    assert.equal(await left, String(alice._id));
  });

  test('TC-SK-14 closing the browser (disconnect) also tells the others', async () => {
    const { s: h } = await joined(host);
    const { s: a } = await joined(alice);
    const left = once(h, 'user-left');
    a.disconnect();
    assert.equal(await left, String(alice._id));
  });
});

// ============================================================
describe('Chat and media state', () => {
  test('TC-SK-15 a chat message is relayed with the server-side sender identity', async () => {
    const { s: h } = await joined(host);
    const { s: a } = await joined(alice);
    const got = once(h, 'chat-message');
    a.emit('send-message', meeting.meetingId, { message: 'Hello!', senderName: 'Spoofed' });
    const msg = await got;
    assert.equal(msg.message, 'Hello!');
    assert.equal(msg.senderName, 'Alice');
    assert.equal(msg.senderId, String(alice._id));
  });

  test('TC-SK-16 empty messages are dropped and long ones cut to 2000 characters', async () => {
    const { s: h } = await joined(host);
    const { s: a } = await joined(alice);
    a.emit('send-message', meeting.meetingId, { message: '   ' });
    await nothing(h, 'chat-message');
    const got = once(h, 'chat-message');
    a.emit('send-message', meeting.meetingId, { message: 'x'.repeat(5000) });
    assert.equal((await got).message.length, 2000);
  });

  test('TC-SK-17 someone joining late receives the chat history', async () => {
    const { s: h } = await joined(host);
    h.emit('send-message', meeting.meetingId, { message: 'first' });
    await new Promise((r) => setTimeout(r, 100));
    const { state } = await joined(alice);
    assert.deepEqual(state.messages.map((m) => m.message), ['first']);
  });

  test('TC-SK-18 media toggles are relayed, but only the whitelisted fields', async () => {
    const { s: h } = await joined(host);
    const { s: a } = await joined(alice);
    const got = once(h, 'media-toggled');
    a.emit('toggle-media', meeting.meetingId, 'ignored', { isMuted: true, isHost: true, name: 'x' });
    const [who, state] = await got;
    assert.equal(who, String(alice._id));
    assert.deepEqual(state, { isMuted: true });
  });

  test('TC-SK-19 a socket that has not joined cannot chat into a room', async () => {
    const { s: h } = await joined(host);
    const outsider = client(bob);
    await once(outsider, 'connect');
    outsider.emit('send-message', meeting.meetingId, { message: 'intrusion' });
    await nothing(h, 'chat-message');
  });
});

// ============================================================
describe('Host controls over the mesh', () => {
  test('TC-SK-20 a guest trying to mute someone gets action-error NOT_HOST', async () => {
    await joined(host);
    const { s: a } = await joined(alice);
    a.emit('force-media', meeting.meetingId, String(host._id), 'mute');
    assert.equal((await once(a, 'action-error')).code, 'NOT_HOST');
  });

  test('TC-SK-21 the host can force-mute and turn off a guest camera', async () => {
    const { s: h } = await joined(host);
    const { s: a } = await joined(alice);
    const got = once(a, 'force-media');
    h.emit('force-media', meeting.meetingId, String(alice._id), 'video-off');
    assert.equal(await got, 'video-off');
  });

  test('TC-SK-22 unknown force-media actions are ignored', async () => {
    const { s: h } = await joined(host);
    const { s: a } = await joined(alice);
    h.emit('force-media', meeting.meetingId, String(alice._id), 'explode');
    await nothing(a, 'force-media');
  });

  test('TC-SK-23 the host can remove a guest; the guest is kicked and others see user-left', async () => {
    const { s: h } = await joined(host);
    const { s: a } = await joined(alice);
    const kicked = once(a, 'kicked');
    const left = once(h, 'user-left');
    h.emit('remove-user', meeting.meetingId, String(alice._id), {});
    assert.deepEqual(await kicked, { banned: false });
    assert.equal(await left, String(alice._id));
  });

  test('TC-SK-24 removing with ban stores the ban', async () => {
    const ban = stub(meetingService, 'banUser', spy(async () => {}));
    const { s: h } = await joined(host);
    const { s: a } = await joined(alice);
    const kicked = once(a, 'kicked');
    h.emit('remove-user', meeting.meetingId, String(alice._id), { ban: true });
    assert.deepEqual(await kicked, { banned: true });
    assert.equal(ban.calls[0][1], String(alice._id));
  });

  test('TC-SK-25 a guest cannot remove anyone', async () => {
    const { s: h } = await joined(host);
    const { s: a } = await joined(alice);
    a.emit('remove-user', meeting.meetingId, String(host._id), {});
    assert.equal((await once(a, 'action-error')).code, 'NOT_HOST');
    await nothing(h, 'kicked');
  });

  test('TC-SK-26 a guest cannot end the meeting', async () => {
    await joined(host);
    const { s: a } = await joined(alice);
    a.emit('end-meeting');
    assert.equal((await once(a, 'end-meeting-error')).code, 'NOT_HOST');
  });

  test('TC-SK-27 the host ends the meeting for everyone and it is saved as HOST_ENDED', async () => {
    const end = stub(meetingService, 'endMeeting', spy(async () => {}));
    const { s: h } = await joined(host);
    const { s: a } = await joined(alice);
    const ended = once(a, 'meeting-ended');
    h.emit('end-meeting');
    const evt = await ended;
    assert.equal(evt.endedBy, String(host._id));
    assert.equal(end.calls[0][1], 'HOST_ENDED');
  });
});

// ============================================================
describe('WebRTC signal relay', () => {
  test('TC-SK-28 offers/answers/ICE are relayed to another member of the room', async () => {
    const { s: h } = await joined(host);
    const { s: a } = await joined(alice);
    const got = once(a, 'signal');
    h.emit('signal', { to: a.id, signal: { type: 'offer', sdp: 'v=0' } });
    const msg = await got;
    assert.equal(msg.from, h.id);
    assert.deepEqual(msg.signal, { type: 'offer', sdp: 'v=0' });
  });

  test('TC-SK-29 signals to a socket outside the room are dropped', async () => {
    const { s: h } = await joined(host);
    const outsider = client(bob);
    await once(outsider, 'connect');
    h.emit('signal', { to: outsider.id, signal: { type: 'offer' } });
    await nothing(outsider, 'signal');
  });

  test('TC-SK-30 malformed signal payloads are ignored without crashing the server', async () => {
    const { s: h } = await joined(host);
    h.emit('signal', null);
    h.emit('signal', { to: 42 });
    h.emit('signal', { to: 'x' });
    const { state } = await joined(alice);
    assert.equal(state.participants.length, 2);
  });
});
