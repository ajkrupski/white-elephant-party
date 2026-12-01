import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { handleApi } from '../server/api.mjs';
import { MemoryStore } from '../server/store.mjs';
import { FileStore } from '../server/file-store.mjs';
import { MemoryBucket } from '../server/memory-bucket.mjs';
import { FileBucket } from '../server/file-bucket.mjs';
import { PHOTO_LIMIT, readPhoto, sweepExpiredPhotos } from '../server/photos.mjs';

if (!globalThis.crypto) globalThis.crypto = webcrypto;
const HOST_KEY = 'test-only-photo-host-key';
const PASSPHRASE = 'test-only festive photo party';
// Real 2x3 RGB images generated locally with Pillow for container/roundtrip tests.
const PNG = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAFElEQVR4nGOs0FjAwMDAxMDAgKAAF+wBRqb54JwAAAAASUVORK5CYII=', 'base64'));
const WEBP = Uint8Array.from(Buffer.from('UklGRjgAAABXRUJQVlA4ICwAAADQAQCdASoCAAMAAUAmJaACdLoB+AADsAD+8ql//OJY6nd3Z//A/Lpwz6AAAA==', 'base64'));
const JPEG = Uint8Array.from(Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAADAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDjaKKK+qPbP//Z', 'base64'));

function harness({ store = new MemoryStore(), bucket = new MemoryBucket(), clock = Date.now() } = {}) {
  const env = { HOST_KEY, BUCKET: bucket, ALLOWED_ORIGINS: 'https://team.example' };
  const h = {
    store, bucket, env,
    advance(ms) { clock += ms; },
    async request(method, path, body, token, headers = {}) {
      const binary = body instanceof Uint8Array || body instanceof ReadableStream;
      const request = new Request(new URL(path, 'https://game.example'), {
        method, headers: { 'Content-Type': binary ? 'image/png' : 'application/json', 'cf-connecting-ip': '192.0.2.44', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
        ...(body === undefined ? {} : { body: binary ? body : JSON.stringify(body), ...(body instanceof ReadableStream ? { duplex: 'half' } : {}) }),
      });
      const response = await handleApi(request, { store, env, now: clock, engineContext: { shuffle: values => values } });
      const bytes = new Uint8Array(await response.arrayBuffer());
      return { status: response.status, headers: response.headers, bytes, data: response.headers.get('content-type')?.includes('application/json') ? JSON.parse(new TextDecoder().decode(bytes)) : null };
    },
  };
  return h;
}
async function create(h, name = 'Alex') {
  const result = await h.request('POST', '/api/rooms', { hostKey: HOST_KEY, title: 'Photo party', name, passphrase: PASSPHRASE, rules: { maxSteals: 3, finalSwap: true } });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  return result.data;
}
async function guest(h, host, name = 'Sam') {
  const result = await h.request('POST', `/api/rooms/${host.roomId}/join`, { name, passphrase: PASSPHRASE });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  return result.data;
}
async function state(h, player) {
  const result = await h.request('GET', `/api/rooms/${player.roomId}`, undefined, player.token);
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return result.data.state;
}
async function act(h, player, action) {
  const current = await state(h, player);
  return h.request('POST', `/api/rooms/${player.roomId}/actions`, { requestId: randomUUID(), expectedVersion: current.version, ...action }, player.token);
}
async function upload(h, player, bytes = PNG, mime = 'image/png') {
  return h.request('POST', `/api/rooms/${player.roomId}/photos`, bytes, player.token, { 'Content-Type': mime });
}
async function savedPhoto(h, player, title = 'Photo gift') {
  const result = await upload(h, player);
  assert.equal(result.status, 201, JSON.stringify(result.data));
  assert.equal((await act(h, player, { type: 'gift', title, imageUrl: result.data.imageUrl })).status, 200);
  return result.data.imageUrl;
}
async function ready(h) {
  const host = await create(h);
  const player = await guest(h, host);
  assert.equal((await act(h, host, { type: 'gift', title: 'Host gift' })).status, 200);
  assert.equal((await act(h, player, { type: 'gift', title: 'Guest gift' })).status, 200);
  return { host, player };
}

test('all three allowed photo formats validate dimensions and retain original bytes', async () => {
  for (const [mime, bytes] of [['image/png', PNG], ['image/jpeg', JPEG], ['image/webp', WEBP]]) {
    const image = await readPhoto(new Request('https://game.example/upload', { method: 'POST', headers: { 'Content-Type': mime }, body: bytes }));
    assert.equal(image.mime, mime);
    assert.equal(image.width, 2);
    assert.equal(image.height, 3);
    assert.deepEqual(image.bytes, bytes);
  }
});

test('upload returns an absolute immutable URL and a fresh room version; only uploader sees pending photo', async () => {
  const h = harness();
  const host = await create(h);
  const player = await guest(h, host);
  const before = (await state(h, player)).version;
  const result = await upload(h, player);
  assert.equal(result.status, 201, JSON.stringify(result.data));
  assert.match(result.data.imageUrl, /^https:\/\/game\.example\/api\/rooms\/[a-f0-9]{24}\/photos\/[a-f0-9]{64}$/);
  assert.equal(result.data.state.version, before + 1);
  assert.ok(!result.data.imageUrl.includes(player.token));
  const owner = await h.request('GET', result.data.imageUrl, undefined, player.token);
  assert.equal(owner.status, 200);
  assert.deepEqual(owner.bytes, PNG);
  assert.equal(owner.headers.get('content-type'), 'image/png');
  assert.equal(owner.headers.get('cache-control'), 'no-store, private');
  assert.equal((await h.request('GET', result.data.imageUrl)).status, 401);
  assert.equal((await h.request('GET', result.data.imageUrl, undefined, host.token)).status, 404);
  assert.ok(!JSON.stringify(await state(h, host)).includes(result.data.imageUrl));
  assert.ok(!Object.hasOwn(result.data.state, 'photos'));
});

test('unopened linked photos are hidden even from host, become readable at accepted reveal, and stay readable after undo', async () => {
  const h = harness();
  const { host, player } = await ready(h);
  const url = await savedPhoto(h, player, 'Concealed present');
  assert.equal((await h.request('GET', url, undefined, host.token)).status, 404);
  assert.ok(!JSON.stringify(await state(h, host)).includes(url));
  const giftId = (await state(h, player)).myGift.id;
  assert.equal((await act(h, host, { type: 'start' })).status, 200);
  const open = await act(h, host, { type: 'open', giftId });
  assert.equal(open.status, 200, JSON.stringify(open.data));
  assert.ok(open.data.state.presentation);
  assert.equal((await h.request('GET', url, undefined, host.token)).status, 200, 'photo must preload during presentation lead');
  assert.equal((await act(h, host, { type: 'undo' })).status, 200);
  const undone = await state(h, host);
  assert.equal(undone.gifts.find(gift => gift.id === giftId).previouslyRevealed, true);
  assert.equal((await h.request('GET', url, undefined, host.token)).status, 200);
});

test('finished rooms reveal linked gift photos but do not expose unlinked pending blobs', async () => {
  const h = harness();
  const { host, player } = await ready(h);
  const url = await savedPhoto(h, player);
  const pending = await upload(h, player);
  assert.equal(pending.status, 201);
  assert.equal((await act(h, host, { type: 'start' })).status, 200);
  assert.equal((await act(h, host, { type: 'end' })).status, 200);
  assert.equal((await h.request('GET', url, undefined, host.token)).status, 200);
  assert.equal((await h.request('GET', pending.data.imageUrl, undefined, host.token)).status, 404);
  assert.equal(h.bucket.objects.size, 1);
});

test('upload authorization precedes body parsing and requires an existing lobby session', async () => {
  const h = harness();
  const { host, player } = await ready(h);
  const invalid = new Uint8Array([1, 2, 3]);
  const unauthenticated = await h.request('POST', `/api/rooms/${host.roomId}/photos`, invalid, undefined, { 'Content-Type': 'image/svg+xml' });
  assert.equal(unauthenticated.status, 401);
  assert.equal((await act(h, host, { type: 'start' })).status, 200);
  assert.equal((await upload(h, player, invalid)).status, 409);
  assert.equal(h.bucket.objects.size, 0);
});

test('missing photo binding fails closed without affecting existing URL-based gifts', async () => {
  const h = harness();
  const host = await create(h);
  delete h.env.BUCKET;
  assert.equal((await upload(h, host)).status, 503);
  const imageUrl = 'https://images.example.com/old-gift.jpg';
  const saved = await act(h, host, { type: 'gift', title: 'Old gift', imageUrl });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.state.myGift.imageUrl, imageUrl);
});

test('spoofed MIME, SVG, truncation, and oversized dimensions are rejected before storage', async () => {
  const h = harness();
  const host = await create(h);
  assert.equal((await upload(h, host, PNG, 'image/jpeg')).status, 400);
  assert.equal((await upload(h, host, new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml')).status, 415);
  assert.equal((await upload(h, host, PNG.slice(0, 40))).status, 400);
  const huge = PNG.slice();
  new DataView(huge.buffer).setUint32(16, 20_000);
  const result = await upload(h, host, huge);
  assert.equal(result.status, 400);
  assert.equal(result.data.error.code, 'photo_dimensions');
  assert.equal(h.bucket.objects.size, 0);
});

test('binary upload byte cap works both with Content-Length and while streaming', async () => {
  const h = harness();
  const host = await create(h);
  const claimed = await h.request('POST', `/api/rooms/${host.roomId}/photos`, PNG, host.token, { 'Content-Type': 'image/png', 'Content-Length': String(PHOTO_LIMIT + 1) });
  assert.equal(claimed.status, 413);
  const body = new ReadableStream({ start(controller) { controller.enqueue(PNG); controller.enqueue(new Uint8Array(PHOTO_LIMIT)); controller.close(); } });
  assert.equal((await h.request('POST', `/api/rooms/${host.roomId}/photos`, body, host.token, { 'Content-Type': 'image/png' })).status, 413);
  assert.equal(h.bucket.objects.size, 0);
  const jsonBody = await act(h, host, { type: 'gift', title: 'Large inline image', imageUrl: 'x'.repeat(17_000) });
  assert.equal(jsonBody.status, 413, 'photo uploads must not loosen JSON action cap');
});

test('guests cannot attach photos belonging to another player, another room, or a forged origin', async () => {
  const h = harness();
  const host = await create(h);
  const player = await guest(h, host);
  const own = await upload(h, host);
  assert.equal(own.status, 201);
  assert.equal((await act(h, player, { type: 'gift', title: 'Stolen picture', imageUrl: own.data.imageUrl })).status, 403);
  const secondRoom = await create(h, 'Other host');
  assert.equal((await act(h, secondRoom, { type: 'gift', title: 'Other room', imageUrl: own.data.imageUrl })).status, 403);
  assert.equal((await act(h, host, { type: 'gift', title: 'Forged origin', imageUrl: own.data.imageUrl.replace('game.example', 'intruder.example') })).status, 403);
  assert.equal((await act(h, host, { type: 'gift', title: 'Token query', imageUrl: `${own.data.imageUrl}?token=forbidden` })).status, 400);
  assert.equal((await act(h, host, { type: 'gift', title: 'Own picture', imageUrl: own.data.imageUrl })).status, 200);
});

test('new pending upload and gift replacement prune only unused photos after the state commits', async () => {
  const h = harness();
  const host = await create(h);
  const original = await savedPhoto(h, host);
  const second = await upload(h, host);
  const third = await upload(h, host);
  assert.equal(second.status, 201);
  assert.equal(third.status, 201);
  assert.equal(h.bucket.objects.size, 2);
  assert.equal((await h.request('GET', original, undefined, host.token)).status, 200);
  assert.equal((await h.request('GET', second.data.imageUrl, undefined, host.token)).status, 404);
  assert.equal((await act(h, host, { type: 'gift', title: 'Replacement', imageUrl: third.data.imageUrl })).status, 200);
  assert.equal(h.bucket.objects.size, 1);
  assert.equal((await h.request('GET', original, undefined, host.token)).status, 404);
  assert.equal((await h.request('GET', third.data.imageUrl, undefined, host.token)).status, 200);
});

test('upload rate limiting bounds blobs even when pending photos are repeatedly replaced', async () => {
  const h = harness();
  const host = await create(h);
  for (let index = 0; index < 5; index++) assert.equal((await upload(h, host)).status, 201);
  const limited = await upload(h, host);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal(h.bucket.objects.size, 1);
  assert.equal(Object.keys((await h.store.getRoom(host.roomId)).photos).length, 1);
});

test('host starting while the blob write is in flight rejects upload and removes the uncommitted object', async () => {
  const h = harness();
  const { host, player } = await ready(h);
  const put = h.bucket.put.bind(h.bucket);
  h.bucket.put = async (...args) => {
    const result = await put(...args);
    assert.equal((await act(h, host, { type: 'start' })).status, 200);
    return result;
  };
  const result = await upload(h, player);
  assert.equal(result.status, 409);
  assert.equal(result.data.error.code, 'photos_locked');
  assert.equal(h.bucket.objects.size, 0);
  assert.equal((await state(h, host)).phase, 'playing');
});

test('guest recovery during upload invalidates old session before metadata can commit', async () => {
  const h = harness();
  const { host, player } = await ready(h);
  let recovered;
  const put = h.bucket.put.bind(h.bucket);
  h.bucket.put = async (...args) => {
    const result = await put(...args);
    recovered = await act(h, host, { type: 'recover', playerId: player.playerId });
    assert.equal(recovered.status, 200);
    return result;
  };
  assert.equal((await upload(h, player)).status, 401);
  assert.equal(h.bucket.objects.size, 0);
  h.bucket.put = put;
  const newSession = { ...player, token: recovered.data.recoveryToken };
  assert.equal((await upload(h, newSession)).status, 201);
});

test('existing photo access follows recovered player identity and revokes old token', async () => {
  const h = harness();
  const { host, player } = await ready(h);
  const url = await savedPhoto(h, player);
  const recovered = await act(h, host, { type: 'recover', playerId: player.playerId });
  assert.equal(recovered.status, 200);
  assert.equal((await h.request('GET', url, undefined, player.token)).status, 401);
  assert.equal((await h.request('GET', url, undefined, recovered.data.recoveryToken)).status, 200);
});

test('removing a guest cleans their saved photo and prevents an in-flight upload from restoring it', async () => {
  const h = harness();
  const { host, player } = await ready(h);
  const url = await savedPhoto(h, player);
  const put = h.bucket.put.bind(h.bucket);
  h.bucket.put = async (...args) => {
    const result = await put(...args);
    assert.equal((await act(h, host, { type: 'remove', playerId: player.playerId })).status, 200);
    return result;
  };
  assert.equal((await upload(h, player)).status, 401);
  assert.equal(h.bucket.objects.size, 0);
  assert.equal((await h.request('GET', url, undefined, player.token)).status, 401);
  assert.equal((await h.request('GET', url, undefined, host.token)).status, 404);
});

test('repeated CAS failure cleans new blob and preserves existing gift photo', async () => {
  const h = harness();
  const host = await create(h);
  const original = await savedPhoto(h, host);
  h.store.saveRoom = async () => false;
  assert.equal((await upload(h, host)).status, 409);
  assert.equal(h.bucket.objects.size, 1);
  assert.equal((await h.request('GET', original, undefined, host.token)).status, 200);
});

test('uncertain commit response never deletes a photo already referenced by persisted metadata', async () => {
  const h = harness();
  const host = await create(h);
  const save = h.store.saveRoom.bind(h.store);
  h.store.saveRoom = async (...args) => { await save(...args); throw new Error('Simulated lost database response'); };
  assert.equal((await upload(h, host)).status, 500);
  const photo = Object.values((await h.store.getRoom(host.roomId)).photos)[0];
  assert.equal(h.bucket.objects.size, 1);
  assert.equal((await h.request('GET', photo.url, undefined, host.token)).status, 200);
});

test('expiry immediately revokes photo access and an opportunistic sweep deletes expired blobs', async () => {
  const h = harness();
  const host = await create(h);
  const url = await savedPhoto(h, host);
  h.advance(91 * 86_400_000);
  assert.equal((await h.request('GET', url, undefined, host.token)).status, 404);
  await create(h, 'New host');
  assert.equal(h.bucket.objects.size, 0);
});

test('expiry sweep follows pagination without deleting unexpired objects', async () => {
  const bucket = new MemoryBucket();
  const now = Date.now();
  for (let index = 0; index < 5; index++) await bucket.put(`rooms/${index}`, PNG, { customMetadata: { expiresAt: String(index % 2 ? now + 100 : now - 1) } });
  const list = bucket.list.bind(bucket);
  bucket.list = options => list({ ...options, limit: 2 });
  await sweepExpiredPhotos(bucket, now);
  assert.deepEqual([...bucket.objects.keys()], ['rooms/1', 'rooms/3']);
});

test('local photo and room stores survive restart with protected retrieval and immutable files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'white-elephant-photos-'));
  try {
    const database = join(directory, 'rooms.json');
    const photos = join(directory, 'photos');
    const first = harness({ store: await FileStore.open(database), bucket: new FileBucket(photos) });
    const host = await create(first);
    const url = await savedPhoto(first, host);
    const second = harness({ store: await FileStore.open(database), bucket: new FileBucket(photos) });
    const fetched = await second.request('GET', url, undefined, host.token);
    assert.equal(fetched.status, 200);
    assert.deepEqual(fetched.bytes, PNG);
    const photo = Object.values((await second.store.getRoom(host.roomId)).photos)[0];
    assert.equal(await second.bucket.put(photo.key, JPEG), null, 'existing image key is immutable');
    assert.equal((await second.request('GET', url)).status, 401);
    await assert.rejects(second.bucket.get('../outside'), /Invalid photo storage key/);
  } finally {
    const safeTarget = resolve(directory);
    assert.ok(safeTarget.startsWith(resolve(tmpdir()) + sep));
    assert.ok(safeTarget.split(sep).at(-1).startsWith('white-elephant-photos-'));
    await rm(safeTarget, { recursive: true, force: true });
  }
});
