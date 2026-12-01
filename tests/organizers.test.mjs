import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { handleApi } from '../server/api.mjs';
import { MemoryStore } from '../server/store.mjs';
import { FileStore } from '../server/file-store.mjs';

if (!globalThis.crypto) globalThis.crypto = webcrypto;
const MASTER = 'test-only-master-code-organizer-suite';
const PHRASE = 'test-only shared party codeword';

function harness({ store = new MemoryStore(), clock = Date.now(), env: overrides = {} } = {}) {
  const env = { HOST_KEY: MASTER, ...overrides };
  return {
    store, env,
    advance(ms) { clock += ms; },
    async request(method, path, body, token, extraHeaders = {}) {
      const request = new Request(new URL(path, 'https://game.example'), { method,
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '192.0.2.71', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extraHeaders },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const response = await handleApi(request, { store, env, now: clock, engineContext: { shuffle: values => values } });
      const text = await response.text();
      return { status: response.status, headers: response.headers, data: text ? JSON.parse(text) : null };
    },
  };
}
async function organizer(h, label = 'Team organizer', requestId = randomUUID(), masterCode = MASTER) {
  const result = await h.request('POST', '/api/organizers/create', { masterCode, label, requestId });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  return { ...result.data, requestId };
}
async function room(h, hostKey = MASTER, overrides = {}) {
  const result = await h.request('POST', '/api/rooms', { hostKey, title: 'Organizer party', name: 'Alex', passphrase: PHRASE, rules: { maxSteals: 3, finalSwap: true }, ...overrides });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  return result.data;
}
async function guest(h, party) {
  const result = await h.request('POST', `/api/rooms/${party.roomId}/join`, { name: 'Sam', passphrase: PHRASE });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  return result.data;
}
async function recover(h, party, hostKey = MASTER, overrides = {}) {
  return h.request('POST', `/api/rooms/${party.roomId}/recover-host`, { hostKey, passphrase: PHRASE, requestId: randomUUID(), ...overrides });
}
async function state(h, session) {
  const result = await h.request('GET', `/api/rooms/${session.roomId}`, undefined, session.token);
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return result.data.state;
}
async function act(h, session, action) {
  const current = await state(h, session);
  return h.request('POST', `/api/rooms/${session.roomId}/actions`, { requestId: randomUUID(), expectedVersion: current.version, ...action }, session.token);
}

test('only the master can list, create, or revoke organizer codes', async () => {
  const h = harness();
  const issued = await organizer(h);
  for (const masterCode of ['wrong', PHRASE, issued.code]) {
    assert.equal((await h.request('POST', '/api/organizers/list', { masterCode })).status, 403);
    assert.equal((await h.request('POST', '/api/organizers/create', { masterCode, label: 'No', requestId: randomUUID() })).status, 403);
    assert.equal((await h.request('POST', `/api/organizers/${issued.organizer.id}/revoke`, { masterCode })).status, 403);
  }
  assert.equal((await h.request('GET', `/api/organizers/list?masterCode=${MASTER}`)).status, 405);
  const missing = harness({ env: { HOST_KEY: '' } });
  assert.equal((await missing.request('POST', '/api/organizers/list', { masterCode: MASTER })).status, 503);
});

test('organizer creation returns only public metadata plus a code, and persists only its hash', async () => {
  const h = harness();
  const issued = await organizer(h, 'Platform team');
  assert.match(issued.code, /^weo_[a-f0-9]{64}$/);
  assert.deepEqual(Object.keys(issued.organizer).sort(), ['createdAt', 'id', 'label', 'revokedAt']);
  assert.equal(issued.organizer.revokedAt, null);
  const stored = await h.store.getOrganizer(issued.organizer.id);
  assert.match(stored.codeHash, /^[a-f0-9]{64}$/);
  assert.equal(stored.requestId, issued.requestId);
  assert.ok(!JSON.stringify(stored).includes(issued.code));
  assert.ok(!JSON.stringify(stored).includes(MASTER));
  const listed = await h.request('POST', '/api/organizers/list', { masterCode: MASTER });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.data.organizers, [issued.organizer]);
  assert.ok(!JSON.stringify(listed.data).includes(stored.codeHash));
  assert.ok(!JSON.stringify(listed.data).includes(issued.requestId));
  assert.equal(listed.headers.get('cache-control'), 'no-store, private');
});

