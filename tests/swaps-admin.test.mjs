import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createGame } from '../shared/game.mjs';
import { handleApi } from '../server/api.mjs';
import { MemoryStore } from '../server/store.mjs';
import { FileStore } from '../server/file-store.mjs';

if (!globalThis.crypto) globalThis.crypto = webcrypto;
const MASTER = 'test-only-swap-admin-master';
const NOW = 1_796_140_800_000;
const ORGANIZER_A = 'a'.repeat(24);
const ORGANIZER_B = 'b'.repeat(24);
const HOST_TOKEN = 'c'.repeat(64);
const idFor = number => number.toString(16).padStart(24, '0');

function harness(store = new MemoryStore()) {
  let now = NOW;
  return {
    store,
    advance(ms) { now += ms; },
    async request(method, path, body, token) {
      const request = new Request(`https://game.example${path}`, { method,
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '192.0.2.91', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const response = await handleApi(request, { store, env: { HOST_KEY: MASTER }, now });
      const text = await response.text();
      return { status: response.status, headers: response.headers, text, data: response.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : null };
    },
  };
}
async function list(h, options = {}) {
  return h.request('POST', '/api/organizers/swaps', { masterCode: MASTER, ...options });
}
async function exportSwap(h, id, masterCode = MASTER) {
  return h.request('POST', `/api/organizers/swaps/${id}/export`, { masterCode });
}
async function seed(h, number, options = {}) {
  const id = idFor(number);
  const game = createGame({ id, title: `Swap ${number}`, hostId: 'host', hostName: '+Alex', rules: {} });
  game.players.push({ id: 'guest', name: '-Sam' });
  game.gifts.push({ id: `gift-${number}`, submittedBy: 'host', title: 'SECRET_UNOPENED_GIFT', description: 'SECRET_DESCRIPTION', url: 'https://example.com/SECRET_LINK', imageUrl: 'https://example.com/SECRET_PHOTO', opened: false, ownerId: null, stealCount: 0 });
  game.phase = options.phase || 'lobby';
  game.paused = options.paused ?? false;
  const hostHash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(HOST_TOKEN))), byte => byte.toString(16).padStart(2, '0')).join('');
  const record = {
    id, createdAt: options.createdAt ?? NOW, expiresAt: options.expiresAt ?? NOW + 90 * 86_400_000,
    version: 7, game, auth: { passphrase: { hash: 'SECRET_PASSPHRASE_HASH' }, players: { host: hostHash } },
    requests: [{ id: 'SECRET_REQUEST_ID' }], photos: { secret: { key: 'SECRET_STORAGE_KEY' } },
    ...(options.legacy ? {} : { organizerId: options.organizerId ?? null }),
    ...(options.presentationEndsAt === undefined ? {} : { presentation: { endsAt: options.presentationEndsAt } }),
  };
  assert.equal(await h.store.createRoom(record), true);
  return record;
}

test('swap inspection and export require master code even with an existing host session', async () => {
  const h = harness();
  const room = await seed(h, 1, { phase: 'finished' });
  for (const masterCode of [undefined, 'wrong', 'weo_' + 'a'.repeat(64)]) {
    assert.equal((await list(h, { masterCode })).status, 403);
    assert.equal((await h.request('POST', `/api/organizers/swaps/${room.id}/export`, { masterCode })).status, 403);
  }
  assert.equal((await h.request('POST', '/api/organizers/swaps', {}, HOST_TOKEN)).status, 403);
  assert.equal((await h.request('POST', `/api/organizers/swaps/${room.id}/export`, {}, HOST_TOKEN)).status, 403);
  assert.equal((await h.request('GET', '/api/organizers/swaps')).status, 405);
  assert.equal((await h.request('GET', `/api/organizers/swaps/${room.id}/export?masterCode=${MASTER}`)).status, 405);
});

test('lists all retained swaps including legacy, master, active and revoked organizer groups', async () => {
  const h = harness();
  await h.store.createOrganizer({ id: ORGANIZER_A, label: 'Active', codeHash: 'a', requestId: 'request-active', createdAt: NOW, revokedAt: null });
  await h.store.createOrganizer({ id: ORGANIZER_B, label: 'Revoked', codeHash: 'b', requestId: 'request-revoked', createdAt: NOW, revokedAt: NOW });
  await seed(h, 1, { legacy: true });
  await seed(h, 2);
  await seed(h, 3, { organizerId: ORGANIZER_A });
  await seed(h, 4, { organizerId: ORGANIZER_B });
  assert.deepEqual((await list(h)).data.swaps.map(row => row.id), [4, 3, 2, 1].map(idFor));
  assert.deepEqual((await list(h, { organizerId: null })).data.swaps.map(row => row.id), [2, 1].map(idFor));
  assert.deepEqual((await list(h, { organizerId: ORGANIZER_A })).data.swaps.map(row => row.id), [idFor(3)]);
  assert.deepEqual((await list(h, { organizerId: ORGANIZER_B })).data.swaps.map(row => row.id), [idFor(4)]);
  assert.deepEqual((await list(h, { organizerId: 'f'.repeat(24) })).data.swaps, []);
});

