import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { handleApi } from '../server/api.mjs';
import { MemoryStore } from '../server/store.mjs';
import { FileStore } from '../server/file-store.mjs';

if (!globalThis.crypto) globalThis.crypto = webcrypto;
const HOST_KEY = 'test-only-host-key-that-is-not-a-production-secret';
const PHRASE = 'test only festive penguins';

function harness({ store = new MemoryStore(), env = {}, now = () => Date.now() } = {}) {
  let elapsed = 0;
  return {
    store,
    advanceTo(deadline) { elapsed = Math.max(elapsed, deadline - now()); },
    async request(method, path, body, token, extraHeaders = {}) {
      const headers = { 'Content-Type': 'application/json', 'cf-connecting-ip': '192.0.2.10', ...extraHeaders };
      if (token) headers.Authorization = `Bearer ${token}`;
      const request = new Request(`https://game.example${path}`, { method, headers, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
      const response = await handleApi(request, { store, env: { HOST_KEY, ALLOWED_ORIGINS: 'https://team.example', ...env }, now: now() + elapsed, engineContext: { shuffle: values => values } });
      const text = await response.text();
      return { status: response.status, headers: response.headers, data: response.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : text };
    },
  };
}

async function create(h, overrides = {}) {
  const result = await h.request('POST', '/api/rooms', { hostKey: HOST_KEY, name: 'Alex', title: 'Team party', passphrase: PHRASE, rules: { maxSteals: 3, finalSwap: true }, ...overrides });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  return result.data;
}

async function guest(h, host, name = 'Sam') {
  const result = await h.request('POST', `/api/rooms/${host.roomId}/join`, { name, passphrase: PHRASE });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  return result.data;
}

async function recoverHost(h, host, overrides = {}) {
  return h.request('POST', `/api/rooms/${host.roomId}/recover-host`, {
    hostKey: HOST_KEY, passphrase: PHRASE, requestId: randomUUID(), ...overrides,
  });
}

async function state(h, session) {
  const result = await h.request('GET', `/api/rooms/${session.roomId}`, undefined, session.token);
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return result.data.state;
}

async function act(h, session, action, options = {}) {
  const current = options.version ?? (await state(h, session)).version;
  const result = await h.request('POST', `/api/rooms/${session.roomId}/actions`, { requestId: options.requestId ?? randomUUID(), expectedVersion: current, ...action }, session.token);
  // Existing game-flow tests move to the end of each presentation without a
  // real sleep. Timing tests opt out and exercise the locked interval itself.
  if (options.wait !== false && result.status === 200 && ['open', 'steal'].includes(action.type) && result.data.state.presentation) {
    h.advanceTo(result.data.state.presentation.endsAt);
    result.data.state = await state(h, session);
  }
  return result;
}

async function ready(h, overrides = {}) {
  const host = await create(h, overrides);
  const player = await guest(h, host);
  assert.equal((await act(h, host, { type: 'gift', title: 'A secret host gift', description: 'Secret host description', url: 'https://example.com/host-secret', imageUrl: 'https://example.com/host-secret.png' })).status, 200);
  assert.equal((await act(h, player, { type: 'gift', title: 'A secret guest gift', description: 'Secret guest description', url: 'https://example.com/guest-secret', imageUrl: 'https://example.com/guest-secret.png' })).status, 200);
  return { host, player };
}

test('all viewers share a persisted opening deadline, and neither guests nor host proxies can move early', async () => {
  const h = harness({ now: () => 10000 });
  const { host, player } = await ready(h);
  await act(h, host, { type: 'start' });
  const before = await state(h, host);
  const options = { wait: false, requestId: randomUUID(), version: before.version };
  const move = { type: 'open', giftId: before.gifts[0].id };
  const opened = await act(h, host, move, options);
  const pending = opened.data.state;
  assert.equal(pending.presentation.startsAt, 12000);
  assert.equal(pending.presentation.endsAt, 15000);
  assert.equal(pending.gifts[0].opened, false, 'The board must not spoil the reveal.');
  assert.equal(pending.gifts[0].title, null);
  assert.equal(pending.activePlayerId, before.activePlayerId);
  assert.deepEqual(pending.history, before.history);
  const guestView = await h.request('GET', `/api/rooms/${host.roomId}`, undefined, player.token, { Origin: 'https://team.example' });
  assert.deepEqual(guestView.data.state.presentation, pending.presentation);
  assert.ok(guestView.headers.get('access-control-expose-headers').includes('X-Server-Time'));
  assert.equal(guestView.headers.get('x-server-received'), '10000');
  assert.ok(Number(guestView.headers.get('x-server-time')) >= 10000);
  assert.ok(!JSON.stringify(pending.presentation).includes('guest-secret'));
  const stored = await h.store.getRoom(host.roomId);
  assert.equal(stored.game.gifts[0].opened, true, 'The committed move survives host loss.');
  h.advanceTo(14999);
  assert.deepEqual((await act(h, host, move, options)).data.state.presentation, pending.presentation, 'A duplicate cannot extend the deadline.');
  for (const [session, action] of [[player, { type: 'open', giftId: before.gifts[1].id }],
    [host, { type: 'open', giftId: before.gifts[1].id, asPlayerId: player.playerId }], [host, { type: 'pass' }]]) {
    const denied = await act(h, session, action, { wait: false });
    assert.equal(denied.status, 409);
    assert.equal(denied.data.error.code, 'presentation_in_progress');
  }
  assert.equal((await state(h, host)).version, pending.version);
  h.advanceTo(15000);
  const released = await state(h, player);
  assert.equal(released.presentation, null);
  assert.equal(released.version, pending.version, 'Time releases the presentation without a new write.');
  assert.equal(released.activePlayerId, player.playerId);
  assert.equal(released.gifts[0].ownerId, host.playerId);
  assert.equal((await act(h, player, { type: 'steal', giftId: before.gifts[0].id }, { wait: false })).status, 200);
});

test('steal timing survives host recovery and pause, while undo cancels the hold', async () => {
  const h = harness({ now: () => 20000 });
  const { host, player } = await ready(h);
  await act(h, host, { type: 'start' });
  const giftId = (await state(h, host)).gifts[0].id;
  await act(h, host, { type: 'open', giftId });
  const stolen = await act(h, player, { type: 'steal', giftId }, { wait: false });
  const pending = stolen.data.state.presentation;
  assert.equal(pending.event.kind, 'steal');
  assert.equal(pending.event.nextPlayerId, host.playerId);
  assert.equal(stolen.data.state.gifts[0].ownerId, host.playerId);
  const recovered = (await recoverHost(h, host)).data;
  assert.deepEqual(recovered.state.presentation, pending);
  assert.deepEqual((await act(h, recovered, { type: 'pause' })).data.state.presentation, pending);
  h.advanceTo(pending.endsAt);
  assert.equal((await state(h, player)).paused, true);
  assert.equal((await state(h, player)).presentation, null);
  assert.equal((await act(h, recovered, { type: 'open', giftId: recovered.state.gifts[1].id })).status, 409);
  await act(h, recovered, { type: 'resume' });
  await act(h, recovered, { type: 'undo' });
  const again = await act(h, player, { type: 'steal', giftId }, { wait: false });
  assert.notEqual(again.data.state.presentation.id, pending.id);
  const undone = await act(h, recovered, { type: 'undo' });
  assert.equal(undone.data.state.presentation, null);
  assert.equal(undone.data.state.gifts[0].ownerId, host.playerId);
  assert.equal((await act(h, player, { type: 'open', giftId: undone.data.state.gifts[1].id }, { wait: false })).status, 200);
  const ended = await act(h, recovered, { type: 'end' });
  assert.equal(ended.data.state.presentation, null);
  assert.equal(ended.data.state.phase, 'finished');
});

test('final and Chaos swaps hold both ownership changes and results until the deadline', async () => {
  for (const finishMode of ['classic', 'chaos']) {
    const h = harness({ now: () => 30000 });
    const { host, player } = await ready(h, { rules: { finishMode, maxSteals: 1, finalSwap: true } });
    await act(h, host, { type: 'start' });
    const ids = (await state(h, host)).gifts.map(gift => gift.id);
    await act(h, host, { type: 'open', giftId: ids[0] });
    await act(h, player, { type: 'open', giftId: ids[1] });
    const swapped = (await act(h, host, { type: 'steal', giftId: ids[1] }, { wait: false })).data.state;
    assert.equal(swapped.presentation.event.kind, 'swap');
    assert.equal(swapped.presentation.event.moves.length, 2);
    const presentation = swapped.presentation;
    assert.equal(presentation.event.moves[0].toId, host.playerId, 'The chosen gift arrives first.');
    assert.equal(presentation.event.moves[1].fromId, host.playerId, 'The initiator sends their gift back second.');
    assert.equal(presentation.secondTransferAt - presentation.startsAt, 1800);
    assert.equal(presentation.revealsAt - presentation.startsAt, 3200);
    assert.equal(presentation.endsAt - presentation.startsAt, 5000);
    assert.equal(swapped.presentation.event.finished, true);
    assert.equal(swapped.phase, finishMode === 'classic' ? 'final' : 'chaos');
    assert.deepEqual(swapped.results, []);
    assert.equal(swapped.gifts[0].ownerId, host.playerId);
    assert.equal((await h.request('GET', `/api/rooms/${host.roomId}/export`, undefined, host.token)).status, 409);
    for (const time of [presentation.secondTransferAt, presentation.revealsAt, presentation.endsAt - 1]) {
      h.advanceTo(time);
      const held = await state(h, player);
      assert.deepEqual(held.results, []);
      assert.equal(held.gifts[0].ownerId, host.playerId);
      const denied = await act(h, host, { type: 'steal', giftId: ids[1] }, { wait: false });
      assert.equal(denied.status, 409);
      assert.equal(denied.data.error.code, 'presentation_in_progress');
    }
    h.advanceTo(swapped.presentation.endsAt);
    const ended = await state(h, player);
    assert.equal(ended.phase, 'finished');
    assert.equal(ended.gifts[0].ownerId, player.playerId);
    assert.equal(ended.presentation, null);
    assert.equal((await h.request('GET', `/api/rooms/${host.roomId}/export`, undefined, host.token)).status, 200);
  }
});

test('production creation fails closed without host key and rejects wrong credentials', async () => {
  const missing = harness({ env: { HOST_KEY: '' } });
  assert.equal((await missing.request('POST', '/api/rooms', {})).status, 503);
  const h = harness();
  const denied = await h.request('POST', '/api/rooms', { hostKey: 'wrong' });
  assert.equal(denied.status, 403);
  assert.equal(denied.data.error.code, 'invalid_host_key');
  assert.ok(![...h.store.limits.keys()].some(key => key.startsWith('create:global:')), 'Invalid host keys must not exhaust the global create allowance.');
});

test('malformed party rules return validation errors rather than server errors', async () => {
  const h = harness();
  for (const rules of [null, [], 'classic', true]) {
    const response = await h.request('POST', '/api/rooms', { hostKey: HOST_KEY, title: 'Party', name: 'Alex', passphrase: PHRASE, rules });
    assert.equal(response.status, 400);
    assert.equal(response.data.error.code, 'invalid_rules');
  }
});

test('the API rejects invalid finish modes and defaults older clients to classic', async () => {
  const h = harness();
  for (const finishMode of ['wild', null, true, {}]) {
    const response = await h.request('POST', '/api/rooms', { hostKey: HOST_KEY, title: 'Party', name: 'Alex', passphrase: PHRASE, rules: { finishMode } });
    assert.equal(response.status, 400);
    assert.equal(response.data.error.code, 'INVALID_RULES');
  }
  const host = await create(h);
  assert.equal(host.state.rules.finishMode, 'classic');
  assert.equal(host.state.rules.finalSwap, true);
});

test('a Chaos party preserves auth, retries, host recovery and controls through the final swaps', async () => {
  const h = harness();
  const { host: originalHost, player } = await ready(h, { rules: { maxSteals: 2, finishMode: 'chaos', finalSwap: false } });
  assert.equal((await state(h, player)).rules.finishMode, 'chaos');
  assert.ok(!JSON.stringify(await state(h, player)).includes('host-secret'));
  await act(h, originalHost, { type: 'start' });
  const giftIds = (await state(h, originalHost)).gifts.map(gift => gift.id);
  await act(h, originalHost, { type: 'open', giftId: giftIds[0] });
  await act(h, player, { type: 'open', giftId: giftIds[1] });
  const before = await state(h, originalHost);
  assert.equal(before.phase, 'chaos');
  const recovery = await recoverHost(h, originalHost);
  assert.equal(recovery.status, 200);
  const host = recovery.data;
  assert.equal(host.state.phase, 'chaos');
  assert.deepEqual(host.state.gifts, before.gifts);
  assert.equal((await h.request('GET', `/api/rooms/${host.roomId}`, undefined, originalHost.token)).status, 401);
  assert.equal((await state(h, player)).phase, 'chaos');
  assert.equal((await act(h, host, { type: 'pass' })).status, 409);
  assert.equal((await act(h, player, { type: 'steal', giftId: giftIds[1], asPlayerId: host.playerId })).status, 403);
  const options = { requestId: randomUUID(), version: host.state.version };
  const action = { type: 'steal', giftId: giftIds[1] };
  const swapped = await act(h, host, action, options);
  const replay = await act(h, host, action, options);
  assert.equal(swapped.status, 200);
  assert.equal(replay.status, 200);
  assert.equal(replay.data.state.version, swapped.data.state.version);
  assert.deepEqual(replay.data.state.gifts.map(gift => gift.stealCount), [1, 1]);
  assert.equal(replay.data.state.activePlayerId, player.playerId);
  assert.equal((await act(h, host, { type: 'pause' })).status, 200);
  assert.equal((await act(h, player, { type: 'steal', giftId: giftIds[1] })).status, 409);
  assert.equal((await act(h, host, { type: 'resume' })).status, 200);
  // An absent guest can still finish their mandatory Chaos turn through the host.
  const finished = await act(h, host, { type: 'steal', giftId: giftIds[1], asPlayerId: player.playerId });
  assert.equal(finished.status, 200);
  assert.equal(finished.data.state.phase, 'finished');
  assert.ok(finished.data.state.gifts.every(gift => gift.locked && gift.stealCount === 2));
  assert.equal(new Set(finished.data.state.results.map(result => result.winnerId)).size, 2);
  const undo = await act(h, host, { type: 'undo' });
  assert.equal(undo.data.state.phase, 'chaos');
  assert.equal(undo.data.state.activePlayerId, player.playerId);
  assert.deepEqual(undo.data.state.gifts.map(gift => gift.stealCount), [1, 1]);
  assert.equal((await act(h, player, { type: 'steal', giftId: giftIds[1] })).data.state.phase, 'finished');
  const csv = await h.request('GET', `/api/rooms/${host.roomId}/export`, undefined, host.token);
  assert.equal(csv.status, 200);
  assert.ok(csv.data.includes('A secret host gift'));
});

test('rooms require bearer sessions and conceal other players gift details', async () => {
  const h = harness();
  const { host, player } = await ready(h);
  const anonymous = await h.request('GET', `/api/rooms/${host.roomId}`);
  assert.equal(anonymous.status, 401);
  const hostState = await state(h, host);
  const guestState = await state(h, player);
  assert.equal(hostState.myGift.title, 'A secret host gift');
  assert.equal(guestState.myGift.title, 'A secret guest gift');
  assert.ok(!JSON.stringify(hostState).includes('guest-secret'));
  assert.ok(!JSON.stringify(hostState).includes('A secret guest gift'));
  assert.ok(!JSON.stringify(guestState).includes('host-secret'));
  assert.ok(hostState.gifts.every(gift => gift.title === null && gift.submittedBy === null));
  const record = await h.store.getRoom(host.roomId);
  const internal = JSON.stringify(record);
  assert.ok(!internal.includes(PHRASE));
  assert.ok(!internal.includes(host.token));
  assert.ok(!internal.includes(player.token));
  assert.ok(!JSON.stringify(hostState).includes(record.auth.passphrase.hash));
});

test('joining requires passphrase, rejects duplicate names, and freezes after start', async () => {
  const h = harness();
  const { host } = await ready(h);
  assert.equal((await h.request('POST', `/api/rooms/${host.roomId}/join`, { name: 'Jamie', passphrase: 'incorrect codeword' })).status, 401);
  const duplicate = await h.request('POST', `/api/rooms/${host.roomId}/join`, { name: 'aLeX', passphrase: PHRASE });
  assert.ok(duplicate.status >= 400);
  assert.equal((await act(h, host, { type: 'start' })).status, 200);
  assert.ok((await h.request('POST', `/api/rooms/${host.roomId}/join`, { name: 'Jamie', passphrase: PHRASE })).status >= 400);
});

test('only the host can administer a room and clients cannot invoke trusted joins', async () => {
  const h = harness();
  const { host, player } = await ready(h);
  assert.equal((await act(h, player, { type: 'start' })).status, 403);
  assert.equal((await act(h, player, { type: 'recover', playerId: host.playerId })).status, 403);
  assert.equal((await act(h, host, { type: 'join', playerId: 'injected', name: 'Intruder' })).status, 400);
});

test('stale writes fail without overwriting newer submissions', async () => {
  const h = harness();
  const host = await create(h);
  const player = await guest(h, host);
  const version = (await state(h, host)).version;
  const first = await act(h, host, { type: 'gift', title: 'First gift' }, { version });
  assert.equal(first.status, 200);
  const stale = await act(h, player, { type: 'gift', title: 'Second gift' }, { version });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.error.code, 'version_conflict');
  assert.equal((await state(h, host)).myGift.title, 'First gift');
  assert.equal((await act(h, player, { type: 'gift', title: 'Second gift' })).status, 200);
  assert.equal((await state(h, host)).players.filter(p => p.giftSubmitted).length, 2);
});

test('retrying a command is idempotent even with its original stale version', async () => {
  const h = harness();
  const host = await create(h);
  const requestId = randomUUID();
  const action = { type: 'gift', title: 'Gift once' };
  const first = await act(h, host, action, { requestId, version: 0 });
  const replay = await act(h, host, action, { requestId, version: 0 });
  assert.equal(first.status, 200);
  assert.equal(replay.status, 200);
  assert.equal(replay.data.state.version, first.data.state.version);
  assert.equal(replay.data.state.gifts.length, 1);
  assert.equal((await act(h, host, { type: 'gift', title: 'Different command' }, { requestId, version: 0 })).status, 409);
});

test('concurrent different writes resolve with one winner and one stale rejection', async () => {
  const h = harness();
  const host = await create(h);
  const player = await guest(h, host);
  const version = (await state(h, host)).version;
  const outcomes = await Promise.all([
    act(h, host, { type: 'gift', title: 'One' }, { version }),
    act(h, player, { type: 'gift', title: 'Two' }, { version }),
  ]);
  assert.deepEqual(outcomes.map(outcome => outcome.status).sort(), [200, 409]);
  assert.equal((await state(h, host)).version, version + 1);
});

test('concurrent retries of one write commit only once', async () => {
  const h = harness();
  const host = await create(h);
  const options = { requestId: randomUUID(), version: 0 };
  const results = await Promise.all([
    act(h, host, { type: 'gift', title: 'Once' }, options),
    act(h, host, { type: 'gift', title: 'Once' }, options),
  ]);
  assert.deepEqual(results.map(result => result.status), [200, 200]);
  assert.equal((await state(h, host)).version, 1);
});

test('concurrent joins preserve both participants', async () => {
  const h = harness();
  const host = await create(h);
  const outcomes = await Promise.all([guest(h, host, 'Jamie'), guest(h, host, 'Riley')]);
  assert.equal(outcomes.length, 2);
  assert.equal((await state(h, host)).players.length, 3);
});

test('guest recovery rotates a guest session and safely retries without storing raw tokens', async () => {
  const h = harness();
  const host = await create(h);
  const player = await guest(h, host);
  const options = { requestId: randomUUID(), version: (await state(h, host)).version };
  const action = { type: 'recover', playerId: player.playerId };
  const result = await act(h, host, action, options);
  assert.equal(result.status, 200);
  assert.equal((await h.request('GET', `/api/rooms/${host.roomId}`, undefined, player.token)).status, 401);
  assert.equal((await state(h, { ...player, token: result.data.recoveryToken })).myId, player.playerId);
  const replay = await act(h, host, action, options);
  assert.equal(replay.status, 200);
  assert.equal(replay.data.recoveryToken, result.data.recoveryToken);
  assert.ok(!JSON.stringify(await h.store.getRoom(host.roomId)).includes(result.data.recoveryToken));
  assert.equal((await act(h, host, { type: 'recover', playerId: host.playerId })).status, 400);
});

test('host recovery requires both credentials, not a guest session or the party codeword alone', async () => {
  const h = harness();
  const { host, player } = await ready(h);
  const before = await h.store.getRoom(host.roomId);
  for (const overrides of [{ hostKey: '' }, { hostKey: 'wrong' }, { passphrase: 'wrong party codeword' }]) {
    const denied = await recoverHost(h, host, overrides);
    assert.equal(denied.status, 403);
    assert.equal(denied.data.error.code, 'invalid_host_credentials');
    assert.equal(denied.data.token, undefined);
  }
  const guestAttempt = await h.request('POST', `/api/rooms/${host.roomId}/recover-host`, { passphrase: PHRASE, requestId: randomUUID() }, player.token);
  assert.equal(guestAttempt.status, 403);
  assert.equal((await recoverHost(h, host, { requestId: 'short' })).status, 400);
  assert.deepEqual(await h.store.getRoom(host.roomId), before);
  assert.equal((await state(h, host)).isHost, true);
  assert.equal((await state(h, player)).isHost, false);
  assert.equal((await recoverHost(harness({ env: { HOST_KEY: '' } }), host)).status, 503);
});

test('host recovery preserves every game phase, guest sessions, gifts, undo history, and expiry', async () => {
  for (const phase of ['lobby', 'playing', 'paused', 'final', 'finished']) {
    const h = harness();
    const { host, player } = await ready(h);
    if (phase !== 'lobby') await act(h, host, { type: 'start' });
    if (phase === 'paused') await act(h, host, { type: 'pause' });
    if (['final', 'finished'].includes(phase)) {
      let board = await state(h, host);
      await act(h, host, { type: 'open', giftId: board.gifts[0].id });
      board = await state(h, player);
      await act(h, player, { type: 'open', giftId: board.gifts.find(gift => !gift.opened).id });
      if (phase === 'finished') await act(h, host, { type: 'pass' });
    }
    const before = await h.store.getRoom(host.roomId);
    const result = await recoverHost(h, host);
    assert.equal(result.status, 200, phase);
    const restored = result.data;
    const after = await h.store.getRoom(host.roomId);
    assert.equal(restored.playerId, host.playerId);
    assert.equal(restored.state.isHost, true);
    assert.equal(restored.state.version, before.version + 1);
    assert.deepEqual(after.game, before.game, `${phase}: gameplay must not change`);
    assert.equal(after.expiresAt, before.expiresAt);
    assert.equal(after.auth.players[player.playerId], before.auth.players[player.playerId]);
    assert.equal((await state(h, player)).myId, player.playerId);
    assert.equal((await state(h, restored)).myId, host.playerId);
    assert.equal((await h.request('GET', `/api/rooms/${host.roomId}`, undefined, host.token)).status, 401);
    assert.ok(!JSON.stringify(after).includes(restored.token));
    assert.ok(!JSON.stringify(after).includes(HOST_KEY));
    assert.ok(!JSON.stringify(after).includes(PHRASE));
  }
});

test('guests keep playing while host is absent and host returns to a displaced turn', async () => {
  const h = harness();
  const { host, player } = await ready(h);
  await act(h, host, { type: 'start' });
  let board = await state(h, host);
  const giftId = board.gifts[0].id;
  await act(h, host, { type: 'open', giftId });
  // No host request is needed for the guest to take their turn.
  assert.equal((await act(h, player, { type: 'steal', giftId })).status, 200);
  const { data: restored, status } = await recoverHost(h, host);
  assert.equal(status, 200);
  assert.equal(restored.state.activePlayerId, host.playerId);
  assert.equal(restored.state.blockedGiftId, giftId);
  assert.equal((await act(h, restored, { type: 'steal', giftId })).status, 409);
  board = await state(h, restored);
  assert.equal((await act(h, restored, { type: 'open', giftId: board.gifts.find(gift => !gift.opened).id })).status, 200);
  assert.equal((await state(h, player)).players.length, 2);
  assert.equal((await act(h, restored, { type: 'pause' })).status, 200);
  assert.equal((await act(h, restored, { type: 'resume' })).status, 200);
});

test('host recovery retries are idempotent and old recovery requests cannot supersede newer access', async () => {
  const h = harness();
  const host = await create(h);
  const requestId = randomUUID();
  const concurrent = await Promise.all([recoverHost(h, host, { requestId }), recoverHost(h, host, { requestId })]);
  assert.deepEqual(concurrent.map(result => result.status), [200, 200]);
  assert.equal(concurrent[0].data.token, concurrent[1].data.token);
  assert.equal((await h.store.getRoom(host.roomId)).version, 1);
  const replay = await recoverHost(h, host, { requestId });
  assert.equal(replay.data.token, concurrent[0].data.token);
  assert.equal(replay.data.state.version, 1);
  const newer = await recoverHost(h, host);
  assert.equal(newer.status, 200);
  const superseded = await recoverHost(h, host, { requestId });
  assert.equal(superseded.status, 409);
  assert.equal(superseded.data.error.code, 'recovery_superseded');
  assert.equal(superseded.data.token, undefined);
  assert.equal((await state(h, newer.data)).version, 2);
  const usedId = randomUUID();
  await act(h, newer.data, { type: 'gift', title: 'Gift with a request ID' }, { requestId: usedId });
  assert.equal((await recoverHost(h, host, { requestId: usedId })).data.error.code, 'request_conflict');
});

test('host recovery merges with a guest move committed during credential rotation', async () => {
  const h = harness();
  const { host, player } = await ready(h);
  await act(h, host, { type: 'start' });
  let board = await state(h, host);
  await act(h, host, { type: 'open', giftId: board.gifts[0].id });
  board = await state(h, player);
  const save = h.store.saveRoom.bind(h.store);
  let guestGame;
  h.store.saveRoom = async (updated, expectedVersion) => {
    if (!guestGame && updated.requests.at(-1)?.type === 'recover-host') {
      assert.equal((await act(h, player, { type: 'open', giftId: board.gifts.find(gift => !gift.opened).id }, { wait: false })).status, 200);
      guestGame = (await h.store.getRoom(host.roomId)).game;
    }
    return save(updated, expectedVersion);
  };
  const restored = await recoverHost(h, host);
  assert.equal(restored.status, 200);
  assert.deepEqual((await h.store.getRoom(host.roomId)).game, guestGame);
  assert.equal(restored.data.state.presentation.event.kind, 'open');
  assert.deepEqual(restored.data.state.presentation, (await state(h, player)).presentation);
  h.advanceTo(restored.data.state.presentation.endsAt);
  assert.equal((await state(h, restored.data)).phase, 'final');
  assert.equal((await state(h, player)).phase, 'final');
});

test('host recovery is rate limited without locking out guests, and cannot revive expired rooms', async () => {
  let clock = Date.now();
  const h = harness({ now: () => clock });
  const { host, player } = await ready(h);
  for (let i = 0; i < 20; i++) assert.equal((await recoverHost(h, host, { hostKey: 'wrong' })).status, 403);
  const blocked = await recoverHost(h, host);
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  assert.equal((await act(h, player, { type: 'gift', title: 'Guest still connected' })).status, 200);
  clock += 91 * 86_400_000;
  assert.equal((await recoverHost(h, host)).status, 404);
});

test('a concurrent recovery retry rejects a token superseded by a newer recovery', async () => {
  const h = harness();
  const host = await create(h);
  const player = await guest(h, host);
  const save = h.store.saveRoom.bind(h.store);
  let intercepted = false;
  h.store.saveRoom = async (updated, expectedVersion) => {
    if (!intercepted && updated.requests.at(-1)?.type === 'recover') {
      intercepted = true;
      await save(updated, expectedVersion);
      const newer = structuredClone(updated);
      newer.version++;
      newer.auth.players[player.playerId] = '0'.repeat(64);
      await save(newer, updated.version);
      return false;
    }
    return save(updated, expectedVersion);
  };
  const result = await act(h, host, { type: 'recover', playerId: player.playerId });
  assert.equal(result.status, 409);
  assert.equal(result.data.error.code, 'recovery_superseded');
  assert.equal(result.data.recoveryToken, undefined);
});

test('removing a lobby guest revokes the token and removes their submission', async () => {
  const h = harness();
  const { host, player } = await ready(h);
  assert.equal((await act(h, host, { type: 'remove', playerId: player.playerId })).status, 200);
  assert.equal((await h.request('GET', `/api/rooms/${host.roomId}`, undefined, player.token)).status, 401);
  const current = await state(h, host);
  assert.equal(current.players.length, 1);
  assert.equal(current.gifts.length, 1);
});

test('exports require host and finished game; exported cells neutralize spreadsheet formulas', async () => {
  const h = harness();
  const { host, player } = await ready(h);
  assert.equal((await h.request('GET', `/api/rooms/${host.roomId}/export`, undefined, player.token)).status, 403);
  assert.equal((await h.request('GET', `/api/rooms/${host.roomId}/export`, undefined, host.token)).status, 409);
  assert.equal((await act(h, host, { type: 'gift', title: '=SUM(1,1)' })).status, 200);
  assert.equal((await act(h, host, { type: 'start' })).status, 200);
  assert.equal((await act(h, host, { type: 'end' })).status, 200);
  const result = await h.request('GET', `/api/rooms/${host.roomId}/export`, undefined, host.token);
  assert.equal(result.status, 200);
  assert.match(result.headers.get('content-type'), /text\/csv/);
  assert.match(result.data, /"'=SUM\(1,1\)"/);
  assert.match(result.headers.get('content-disposition'), /attachment/);
});

test('CORS allows configured website and refuses arbitrary origins without wildcard access', async () => {
  const h = harness();
  const good = await h.request('OPTIONS', '/api/rooms', undefined, undefined, { Origin: 'https://team.example' });
  assert.equal(good.status, 204);
  assert.equal(good.headers.get('access-control-allow-origin'), 'https://team.example');
  const denied = await h.request('POST', '/api/rooms', {}, undefined, { Origin: 'https://intruder.example' });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('access-control-allow-origin'), null);
  const health = await h.request('GET', '/api/health');
  assert.equal(health.headers.get('cache-control'), 'no-store, private');
});