test('active organizer can host and ownership stays private and cannot be supplied by the browser', async () => {
  const h = harness();
  const first = await organizer(h, 'First');
  const second = await organizer(h, 'Second');
  const party = await room(h, first.code, { organizerId: second.organizer.id });
  const saved = await h.store.getRoom(party.roomId);
  assert.equal(saved.organizerId, first.organizer.id);
  assert.ok(!JSON.stringify(party.state).includes(first.organizer.id));
  assert.ok(!JSON.stringify(party.state).includes(first.code));
  assert.ok(!Object.hasOwn(party.state, 'organizerId'));
  assert.ok(!JSON.stringify(saved).includes(first.code));
});

test('organizer recovery is scoped to its own parties even when other party codewords are known', async () => {
  const h = harness();
  const first = await organizer(h, 'First');
  const second = await organizer(h, 'Second');
  const own = await room(h, first.code);
  const other = await room(h, second.code);
  const masterParty = await room(h);
  assert.equal((await recover(h, other, first.code)).status, 403);
  assert.equal((await recover(h, masterParty, first.code)).status, 403);
  assert.equal((await recover(h, own, first.code, { passphrase: 'wrong party codeword' })).status, 403);
  const success = await recover(h, own, first.code);
  assert.equal(success.status, 200, JSON.stringify(success.data));
  assert.equal(success.data.playerId, own.playerId);
  assert.equal((await h.request('GET', `/api/rooms/${own.roomId}`, undefined, own.token)).status, 401);
  assert.equal((await state(h, success.data)).myId, own.playerId);
});

test('master creates parties and recovers organizer-owned and legacy parties', async () => {
  const h = harness();
  const issued = await organizer(h);
  const party = await room(h, issued.code);
  const member = await guest(h, party);
  const masterRecovery = await recover(h, party);
  assert.equal(masterRecovery.status, 200);
  assert.equal((await state(h, member)).myId, member.playerId);
  const legacy = await room(h);
  const legacyRecord = h.store.rooms.get(legacy.roomId);
  delete legacyRecord.organizerId;
  assert.equal((await recover(h, legacy, issued.code)).status, 403);
  assert.equal((await recover(h, legacy)).status, 200);
});

test('revocation stops new hosting and recovery without invalidating existing host or guest sessions', async () => {
  const h = harness();
  const issued = await organizer(h);
  const party = await room(h, issued.code);
  const member = await guest(h, party);
  assert.equal((await h.request('POST', `/api/organizers/${issued.organizer.id}/revoke`, { masterCode: MASTER })).status, 200);
  const denied = await h.request('POST', '/api/rooms', { hostKey: issued.code, title: 'No', name: 'Alex', passphrase: PHRASE });
  assert.equal(denied.status, 403);
  assert.equal((await recover(h, party, issued.code)).status, 403);
  assert.equal((await act(h, party, { type: 'gift', title: 'Host gift' })).status, 200);
  assert.equal((await act(h, member, { type: 'gift', title: 'Guest gift' })).status, 200);
  assert.equal((await act(h, party, { type: 'start' })).status, 200);
  assert.equal((await state(h, member)).phase, 'playing');
  assert.equal((await recover(h, party)).status, 200, 'master can still recover a revoked organizer’s room');
});

test('revocation is idempotent and preserves its original timestamp', async () => {
  const h = harness();
  const issued = await organizer(h);
  const first = await h.request('POST', `/api/organizers/${issued.organizer.id}/revoke`, { masterCode: MASTER });
  h.advance(5000);
  const second = await h.request('POST', `/api/organizers/${issued.organizer.id}/revoke`, { masterCode: MASTER });
  assert.equal(first.status, 200);
  assert.deepEqual(first.data, second.data);
  assert.ok(Number.isFinite(first.data.organizer.revokedAt));
  assert.equal((await h.request('POST', `/api/organizers/${'0'.repeat(24)}/revoke`, { masterCode: MASTER })).status, 404);
});

test('creation retries reproduce one code without persisting plaintext; conflicts and revoked retries fail', async () => {
  const h = harness();
  const requestId = randomUUID();
  const first = await organizer(h, 'Team', requestId);
  h.advance(2000);
  const second = await organizer(h, ' Team ', requestId);
  assert.deepEqual(second, first);
  assert.equal(h.store.organizers.size, 1);
  assert.equal((await h.request('POST', '/api/organizers/create', { masterCode: MASTER, label: 'Different', requestId })).status, 409);
  await h.request('POST', `/api/organizers/${first.organizer.id}/revoke`, { masterCode: MASTER });
  const revokedRetry = await h.request('POST', '/api/organizers/create', { masterCode: MASTER, label: 'Team', requestId });
  assert.equal(revokedRetry.status, 409);
  assert.equal(revokedRetry.data.error.code, 'organizer_revoked');
  assert.ok(!JSON.stringify(revokedRetry.data).includes(first.code));
});