test('list projection includes counts and status but no gifts, participants, credentials, or internal records', async () => {
  const h = harness();
  await seed(h, 1);
  h.store.getRoom = () => { throw new Error('The list must not fetch complete room payloads'); };
  const result = await list(h);
  assert.equal(result.status, 200);
  assert.deepEqual(Object.keys(result.data.swaps[0]).sort(), ['canExport', 'createdAt', 'expiresAt', 'giftCount', 'id', 'organizerId', 'paused', 'phase', 'playerCount', 'status', 'title']);
  assert.equal(result.data.swaps[0].playerCount, 2);
  assert.equal(result.data.swaps[0].giftCount, 1);
  assert.equal(result.data.swaps[0].status, 'waiting');
  assert.equal(result.data.swaps[0].canExport, false);
  assert.ok(!result.text.includes('SECRET_'));
  assert.ok(!result.text.includes('+Alex'));
  assert.ok(!result.text.includes(HOST_TOKEN));
  assert.equal(result.headers.get('cache-control'), 'no-store, private');
});

test('expired and exactly-expiring swaps are omitted from every group and unavailable for export', async () => {
  const h = harness();
  const expired = await seed(h, 1, { phase: 'finished', expiresAt: NOW - 1 });
  await seed(h, 2, { phase: 'finished', expiresAt: NOW, organizerId: ORGANIZER_A });
  await seed(h, 3, { expiresAt: NOW + 1 });
  assert.deepEqual((await list(h)).data.swaps.map(row => row.id), [idFor(3)]);
  assert.deepEqual((await list(h, { organizerId: ORGANIZER_A })).data.swaps, []);
  assert.equal((await exportSwap(h, expired.id)).status, 404);
  h.advance(1);
  assert.deepEqual((await list(h)).data.swaps, []);
});

test('status distinguishes waiting, playing, final, chaos, paused, finishing, and complete', async () => {
  const h = harness();
  const scenarios = [
    ['waiting', { phase: 'lobby' }], ['playing', { phase: 'playing' }], ['final', { phase: 'final' }],
    ['chaos', { phase: 'chaos' }], ['paused', { phase: 'chaos', paused: true }],
    ['finishing', { phase: 'finished', presentationEndsAt: NOW + 1 }], ['complete', { phase: 'finished', presentationEndsAt: NOW }],
  ];
  for (let index = 0; index < scenarios.length; index++) await seed(h, index + 1, scenarios[index][1]);
  const rows = (await list(h)).data.swaps;
  for (let index = 0; index < scenarios.length; index++) {
    const row = rows.find(value => value.id === idFor(index + 1));
    assert.equal(row.status, scenarios[index][0]);
    assert.equal(row.canExport, row.status === 'complete');
  }
});

test('50-row keyset pagination orders tied timestamps by descending ID without duplicates', async () => {
  const h = harness();
  for (let number = 1; number <= 123; number++) await seed(h, number);
  const first = await list(h);
  assert.equal(first.data.swaps.length, 50);
  assert.match(first.data.nextCursor, /^[A-Za-z0-9_-]+$/);
  // A newly created swap belongs before the cursor and must not shift page two.
  await seed(h, 1000, { createdAt: NOW + 1 });
  const second = await list(h, { cursor: first.data.nextCursor });
  const third = await list(h, { cursor: second.data.nextCursor });
  assert.equal(second.data.swaps.length, 50);
  assert.equal(third.data.swaps.length, 23);
  assert.equal(third.data.nextCursor, null);
  const ids = [...first.data.swaps, ...second.data.swaps, ...third.data.swaps].map(row => row.id);
  assert.deepEqual(ids, Array.from({ length: 123 }, (_, index) => idFor(123 - index)));
  assert.equal(new Set(ids).size, 123);
});

test('creation time takes precedence over ID and exactly 50 rows have no next cursor', async () => {
  const h = harness();
  for (let number = 1; number <= 50; number++) await seed(h, number, { createdAt: NOW - number });
  const result = await list(h);
  assert.deepEqual(result.data.swaps.map(row => row.id), Array.from({ length: 50 }, (_, index) => idFor(index + 1)));
  assert.equal(result.data.nextCursor, null);
});

