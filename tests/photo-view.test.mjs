import test from 'node:test';
import assert from 'node:assert/strict';
import { createPhotoView } from '../public/photo-view.mjs';

const roomId = 'a'.repeat(24);
const imageUrl = `https://game.example/api/rooms/${roomId}/photos/${'b'.repeat(64)}`;
const flush = () => new Promise(resolve => setImmediate(resolve));

function setup(fetchImage) {
  let session = { roomId, token: 'private-session' };
  let time = 0;
  const revoked = [];
  const view = createPhotoView({ apiBase: 'https://game.example', getSession: () => session,
    escape: value => String(value).replaceAll('"', '&quot;'), giftEmoji: () => '🎁', fetchImage,
    objectUrls: { createObjectURL: () => 'blob:owned-photo', revokeObjectURL: value => revoked.push(value) }, now: () => time });
  const attrs = {};
  let removed = false;
  const image = { dataset: { photoUrl: imageUrl }, hidden: true, style: { removeProperty() {} },
    getAttribute: key => attrs[key], setAttribute: (key, value) => { attrs[key] = value; },
    nextElementSibling: { hasAttribute: key => key === 'data-photo-fallback', remove: () => { removed = true; } } };
  return { view, image, revoked, root: { querySelectorAll: () => [image] }, attrs,
    get removed() { return removed; }, setSession: value => { session = value; }, advance: ms => { time += ms; } };
}

test('uploaded images use one authenticated fetch and update mounted images without rendering tokens into HTML', async () => {
  const calls = [];
  const c = setup(async (url, options) => { calls.push({ url, options }); return new Response('photo', { headers: { 'Content-Type': 'image/jpeg' } }); });
  assert.match(c.view.markup(imageUrl, 'Coffee'), /data-photo-url/);
  assert.doesNotMatch(c.view.markup(imageUrl, 'Coffee'), /private-session/);
  c.view.hydrate(c.root); c.view.hydrate(c.root);
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.headers.Authorization, 'Bearer private-session');
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(c.attrs.src, 'blob:owned-photo');
  assert.equal(c.image.hidden, false);
  assert.equal(c.removed, true);
  c.view.clear();
  assert.deepEqual(c.revoked, ['blob:owned-photo']);
});

test('external URLs and other-room photo URLs never receive a session credential', async () => {
  let calls = 0;
  const c = setup(async () => { calls++; throw new Error('unexpected request'); });
  for (const url of ['https://other.example/photo.png', imageUrl.replace(roomId, 'c'.repeat(24)), 'blob:untrusted']) {
    c.image.dataset.photoUrl = url;
    c.view.hydrate(c.root);
  }
  assert.equal(calls, 0);
  assert.match(c.view.markup('https://other.example/photo.png', 'Gift'), /src="https:\/\/other.example/);
  assert.doesNotMatch(c.view.markup(imageUrl.replace(roomId, 'c'.repeat(24)), 'Gift'), /<img/);
  assert.doesNotMatch(c.view.markup('blob:untrusted', 'Gift'), /<img/);
});

test('route/session changes discard an in-flight photo and failures can retry later', async () => {
  let release;
  const c = setup(() => new Promise(resolve => { release = resolve; }));
  c.view.hydrate(c.root);
  c.view.clear(); c.setSession(null);
  release(new Response('photo', { headers: { 'Content-Type': 'image/jpeg' } }));
  await flush();
  assert.equal(c.attrs.src, undefined);
  assert.equal(c.image.hidden, true);
  let attempts = 0;
  const retry = setup(async () => { attempts++; return new Response('photo', { status: attempts === 1 ? 503 : 200, headers: { 'Content-Type': 'image/jpeg' } }); });
  retry.view.hydrate(retry.root); await flush();
  retry.view.hydrate(retry.root); await flush();
  assert.equal(attempts, 1);
  retry.advance(5000); retry.view.hydrate(retry.root); await flush();
  assert.equal(attempts, 2);
  assert.equal(retry.image.hidden, false);
});