test('concurrent identical creation requests converge on one code and one record', async () => {
  const h = harness();
  const requestId = randomUUID();
  const results = await Promise.all([organizer(h, 'Team', requestId), organizer(h, 'Team', requestId), organizer(h, 'Team', requestId)]);
  assert.deepEqual(results[0], results[1]);
  assert.deepEqual(results[1], results[2]);
  assert.equal(h.store.organizers.size, 1);
});

test('concurrent request ID reuse with different labels accepts only one intent', async () => {
  const h = harness();
  const requestId = randomUUID();
  const results = await Promise.all(['First', 'Second'].map(label => h.request('POST', '/api/organizers/create', { masterCode: MASTER, requestId, label })));
  assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
  assert.equal(h.store.organizers.size, 1);
});

test('lost organizer-creation response can be retried without producing another credential', async () => {
  const h = harness();
  const create = h.store.createOrganizer.bind(h.store);
  const requestId = randomUUID();
  h.store.createOrganizer = async record => { await create(record); throw new Error('Simulated lost commit response'); };
  const body = { masterCode: MASTER, label: 'Retry safely', requestId };
  assert.equal((await h.request('POST', '/api/organizers/create', body)).status, 500);
  h.store.createOrganizer = create;
  const retry = await h.request('POST', '/api/organizers/create', body);
  assert.equal(retry.status, 201);
  assert.equal(h.store.organizers.size, 1);
  await room(h, retry.data.code);
});

test('master rotation does not invalidate organizer codes but cannot replay an old derivation as a new code', async () => {
  const h = harness();
  const issued = await organizer(h);
  const replacementMaster = 'test-only-replacement-master';
  h.env.HOST_KEY = replacementMaster;
  await room(h, issued.code);
  const retry = await h.request('POST', '/api/organizers/create', { masterCode: replacementMaster, label: issued.organizer.label, requestId: issued.requestId });
  assert.equal(retry.status, 409);
  assert.equal(retry.data.error.code, 'organizer_code_unavailable');
  assert.equal((await h.request('POST', '/api/organizers/list', { masterCode: MASTER })).status, 403);
});

test('creation and recovery cannot commit if the organizer is revoked during the operation', async () => {
  const h = harness();
  const first = await organizer(h, 'Create race');
  const create = h.store.createRoom.bind(h.store);
  h.store.createRoom = async (record, organizerId) => {
    if (organizerId) await h.store.revokeOrganizer(organizerId, Date.now());
    return create(record, organizerId);
  };
  const denied = await h.request('POST', '/api/rooms', { hostKey: first.code, title: 'No race', name: 'Alex', passphrase: PHRASE });
  assert.equal(denied.status, 403);
  assert.equal(h.store.rooms.size, 0);
  h.store.createRoom = create;
  const second = await organizer(h, 'Recovery race');
  const party = await room(h, second.code);
  const version = (await state(h, party)).version;
  const save = h.store.saveRoom.bind(h.store);
  h.store.saveRoom = async (record, expectedVersion, organizerId) => {
    if (organizerId) await h.store.revokeOrganizer(organizerId, Date.now());
    return save(record, expectedVersion, organizerId);
  };
  assert.equal((await recover(h, party, second.code)).status, 403);
  assert.equal((await state(h, party)).version, version);
});

test('organizer recovery retries are idempotent, scoped, and refused once revoked', async () => {
  const h = harness();
  const issued = await organizer(h);
  const party = await room(h, issued.code);
  const requestId = randomUUID();
  const first = await recover(h, party, issued.code, { requestId });
  const retry = await recover(h, party, issued.code, { requestId });
  assert.equal(first.status, 200);
  assert.equal(retry.status, 200);
  assert.equal(first.data.token, retry.data.token);
  assert.equal(first.data.state.version, retry.data.state.version);
  assert.equal((await recover(h, party, MASTER, { requestId })).status, 409, 'a master retry cannot reuse another principal’s recovery request');
  await h.request('POST', `/api/organizers/${issued.organizer.id}/revoke`, { masterCode: MASTER });
  assert.equal((await recover(h, party, issued.code, { requestId })).status, 403);
  assert.equal((await state(h, first.data)).myId, party.playerId);
});