test('cursor schema is validated and cursors cannot be reused across organizer filters', async () => {
  const h = harness();
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const invalid = [null, '', '%%%', 'a'.repeat(257), encode([1, -1, idFor(1), 'all']), encode([1, NOW, 'wrong', 'all']),
    encode([1, String(NOW), idFor(1), 'all']), encode([2, NOW, idFor(1), 'all']), encode([1, NOW, idFor(1), 'all', 'extra'])];
  for (const cursor of invalid) {
    const response = await list(h, { cursor });
    assert.equal(response.status, 400, String(cursor));
    assert.equal(response.data.error.code, 'invalid_cursor');
  }
  const allCursor = encode([1, NOW, idFor(1), 'all']);
  assert.equal((await list(h, { organizerId: null, cursor: allCursor })).status, 400);
  assert.equal((await list(h, { organizerId: ORGANIZER_A, cursor: allCursor })).status, 400);
  for (const organizerId of ['', 'unknown', 7, {}, [], 'a'.repeat(25)]) assert.equal((await list(h, { organizerId })).status, 400);
});

test('master export uses identical safe CSV as host export and does not take over or mutate room sessions', async () => {
  const h = harness();
  const room = await seed(h, 1, { phase: 'finished', organizerId: ORGANIZER_B });
  room.game.gifts[0].title = '=HYPERLINK("https://example.com")';
  room.game.gifts[0].ownerId = 'guest';
  h.store.rooms.set(room.id, structuredClone(room));
  const before = JSON.stringify(await h.store.getRoom(room.id));
  const admin = await exportSwap(h, room.id);
  const host = await h.request('GET', `/api/rooms/${room.id}/export`, undefined, HOST_TOKEN);
  assert.equal(admin.status, 200);
  assert.equal(host.status, 200);
  assert.equal(admin.text, host.text);
  assert.match(admin.headers.get('content-type'), /text\/csv/);
  assert.match(admin.headers.get('content-disposition'), /attachment/);
  assert.match(admin.text, /"'=HYPERLINK\(""https:\/\/example\.com""\)"/);
  assert.ok(admin.text.includes('"\'+Alex"'));
  assert.ok(admin.text.includes('"\'-Sam"'));
  assert.equal(JSON.stringify(await h.store.getRoom(room.id)), before);
  assert.equal((await h.request('GET', `/api/rooms/${room.id}`, undefined, HOST_TOKEN)).status, 200);
  assert.ok(!admin.text.includes('SECRET_PASSPHRASE_HASH'));
});

test('both export routes block unfinished games and completed games whose presentation is still active', async () => {
  const h = harness();
  const waiting = await seed(h, 1);
  assert.equal((await exportSwap(h, waiting.id)).data.error.code, 'not_finished');
  const finishing = await seed(h, 2, { phase: 'finished', presentationEndsAt: NOW + 10 });
  const before = JSON.stringify(await h.store.getRoom(finishing.id));
  const blocked = await exportSwap(h, finishing.id);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.error.code, 'presentation_in_progress');
  assert.equal((await h.request('GET', `/api/rooms/${finishing.id}/export`, undefined, HOST_TOKEN)).status, 409);
  h.advance(10);
  assert.equal((await exportSwap(h, finishing.id)).status, 200);
  assert.equal((await list(h)).data.swaps.find(row => row.id === finishing.id).canExport, true);
  assert.equal(JSON.stringify(await h.store.getRoom(finishing.id)), before);
  assert.equal((await exportSwap(h, idFor(999))).status, 404);
});

test('inspection and export reuse the master-management rate limit', async () => {
  const h = harness();
  const room = await seed(h, 1, { phase: 'finished' });
  for (let count = 0; count < 60; count++) assert.equal((await list(h, { masterCode: 'wrong' })).status, 403);
  const blocked = await exportSwap(h, room.id);
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
});

test('FileStore swap metadata survives restart and inspection leaves saved room data unchanged', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'white-elephant-swap-admin-'));
  try {
    const path = join(directory, 'rooms.json');
    const first = harness(await FileStore.open(path));
    await seed(first, 1, { legacy: true });
    await seed(first, 2, { organizerId: ORGANIZER_A });
    const expected = await first.store.listSwapMetadata({ now: NOW });
    const second = harness(await FileStore.open(path));
    assert.deepEqual(await second.store.listSwapMetadata({ now: NOW }), expected);
    const before = await second.store.getRoom(idFor(2));
    assert.deepEqual((await list(second, { organizerId: ORGANIZER_A })).data.swaps.map(row => row.id), [idFor(2)]);
    assert.deepEqual(await second.store.getRoom(idFor(2)), before);
  } finally {
    const target = resolve(directory);
    assert.ok(target.startsWith(resolve(tmpdir()) + sep));
    assert.ok(target.split(sep).at(-1).startsWith('white-elephant-swap-admin-'));
    await rm(target, { recursive: true, force: true });
  }
});
