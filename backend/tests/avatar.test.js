const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

test.before(async () => {
  await h.startServer();
});
test.after(async () => {
  await h.cleanupFixtures();
  await h.stopServer();
});

// A real 1x1 PNG.
const PNG_1PX =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const put = (token, body) => h.api('/api/users/profile/avatar', { method: 'PUT', token, body });

test('a user can set and then remove their profile photo', async () => {
  const { token } = await h.makeUser();

  const set = await put(token, { image: PNG_1PX });
  assert.equal(set.status, 200);
  assert.equal(set.body.data.user.profilePicture, PNG_1PX);

  const profile = await h.api('/api/users/profile', { token });
  assert.equal(profile.body.data.user.profilePicture, PNG_1PX);

  const removed = await h.api('/api/users/profile/avatar', { method: 'DELETE', token });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.data.user.profilePicture, '');
});

test('non-images, disguised files and other formats are refused', async () => {
  const { token } = await h.makeUser();
  const fakePng = `data:image/png;base64,${Buffer.from('<script>alert(1)</script>').toString('base64')}`;
  for (const image of [undefined, 42, 'https://example.com/me.png', 'data:image/svg+xml;base64,PHN2Zz4=', fakePng]) {
    const res = await put(token, { image });
    assert.equal(res.status, 422, `should refuse ${String(image).slice(0, 40)}`);
    assert.equal(res.body.code, 'INVALID_IMAGE');
  }
});

test('oversized photos are refused, and other routes keep the small body limit', async () => {
  const { token } = await h.makeUser();
  // Valid PNG header followed by padding, ~300 KB decoded.
  const big = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(300 * 1024)]);
  const res = await put(token, { image: `data:image/png;base64,${big.toString('base64')}` });
  assert.equal(res.status, 413);

  const profile = await h.api('/api/users/profile', {
    method: 'PUT',
    token,
    body: { fullName: 'x'.repeat(20 * 1024) },
  });
  assert.equal(profile.status, 413, 'the 400kb limit applies only to the avatar route');
});

test('the photo endpoints require sign-in', async () => {
  const res = await put(null, { image: PNG_1PX });
  assert.equal(res.status, 401);
});