test('body size and content type are enforced', async () => {
  const h = harness();
  const oversized = await h.request('POST', '/api/rooms', { hostKey: HOST_KEY, content: 'x'.repeat(20_000) });
  assert.equal(oversized.status, 413);
  const wrongType = await h.request('POST', '/api/rooms', '{}', undefined, { 'Content-Type': 'text/plain' });
  assert.equal(wrongType.status, 415);
  const broken = await h.request('POST', '/api/rooms', '{broken');
  assert.equal(broken.status, 400);
});

test('persistent create limiter rejects repeated guesses and returns retry guidance', async () => {
  const h = harness();
  for (let index = 0; index < 20; index++) assert.equal((await h.request('POST', '/api/rooms', { hostKey: 'wrong' })).status, 403);
  const result = await h.request('POST', '/api/rooms', { hostKey: 'wrong' });
  assert.equal(result.status, 429);
  assert.ok(Number(result.headers.get('retry-after')) > 0);
});

test('rooms expire after ninety days without exposing saved state', async () => {
  let clock = Date.now();
  const h = harness({ now: () => clock });
  const host = await create(h);
  clock += 91 * 86_400_000;
  assert.equal((await h.request('GET', `/api/rooms/${host.roomId}`, undefined, host.token)).status, 404);
});

