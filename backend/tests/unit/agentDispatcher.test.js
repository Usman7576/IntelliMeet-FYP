/**
 * Unit tests — services/agentDispatcher.js
 * Starting and stopping one translation agent process per meeting.
 * No real process is ever spawned: a fake spawn function is injected.
 */
const { config } = require('./_setup');
const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('path');

const dispatcher = require('../../services/agentDispatcher');

const saved = {};
const KEYS = [
  'AGENT_AUTOSTART', 'NODE_ENV', 'AGENT_MAX_ROOMS', 'AGENT_ENTRY',
  'LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'AWS_REGION',
];

/** A stand-in ChildProcess that records kill() and can be made to exit. */
const fakeSpawn = () => {
  const calls = [];
  const fn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.pid = 1000 + calls.length;
    child.killed = [];
    child.kill = (signal) => {
      child.killed.push(signal);
      child.emit('exit', null, signal);
    };
    calls.push({ cmd, args, opts, child });
    return child;
  };
  fn.calls = calls;
  return fn;
};

let quietLog;
beforeEach(() => {
  for (const k of KEYS) saved[k] = config[k];
  Object.assign(config, {
    AGENT_AUTOSTART: true,
    NODE_ENV: 'development',
    AGENT_MAX_ROOMS: 2,
    // Any file that exists works; the fake spawn never runs it.
    AGENT_ENTRY: path.resolve(__dirname, '..', '..', 'server.js'),
    LIVEKIT_URL: 'wss://unit.test',
    LIVEKIT_API_KEY: 'k',
    LIVEKIT_API_SECRET: 's',
    AWS_REGION: 'ap-southeast-2',
  });
  dispatcher._running.clear();
  quietLog = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = () => {};
});
afterEach(() => {
  dispatcher.stopAll();
  for (const k of KEYS) config[k] = saved[k];
  [console.log, console.warn, console.error] = quietLog;
});

describe('Recognising the agent', () => {
  test('TC-AD-01 the agent identity and numbered copies are recognised; people are not', () => {
    assert.equal(dispatcher.isAgentIdentity('translator'), true);
    assert.equal(dispatcher.isAgentIdentity('translator-2'), true);
    assert.equal(dispatcher.isAgentIdentity('65f0c0ffee0000000000abcd'), false);
    assert.equal(dispatcher.isAgentIdentity(undefined), false);
  });
});

describe('Starting agents', () => {
  test('TC-AD-02 starts one agent per room with the room as an argument', () => {
    const spawn = fakeSpawn();
    assert.equal(dispatcher.ensureAgent('abc-defg-hij', { spawnFn: spawn }), true);
    assert.equal(spawn.calls.length, 1);
    assert.deepEqual(spawn.calls[0].args.slice(1), ['--room', 'abc-defg-hij']);
    assert.equal(spawn.calls[0].cmd, process.execPath);
  });

  test('TC-AD-03 a second join for the same room does not start another agent', () => {
    const spawn = fakeSpawn();
    dispatcher.ensureAgent('abc-defg-hij', { spawnFn: spawn });
    dispatcher.ensureAgent('abc-defg-hij', { spawnFn: spawn });
    assert.equal(spawn.calls.length, 1);
  });

  test('TC-AD-04 an agent that exited (empty room) is started again on the next join', () => {
    const spawn = fakeSpawn();
    dispatcher.ensureAgent('abc-defg-hij', { spawnFn: spawn });
    spawn.calls[0].child.emit('exit', 0, null);
    dispatcher.ensureAgent('abc-defg-hij', { spawnFn: spawn });
    assert.equal(spawn.calls.length, 2);
  });

  test('TC-AD-05 never more than AGENT_MAX_ROOMS at once', () => {
    const spawn = fakeSpawn();
    dispatcher.ensureAgent('aaa-aaaa-aaa', { spawnFn: spawn });
    dispatcher.ensureAgent('bbb-bbbb-bbb', { spawnFn: spawn });
    assert.equal(dispatcher.ensureAgent('ccc-cccc-ccc', { spawnFn: spawn }), false);
    assert.equal(spawn.calls.length, 2);
  });

  test('TC-AD-06 does nothing when disabled, under tests, or without LiveKit/AWS region', () => {
    const spawn = fakeSpawn();
    config.AGENT_AUTOSTART = false;
    assert.equal(dispatcher.ensureAgent('abc-defg-hij', { spawnFn: spawn }), false);
    config.AGENT_AUTOSTART = true;
    config.NODE_ENV = 'test';
    assert.equal(dispatcher.ensureAgent('abc-defg-hij', { spawnFn: spawn }), false);
    config.NODE_ENV = 'development';
    config.AWS_REGION = null;
    assert.equal(dispatcher.ensureAgent('abc-defg-hij', { spawnFn: spawn }), false);
    assert.equal(spawn.calls.length, 0);
  });

  test('TC-AD-07 a missing agent entry point is reported, not thrown', () => {
    const spawn = fakeSpawn();
    config.AGENT_ENTRY = path.join(__dirname, 'does-not-exist.js');
    assert.equal(dispatcher.ensureAgent('abc-defg-hij', { spawnFn: spawn }), false);
    assert.equal(spawn.calls.length, 0);
  });

  test('TC-AD-08 a spawn that throws does not break the join', () => {
    const boom = () => {
      throw new Error('EACCES');
    };
    assert.equal(dispatcher.ensureAgent('abc-defg-hij', { spawnFn: boom }), false);
    assert.equal(dispatcher._running.size, 0);
  });
});

describe('Stopping agents', () => {
  test('TC-AD-09 stopAgent terminates the room agent; unknown rooms are a no-op', () => {
    const spawn = fakeSpawn();
    dispatcher.ensureAgent('abc-defg-hij', { spawnFn: spawn });
    assert.equal(dispatcher.stopAgent('abc-defg-hij'), true);
    assert.deepEqual(spawn.calls[0].child.killed, ['SIGTERM']);
    assert.equal(dispatcher.stopAgent('abc-defg-hij'), false);
    assert.equal(dispatcher.stopAgent('zzz-zzzz-zzz'), false);
  });
});
