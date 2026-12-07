/**
 * ============================================================
 * Translation Agent Dispatcher
 * ============================================================
 * Starts one translation agent process (agent/src/index.js) per active
 * meeting, so AWS speech translation and transcript capture work
 * without anyone launching the agent by hand.
 *
 *  - ensureAgent(roomName)  start the agent for a room if it is not running
 *  - stopAgent(roomName)    stop it (meeting ended)
 *  - isAgentIdentity(id)    true for the agent's LiveKit identity, so the
 *                           webhook never treats it as a person
 *
 * The agent leaves by itself once the room has had no people for a short
 * grace period (agent/src/roomAgent.js), which is what lets LiveKit close the
 * room and the meeting end. This module only has to start it and clean up.
 *
 * Enabled by default unless AGENT_AUTOSTART=false. Never runs under NODE_ENV=test. One
 * backend instance only: the process table lives in memory, like the mesh
 * presence in server.js.
 * ============================================================
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const config = require('../config/environment');

/** roomName -> ChildProcess */
const running = new Map();
let warnedMissingEntry = false;

const isAgentIdentity = (identity) =>
  typeof identity === 'string' && identity.startsWith(config.TRANSLATION_AGENT_IDENTITY);

const isEnabled = () =>
  config.AGENT_AUTOSTART &&
  config.NODE_ENV !== 'test' &&
  Boolean(config.LIVEKIT_URL && config.LIVEKIT_API_KEY && config.LIVEKIT_API_SECRET) &&
  Boolean(config.AWS_REGION);

/** Prefix each line of the agent's output with its room, for PM2 logs. */
const pipeLines = (stream, write, roomName) => {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    for (const line of lines) if (line) write(`[agent:${roomName}] ${line}`);
  });
};

/**
 * Start the agent for `roomName` unless it is already running.
 * Never throws: translation is an add-on and must not break joining.
 * @returns {boolean} true if an agent is (now) running for the room
 */
const ensureAgent = (roomName, { spawnFn = spawn } = {}) => {
  if (!isEnabled() || typeof roomName !== 'string' || !roomName) return false;
  if (running.has(roomName)) return true;

  if (running.size >= config.AGENT_MAX_ROOMS) {
    console.warn(`[Agent] not starting for ${roomName}: ${running.size} already running (AGENT_MAX_ROOMS)`);
    return false;
  }
  if (!fs.existsSync(config.AGENT_ENTRY)) {
    if (!warnedMissingEntry) {
      console.warn(`[Agent] entry point not found at ${config.AGENT_ENTRY}; set AGENT_ENTRY or disable AGENT_AUTOSTART`);
      warnedMissingEntry = true;
    }
    return false;
  }

  let child;
  try {
    child = spawnFn(process.execPath, [config.AGENT_ENTRY, '--room', roomName], {
      cwd: path.dirname(path.dirname(config.AGENT_ENTRY)),
      env: { ...process.env, AGENT_IDENTITY: config.TRANSLATION_AGENT_IDENTITY },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    console.error(`[Agent] could not start for ${roomName}:`, err.message);
    return false;
  }

  running.set(roomName, child);
  if (child.stdout) pipeLines(child.stdout, console.log, roomName);
  if (child.stderr) pipeLines(child.stderr, console.error, roomName);

  const forget = () => {
    if (running.get(roomName) === child) running.delete(roomName);
  };
  child.on('exit', (code, signal) => {
    forget();
    console.log(`[Agent] ${roomName} exited (${signal || `code ${code}`})`);
  });
  child.on('error', (err) => {
    forget();
    console.error(`[Agent] ${roomName} failed:`, err.message);
  });

  console.log(`[Agent] started for ${roomName} (pid ${child.pid})`);
  return true;
};

/** Stop the agent for a room, if this server started one. */
const stopAgent = (roomName) => {
  const child = running.get(roomName);
  if (!child) return false;
  running.delete(roomName);
  try {
    child.kill('SIGTERM');
  } catch {
    /* already gone */
  }
  return true;
};

const stopAll = () => {
  for (const roomName of [...running.keys()]) stopAgent(roomName);
};

// Agents are children of this process; do not leave them behind on exit.
process.on('exit', stopAll);

module.exports = {
  isAgentIdentity,
  isEnabled,
  ensureAgent,
  stopAgent,
  stopAll,
  /** for tests */
  _running: running,
};