test('room retention honors bounded configuration and falls back safely for invalid settings', async () => {
  const now = Date.now();
  for (const [setting, expectedDays] of [['7', 7], ['365', 365], ['0', 90], ['366', 90], ['not-a-number', 90]]) {
    const h = harness({ env: { ROOM_TTL_DAYS: setting }, now: () => now });
    const host = await create(h);
    assert.equal((await h.store.getRoom(host.roomId)).expiresAt, now + expectedDays * 86_400_000);
  }
});

test('a failed local disk write restores the previous in-memory room and rate state', async () => {
  const store = new FileStore(join(tmpdir(), 'white-elephant-unused-rollback-test.json'));
  store.flush = async () => {};
  const original = { id: 'one', version: 0, expiresAt: 100 };
  assert.equal(await store.createRoom(original), true);
  await store.consumeLimit('test', 60_000, 20, 0);
  const originalLimits = structuredClone([...store.limits]);
  store.flush = async () => { throw new Error('simulated disk failure'); };
  await assert.rejects(store.saveRoom({ ...original, version: 1 }, 0), /simulated disk failure/);
  assert.deepEqual(await store.getRoom('one'), original);
  await assert.rejects(store.createRoom({ id: 'two', version: 0 }), /simulated disk failure/);
  assert.equal(await store.getRoom('two'), null);
  await assert.rejects(store.consumeLimit('test', 60_000, 20, 0), /simulated disk failure/);
  assert.deepEqual([...store.limits], originalLimits);
  await assert.rejects(store.purgeExpired(200), /simulated disk failure/);
  assert.deepEqual(await store.getRoom('one'), original);
});

