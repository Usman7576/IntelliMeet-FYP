/**
 * Unit tests — agent/src/index.js mintAgentToken
 * The agent's LiveKit token: identity, rights, and AGENT participant kind
 * (which is what lets the recording keep translations on their own channel).
 */
require('./_fakes');
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const config = require('../../src/config');
const { mintAgentToken } = require('../../src/index');

/** The token's claims. Signature checking is LiveKit's job, not this test's. */
const claims = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));

describe('Agent token', () => {
  test('TC-AT-01 the agent joins as an AGENT participant with its own identity', async () => {
    const c = claims(await mintAgentToken('abc-defg-hij'));
    assert.equal(c.kind, 'agent');
    assert.equal(c.sub, config.AGENT_IDENTITY);
    assert.equal(c.name, 'AI Translator');
  });

  test('TC-AT-02 it may listen and publish audio and data in this room, without admin rights', async () => {
    const { video } = claims(await mintAgentToken('abc-defg-hij'));
    assert.equal(video.room, 'abc-defg-hij');
    assert.equal(video.roomJoin, true);
    assert.equal(video.canSubscribe, true);
    assert.equal(video.canPublish, true);
    assert.equal(video.canPublishData, true);
    assert.equal(video.roomAdmin, false);
  });

  test('TC-AT-03 the token lasts an hour, long enough for a whole meeting', async () => {
    const c = claims(await mintAgentToken('abc-defg-hij'));
    assert.equal(c.exp - c.nbf, 3600);
  });
});