test('organizer labels and request identifiers have bounded validated input', async () => {
  const h = harness();
  for (const label of ['', 'x'.repeat(81), 'Two\nlines', 'A\tlabel']) {
    assert.equal((await h.request('POST', '/api/organizers/create', { masterCode: MASTER, label, requestId: randomUUID() })).status, 400);
  }
  for (const requestId of ['short', 'x'.repeat(97), 'bad/slash']) {
    assert.equal((await h.request('POST', '/api/organizers/create', { masterCode: MASTER, label: 'Valid', requestId })).status, 400);
  }
  assert.equal((await h.request('POST', '/api/organizers/list', { masterCode: 'x'.repeat(257) })).status, 403);
  assert.equal(h.store.organizers.size, 0);
});

test('master-management attempts are rate limited independently of player traffic', async () => {
  const h = harness();
  for (let count = 0; count < 60; count++) assert.equal((await h.request('POST', '/api/organizers/list', { masterCode: 'wrong' })).status, 403);
  const denied = await h.request('POST', '/api/organizers/list', { masterCode: 'wrong' });
  assert.equal(denied.status, 429);
  assert.ok(Number(denied.headers.get('retry-after')) > 0);
  assert.equal((await h.request('GET', '/api/health')).status, 200);
});

test('organizer registry bound includes revoked history and concurrent creation cannot exceed it', async () => {
  const h = harness();
  for (let number = 0; number < 999; number++) {
    const id = number.toString(16).padStart(24, '0');
    h.store.organizers.set(id, { id, label: `Past ${number}`, codeHash: id.padStart(64, '0'), requestId: `past-${id}`, createdAt: number, revokedAt: number + 1 });
  }
  const results = await Promise.all(['One', 'Two'].map(label => h.request('POST', '/api/organizers/create', { masterCode: MASTER, label, requestId: randomUUID() })));
  assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
  assert.equal(h.store.organizers.size, 1000);
  const list = await h.request('POST', '/api/organizers/list', { masterCode: MASTER });
  assert.equal(list.data.organizers.length, 1000);
  assert.ok(list.data.organizers.every(item => !Object.hasOwn(item, 'codeHash')));
});

test('file store preserves organizer creation, scoped rooms, revocation, and legacy file compatibility across restarts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'white-elephant-organizers-'));
  try {
    const path = join(directory, 'rooms.json');
    await writeFile(path, JSON.stringify({ schemaVersion: 1, rooms: [], limits: [] }));
    const first = harness({ store: await FileStore.open(path) });
    const issued = await organizer(first, 'Persistent organizer');
    const party = await room(first, issued.code);
    const second = harness({ store: await FileStore.open(path) });
    assert.equal((await second.request('POST', '/api/organizers/list', { masterCode: MASTER })).data.organizers[0].id, issued.organizer.id);
    assert.equal((await state(second, party)).myId, party.playerId);
    assert.equal((await recover(second, party, issued.code)).status, 200);
    assert.equal((await second.request('POST', `/api/organizers/${issued.organizer.id}/revoke`, { masterCode: MASTER })).status, 200);
    const third = harness({ store: await FileStore.open(path) });
    assert.equal((await recover(third, party, issued.code)).status, 403);
    assert.equal((await recover(third, party)).status, 200);
    const disk = await readFile(path, 'utf8');
    assert.ok(!disk.includes(issued.code));
    assert.ok(!disk.includes(MASTER));
    assert.ok(!disk.includes(PHRASE));
  } finally {
    const target = resolve(directory);
    assert.ok(target.startsWith(resolve(tmpdir()) + sep));
    assert.ok(target.split(sep).at(-1).startsWith('white-elephant-organizers-'));
    await rm(target, { recursive: true, force: true });
  }
});

test('file-store rollback includes organizer records when persistence fails', async () => {
  const store = new FileStore(join(tmpdir(), 'white-elephant-unused-organizer-rollback.json'));
  store.flush = async () => {};
  const original = { id: 'one', label: 'One', codeHash: 'one', requestId: 'request-one', createdAt: 1, revokedAt: null };
  assert.equal(await store.createOrganizer(original), true);
  store.flush = async () => { throw new Error('Simulated disk failure'); };
  await assert.rejects(store.revokeOrganizer('one', 2), /Simulated disk failure/);
  assert.deepEqual(await store.getOrganizer('one'), original);
  await assert.rejects(store.createOrganizer({ ...original, id: 'two', codeHash: 'two', requestId: 'request-two' }), /Simulated disk failure/);
  assert.equal(await store.getOrganizer('two'), null);
});