test('custom wrapping survives API edits and restart, then follows the shared opening for every viewer', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'white-elephant-wrapping-api-'));
  const wrapping = { paperColor: 'lavender', pattern: 'stars', bowStyle: 'rosette', bowColor: 'gold' };
  try {
    const path = join(directory, 'rooms.json');
    const first = harness({ store: await FileStore.open(path), now: () => 10000 });
    const host = await create(first);
    const player = await guest(first, host);
    assert.equal((await act(first, host, { type: 'gift', title: 'Secret coffee', imageUrl: 'https://example.com/secret.png', wrapping })).status, 200);
    assert.equal((await act(first, player, { type: 'gift', title: 'Guest gift' })).status, 200);
    // An older client can edit the description without erasing chosen wrapping.
    assert.equal((await act(first, host, { type: 'gift', title: 'Secret coffee', description: 'Updated privately' })).status, 200);
    const second = harness({ store: await FileStore.open(path), now: () => 10000 });
    const owner = await state(second, host);
    assert.deepEqual(owner.myGift.wrapping, wrapping);
    const guestView = await state(second, player);
    const concealed = guestView.gifts.find(gift => gift.id === owner.myGift.id);
    assert.deepEqual(concealed.wrapping, wrapping);
    assert.equal(concealed.title, null); assert.equal(concealed.description, null);
    assert.equal(concealed.imageUrl, null); assert.equal(concealed.submittedBy, null);
    const invalid = await act(second, host, { type: 'gift', title: 'Rejected edit', wrapping: { ...wrapping, paperColor: 'url(https://example.com/tracker)' } });
    assert.equal(invalid.status, 400);
    assert.deepEqual((await state(second, host)).myGift.wrapping, wrapping);
    await act(second, host, { type: 'start' });
    const opened = await act(second, host, { type: 'open', giftId: owner.myGift.id }, { wait: false });
    assert.equal(opened.status, 200);
    assert.deepEqual(opened.data.state.presentation.event.gift.wrapping, wrapping);
    const restarted = harness({ store: await FileStore.open(path), now: () => 10000 });
    const watching = await state(restarted, player);
    assert.deepEqual(watching.presentation.event.gift.wrapping, wrapping);
    assert.equal(watching.presentation.id, opened.data.state.presentation.id);
    assert.deepEqual(watching.gifts.find(gift => gift.id === owner.myGift.id).wrapping, wrapping);
    restarted.advanceTo(watching.presentation.endsAt);
    await act(restarted, host, { type: 'undo' });
    assert.deepEqual((await state(restarted, player)).gifts.find(gift => gift.id === owner.myGift.id).wrapping, wrapping);
  } finally {
    const target = resolve(directory);
    assert.ok(target.startsWith(resolve(tmpdir()) + sep));
    assert.ok(target.split(sep).at(-1).startsWith('white-elephant-wrapping-api-'));
    await rm(target, { recursive: true, force: true });
  }
});

test('local file storage survives a server restart with sessions and revision intact', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'white-elephant-api-'));
  try {
    const path = join(directory, 'rooms.json');
    const first = harness({ store: await FileStore.open(path) });
    const host = await create(first);
    const player = await guest(first, host);
    assert.equal((await act(first, host, { type: 'gift', title: 'Persistent present' })).status, 200);
    const previous = await state(first, host);
    const second = harness({ store: await FileStore.open(path) });
    assert.deepEqual(await state(second, host), previous);
    assert.equal((await state(second, player)).players.length, 2);
    const restored = await recoverHost(second, host);
    assert.equal(restored.status, 200);
    const third = harness({ store: await FileStore.open(path) });
    assert.equal((await state(third, restored.data)).isHost, true);
    assert.equal((await state(third, player)).players.length, 2);
    assert.equal((await third.request('GET', `/api/rooms/${host.roomId}`, undefined, host.token)).status, 401);
    const disk = await readFile(path, 'utf8');
    assert.ok(!disk.includes(host.token));
    assert.ok(!disk.includes(PHRASE));
    assert.ok(!disk.includes(restored.data.token));
  } finally {
    const safeTarget = resolve(directory);
    assert.ok(safeTarget.startsWith(resolve(tmpdir()) + sep));
    assert.ok(safeTarget.split(sep).at(-1).startsWith('white-elephant-api-'));
    await rm(safeTarget, { recursive: true, force: true });
  }
});
