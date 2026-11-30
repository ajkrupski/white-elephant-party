import test from 'node:test';
import assert from 'node:assert/strict';
import { createGame, applyAction, getPublicState, GameError } from '../shared/game.mjs';

const rules = { maxSteals: 3, finalSwap: true };
const sameOrder = { shuffle: (ids) => ids };
const create = (overrides = {}) => createGame({ id: 'party', title: 'Team gifts', hostId: 'p1', hostName: 'Alex', rules, ...overrides });
const action = (game, playerId, payload) => applyAction(game, playerId, payload, sameOrder);
const giftBy = (game, id) => game.gifts.find((gift) => gift.submittedBy === id);
const error = (fn, code, status) => assert.throws(fn, (err) => err instanceof GameError && err.code === code && (status === undefined || err.status === status));

function lobby(count = 3, overrides = {}) {
  let game = create(overrides);
  for (let i = 2; i <= count; i += 1) game = action(game, 'p1', { type: 'join', playerId: 'p' + i, name: 'Player ' + i });
  for (let i = 1; i <= count; i += 1) game = action(game, 'p' + i, {
    type: 'gift', title: 'Secret gift ' + i, description: 'Private description ' + i,
    url: 'https://example.com/gift-' + i, imageUrl: 'https://example.com/secret-image-' + i + '.png',
  });
  return game;
}

function started(count = 3, overrides = {}) {
  return action(lobby(count, overrides), 'p1', { type: 'start' });
}

function openAll(game) {
  for (let i = 0; i < game.turnOrder.length; i += 1) {
    game = action(game, game.activePlayerId, { type: 'open', giftId: game.gifts[i].id });
  }
  return game;
}

test('create validates settings, returns a lobby, and only starts when everyone is ready', () => {
  let game = create();
  assert.equal(game.phase, 'lobby');
  assert.equal(getPublicState(game, 'p1').myGift, null);
  error(() => action(game, 'p1', { type: 'start' }), 'MORE_PLAYERS_NEEDED', 409);
  game = action(game, 'p1', { type: 'join', playerId: 'p2', name: 'Sam' });
  error(() => action(game, 'p1', { type: 'start' }), 'GIFTS_MISSING', 409);
  error(() => create({ rules: { maxSteals: 0 } }), 'INVALID_RULES');
  error(() => create({ rules: { maxSteals: 3, finalSwap: 'false' } }), 'INVALID_RULES');
  error(() => create({ title: '' }), 'INVALID_INPUT');
});

test('joining rejects duplicates and prevents guests adding players or removing the host', () => {
  const game = lobby(2);
  error(() => action(game, 'p1', { type: 'join', playerId: 'new', name: ' alex ' }), 'NAME_TAKEN', 409);
  error(() => action(game, 'p1', { type: 'join', playerId: 'new', name: 'ＡＬＥＸ' }), 'NAME_TAKEN', 409);
  error(() => action(game, 'p2', { type: 'join', playerId: 'new', name: 'New' }), 'HOST_ONLY', 403);
  error(() => action(game, 'p2', { type: 'remove', playerId: 'p1' }), 'HOST_ONLY', 403);
  error(() => action(game, 'p1', { type: 'remove', playerId: 'p1' }), 'CANNOT_REMOVE_HOST');
  const next = action(game, 'p1', { type: 'remove', playerId: 'p2' });
  assert.equal(next.players.length, 1);
  assert.equal(next.gifts.length, 1);
  assert.equal(game.players.length, 2);
});

test('room capacity is capped at fifty', () => {
  let game = create();
  for (let i = 2; i <= 50; i += 1) game = action(game, 'p1', { type: 'join', playerId: 'p' + i, name: 'Player ' + i });
  error(() => action(game, 'p1', { type: 'join', playerId: 'p51', name: 'Extra' }), 'ROOM_FULL', 409);
});

test('gift edits keep a single gift, validate URLs, and cannot modify another participant', () => {
  const game = lobby(2);
  const id = giftBy(game, 'p2').id;
  const updated = action(game, 'p2', { type: 'gift', title: 'Updated', description: 'Line one\nLine two', url: 'https://example.com', imageUrl: '' });
  assert.equal(updated.gifts.length, 2);
  assert.equal(giftBy(updated, 'p2').id, id);
  assert.equal(giftBy(updated, 'p2').title, 'Updated');
  assert.equal(giftBy(game, 'p2').title, 'Secret gift 2');
  for (const url of ['javascript:alert(1)', 'data:image/png,test', 'https://user:password@example.com', '/relative']) {
    error(() => action(game, 'p2', { type: 'gift', title: 'Bad', url }), 'INVALID_URL');
  }
  error(() => action(game, 'p2', { type: 'gift', title: 'Bad', asPlayerId: 'p1' }), 'INVALID_ACTION', 403);
});

test('percent-encoded links are bounded after URL normalization', () => {
  const game = createGame({ id: 'url-test', title: 'URL test', hostId: 'p1', hostName: 'Alex' });
  error(() => applyAction(game, 'p1', { type: 'gift', title: 'Gift', url: 'https://example.com/' + '🎁'.repeat(400) }), 'INVALID_URL', 400);
});

test('public projection conceals every other gift, identity, history secret, and internal state', () => {
  const game = lobby(3);
  const visible = getPublicState(game, 'p1');
  const serialized = JSON.stringify(visible);
  assert.equal(visible.myGift.title, 'Secret gift 1');
  for (const gift of visible.gifts) {
    assert.equal(gift.title, null);
    assert.equal(gift.description, null);
    assert.equal(gift.url, null);
    assert.equal(gift.imageUrl, null);
    assert.equal(gift.submittedBy, null);
  }
  for (const needle of ['Secret gift 2', 'Private description 2', 'secret-image-2', 'gift-2', '_undo', 'revealedIds']) assert.equal(serialized.includes(needle), false, needle);
  assert.deepEqual(visible.results, []);
  error(() => getPublicState(game, 'stranger'), 'NOT_A_MEMBER', 403);
  visible.players[0].name = 'Changed';
  assert.equal(game.players[0].name, 'Alex');
});

test('start shuffles once and freezes submissions and joins', () => {
  const original = lobby(3);
  const game = applyAction(original, 'p1', { type: 'start' }, { shuffle: (ids) => ids.reverse() });
  assert.deepEqual(game.turnOrder, ['p3', 'p2', 'p1']);
  assert.equal(game.activePlayerId, 'p3');
  assert.equal(getPublicState(game, 'p1').players[0].turnNumber, 3);
  assert.equal(getPublicState(game, 'p1').canUndo, false);
  error(() => action(game, 'p1', { type: 'gift', title: 'Too late' }), 'WRONG_PHASE', 409);
  error(() => action(game, 'p1', { type: 'join', playerId: 'p4', name: 'Late' }), 'WRONG_PHASE', 409);
  error(() => applyAction(original, 'p1', { type: 'start' }, { shuffle: () => ['p1', 'p1', 'p1'] }), 'INVALID_SHUFFLE', 500);
});

test('normal open advances turns and all guests see revealed contents without the giver', () => {
  const original = started();
  const game = action(original, 'p1', { type: 'open', giftId: original.gifts[1].id });
  assert.equal(original.gifts[1].opened, false);
  assert.equal(game.activePlayerId, 'p2');
  assert.equal(game.turnIndex, 1);
  const visible = getPublicState(game, 'p3');
  assert.equal(visible.gifts[1].title, 'Secret gift 2');
  assert.equal(visible.gifts[1].submittedBy, null);
  assert.equal(visible.players[0].heldGiftId, game.gifts[1].id);
  assert.equal(visible.gifts[0].title, null);
});

test('a steal chain follows displaced players without losing regular turn position', () => {
  let game = started(4);
  const [a, b, c] = game.gifts.map((gift) => gift.id);
  game = action(game, 'p1', { type: 'open', giftId: a });
  game = action(game, 'p2', { type: 'open', giftId: b });
  game = action(game, 'p3', { type: 'steal', giftId: a });
  assert.equal(game.activePlayerId, 'p1');
  assert.equal(game.turnIndex, 2);
  error(() => action(game, 'p1', { type: 'steal', giftId: a }), 'NO_STEAL_BACK', 409);
  game = action(game, 'p1', { type: 'steal', giftId: b });
  assert.equal(game.activePlayerId, 'p2');
  assert.equal(game.turnIndex, 2);
  game = action(game, 'p2', { type: 'open', giftId: c });
  assert.equal(game.activePlayerId, 'p4');
  assert.equal(game.turnIndex, 3);
  assert.equal(game.blockedGiftId, null);
  assert.equal(game.gifts.find((gift) => gift.id === a).ownerId, 'p3');
  assert.equal(game.gifts.find((gift) => gift.id === b).ownerId, 'p1');
  assert.equal(game.gifts.find((gift) => gift.id === c).ownerId, 'p2');
});

test('locks stop further steals while the displaced player still gets a gift', () => {
  let game = started(3, { rules: { maxSteals: 1, finalSwap: true } });
  const [a, b] = game.gifts.map((gift) => gift.id);
  game = action(game, 'p1', { type: 'open', giftId: a });
  game = action(game, 'p2', { type: 'steal', giftId: a });
  assert.equal(getPublicState(game, 'p1').gifts[0].locked, true);
  assert.equal(game.activePlayerId, 'p1');
  game = action(game, 'p1', { type: 'open', giftId: b });
  error(() => action(game, 'p3', { type: 'steal', giftId: a }), 'GIFT_LOCKED', 409);
});

test('turn identity, host powers, unknown actions, and replayed moves are enforced', () => {
  let game = started();
  error(() => action(game, 'p2', { type: 'open', giftId: game.gifts[0].id }), 'NOT_YOUR_TURN', 409);
  error(() => action(game, 'p2', { type: 'open', giftId: game.gifts[0].id, asPlayerId: 'p1' }), 'HOST_ONLY', 403);
  error(() => action(game, 'p2', { type: 'undo' }), 'HOST_ONLY', 403);
  error(() => action(game, 'p2', { type: 'end' }), 'HOST_ONLY', 403);
  error(() => action(game, 'missing', { type: 'start' }), 'NOT_A_MEMBER', 403);
  error(() => action(game, 'p1', { type: 'overwrite', state: {} }), 'UNKNOWN_ACTION');
  game = action(game, 'p1', { type: 'open', giftId: game.gifts[0].id });
  error(() => action(game, 'p1', { type: 'open', giftId: game.gifts[0].id }), 'NOT_YOUR_TURN', 409);
  game = action(game, 'p1', { type: 'open', giftId: game.gifts[1].id, asPlayerId: 'p2' });
  assert.equal(game.gifts[1].ownerId, 'p2');
  assert.match(game.history.at(-1).text, /host played for them/);
});

test('pause blocks all moves including host proxies and resume preserves the active turn', () => {
  let game = started();
  error(() => action(game, 'p2', { type: 'pause' }), 'HOST_ONLY', 403);
  game = action(game, 'p1', { type: 'pause' });
  error(() => action(game, 'p1', { type: 'open', giftId: game.gifts[0].id }), 'GAME_PAUSED', 409);
  error(() => action(game, 'p1', { type: 'open', giftId: game.gifts[0].id, asPlayerId: 'p1' }), 'GAME_PAUSED', 409);
  assert.equal(game.activePlayerId, 'p1');
  game = action(game, 'p1', { type: 'resume' });
  game = action(game, 'p1', { type: 'open', giftId: game.gifts[0].id });
  assert.equal(game.activePlayerId, 'p2');
});

test('the optional final turn swaps two owners directly and ends without a chain', () => {
  let game = openAll(started());
  assert.equal(game.phase, 'final');
  assert.equal(game.activePlayerId, 'p1');
  const [a, b] = game.gifts.map((gift) => gift.id);
  error(() => action(game, 'p1', { type: 'open', giftId: a }), 'WRONG_PHASE', 409);
  game = action(game, 'p1', { type: 'steal', giftId: b });
  assert.equal(game.phase, 'finished');
  assert.equal(game.activePlayerId, null);
  assert.equal(game.gifts[0].ownerId, 'p2');
  assert.equal(game.gifts[1].ownerId, 'p1');
  const results = getPublicState(game, 'p3').results;
  assert.equal(results.length, 3);
  assert.equal(results[0].giverName, 'Alex');
  assert.equal(results[0].winnerName, 'Player 2');
  assert.equal(new Set(results.map((row) => row.winnerId)).size, 3);
});

test('the first player can keep their gift, or final swaps can be disabled', () => {
  let game = openAll(started(2));
  game = action(game, 'p1', { type: 'pass' });
  assert.equal(game.phase, 'finished');
  assert.equal(game.gifts[0].ownerId, 'p1');
  const noFinal = openAll(started(2, { rules: { maxSteals: 3, finalSwap: false } }));
  assert.equal(noFinal.phase, 'finished');
});

test('final phase is skipped if the first player holds a locked gift', () => {
  let game = started(3, { rules: { maxSteals: 1, finalSwap: true } });
  const [a, b, c] = game.gifts.map((gift) => gift.id);
  game = action(game, 'p1', { type: 'open', giftId: a });
  game = action(game, 'p2', { type: 'open', giftId: b });
  game = action(game, 'p3', { type: 'steal', giftId: a });
  game = action(game, 'p1', { type: 'steal', giftId: b });
  game = action(game, 'p2', { type: 'open', giftId: c });
  assert.equal(game.phase, 'finished');
  assert.equal(game.gifts[1].ownerId, 'p1');
  assert.equal(game.gifts[1].stealCount, 1);
});

test('final swap rejects a locked target', () => {
  let game = started(3, { rules: { maxSteals: 1, finalSwap: true } });
  const [a, b, c] = game.gifts.map((gift) => gift.id);
  game = action(game, 'p1', { type: 'open', giftId: a });
  game = action(game, 'p2', { type: 'steal', giftId: a });
  game = action(game, 'p1', { type: 'open', giftId: b });
  game = action(game, 'p3', { type: 'open', giftId: c });
  assert.equal(game.phase, 'final');
  error(() => action(game, 'p1', { type: 'steal', giftId: a }), 'GIFT_LOCKED', 409);
});

test('undo restores ownership, active player, turn index and locks without hiding revealed gifts', () => {
  let game = started();
  const [a, b] = game.gifts.map((gift) => gift.id);
  game = action(game, 'p1', { type: 'open', giftId: a });
  game = action(game, 'p2', { type: 'steal', giftId: a });
  game = action(game, 'p1', { type: 'open', giftId: b });
  game = action(game, 'p1', { type: 'pause' });
  game = action(game, 'p1', { type: 'undo' });
  assert.equal(game.activePlayerId, 'p1');
  assert.equal(game.turnIndex, 1);
  assert.equal(game.blockedGiftId, a);
  assert.equal(game.paused, true);
  assert.equal(game.gifts[1].opened, false);
  assert.equal(game.gifts[1].ownerId, null);
  const visible = getPublicState(game, 'p3');
  assert.equal(visible.gifts[1].title, 'Secret gift 2');
  assert.equal(visible.gifts[1].previouslyRevealed, true);
  assert.equal(visible.gifts[1].submittedBy, null);
  assert.ok(visible.history.some((event) => event.undone));
  game = action(game, 'p1', { type: 'undo' });
  assert.equal(game.gifts[0].ownerId, 'p1');
  assert.equal(game.gifts[0].stealCount, 0);
  assert.equal(game.activePlayerId, 'p2');
  game = action(game, 'p1', { type: 'undo' });
  assert.equal(game.activePlayerId, 'p1');
  assert.equal(game.gifts[0].opened, false);
  assert.equal(game.turnIndex, 0);
  assert.equal(getPublicState(game, 'p1').canUndo, false);
});

test('undo final swap or final pass restores final phase', () => {
  const final = openAll(started(2));
  let game = action(final, 'p1', { type: 'steal', giftId: final.gifts[1].id });
  game = action(game, 'p1', { type: 'undo' });
  assert.equal(game.phase, 'final');
  assert.equal(game.gifts[0].ownerId, 'p1');
  assert.equal(game.gifts[1].ownerId, 'p2');
  assert.equal(game.gifts[1].stealCount, 0);
  game = action(game, 'p1', { type: 'pass' });
  game = action(game, 'p1', { type: 'undo' });
  assert.equal(game.phase, 'final');
  assert.equal(game.activePlayerId, 'p1');
});

test('ending early reports unclaimed gifts and undo preserves disclosure', () => {
  let game = started();
  game = action(game, 'p1', { type: 'open', giftId: game.gifts[0].id });
  game = action(game, 'p1', { type: 'end' });
  const visible = getPublicState(game, 'p2');
  assert.equal(visible.phase, 'finished');
  assert.equal(visible.results.filter((gift) => gift.winnerId === null).length, 2);
  assert.equal(visible.gifts[2].title, 'Secret gift 3');
  game = action(game, 'p1', { type: 'undo' });
  assert.equal(game.phase, 'playing');
  assert.equal(game.activePlayerId, 'p2');
  assert.equal(getPublicState(game, 'p2').gifts[2].title, 'Secret gift 3');
});

test('serialized persistence preserves a chain and its undo stack', () => {
  let game = started(4);
  game = action(game, 'p1', { type: 'open', giftId: game.gifts[0].id });
  game = action(game, 'p2', { type: 'steal', giftId: game.gifts[0].id });
  game = JSON.parse(JSON.stringify(game));
  assert.equal(game.activePlayerId, 'p1');
  game = action(game, 'p1', { type: 'open', giftId: game.gifts[1].id });
  assert.equal(game.activePlayerId, 'p3');
  game = action(game, 'p1', { type: 'undo' });
  assert.equal(game.activePlayerId, 'p1');
});

test('a complete fifty-player party maintains unique ownership and bounds undo size', () => {
  let game = openAll(started(50, { rules: { maxSteals: 3, finalSwap: false } }));
  assert.equal(game.phase, 'finished');
  assert.equal(new Set(game.gifts.map((gift) => gift.ownerId)).size, 50);
  assert.equal(game._undo.length, 40);
  assert.equal(game._undo[0].before.gifts[0].title, undefined);
  assert.ok(game.history.length <= 120);
  assert.ok(JSON.stringify(game).length < 500_000);
  for (let i = 0; i < 40; i += 1) game = action(game, 'p1', { type: 'undo' });
  error(() => action(game, 'p1', { type: 'undo' }), 'NOTHING_TO_UNDO', 409);
});

const chaosRules = (maxSteals = 3) => ({ maxSteals, finalSwap: true, finishMode: 'chaos' });
const heldBy = (game, playerId) => game.gifts.find((gift) => gift.ownerId === playerId);
const capacityLeft = (game) => game.gifts.reduce((total, gift) => total + game.rules.maxSteals - gift.stealCount, 0);

test('finish mode validates explicit values, defaults to Classic, and preserves legacy rooms', () => {
  assert.equal(create().rules.finishMode, 'classic');
  assert.equal(create().rules.finalSwap, true);
  const classic = create({ rules: { finishMode: 'classic', finalSwap: false } });
  assert.equal(classic.rules.finalSwap, false);
  const chaos = create({ rules: chaosRules() });
  assert.equal(chaos.rules.finishMode, 'chaos');
  assert.equal(chaos.rules.finalSwap, false);
  for (const finishMode of ['wild', 'CHAOS', '', null, true, 1, {}, []]) {
    error(() => create({ rules: { finishMode } }), 'INVALID_RULES', 400);
  }
  for (const invalidRules of [null, false, []]) {
    error(() => create({ rules: invalidRules }), 'INVALID_RULES', 400);
  }
  let legacy = started(2);
  delete legacy.rules.finishMode;
  legacy = JSON.parse(JSON.stringify(legacy));
  assert.equal(getPublicState(legacy, 'p1').rules.finishMode, 'classic');
  legacy = openAll(legacy);
  assert.equal(legacy.phase, 'final');
  legacy = action(legacy, 'p1', { type: 'pass' });
  assert.equal(legacy.phase, 'finished');
  let legacyWithoutFinal = started(2, { rules: { maxSteals: 3, finalSwap: false } });
  delete legacyWithoutFinal.rules.finishMode;
  assert.equal(openAll(legacyWithoutFinal).phase, 'finished');
});

test('Chaos starts only after the last gift opens, following the original shuffled order', () => {
  const ready = lobby(3, { rules: chaosRules() });
  let game = applyAction(ready, 'p1', { type: 'start' }, { shuffle: (ids) => ids.reverse() });
  const originalOrder = [...game.turnOrder];
  const [a, b, c] = game.gifts.map((gift) => gift.id);
  game = action(game, 'p3', { type: 'open', giftId: a });
  game = action(game, 'p2', { type: 'open', giftId: b });
  assert.equal(game.phase, 'playing');
  assert.equal(getPublicState(game, 'p3').gifts[2].title, null);
  game = action(game, 'p1', { type: 'open', giftId: c });
  assert.equal(game.phase, 'chaos');
  assert.equal(game.activePlayerId, 'p3');
  assert.equal(game.turnIndex, 0);
  assert.equal(game.blockedGiftId, null);
  assert.deepEqual(game.turnOrder, originalOrder);
  const visible = getPublicState(game, 'p2');
  assert.equal(visible.rules.finishMode, 'chaos');
  assert.ok(visible.gifts.every((gift) => gift.opened && gift.title));
  assert.ok(visible.gifts.every((gift) => gift.submittedBy === null));
  assert.deepEqual(visible.results, []);
  assert.equal(Object.hasOwn(visible, '_undo'), false);
  assert.equal(Object.hasOwn(visible, 'revealedIds'), false);
});

test('two-player Chaos permits reversals, consumes both counters, and terminates at the cap', () => {
  let game = openAll(started(2, { rules: chaosRules(3) }));
  const [a, b] = game.gifts.map((gift) => gift.id);
  for (let step = 1; step <= 3; step += 1) {
    const actorId = step % 2 ? 'p1' : 'p2';
    assert.equal(game.activePlayerId, actorId);
    assert.equal(game.phase, 'chaos');
    const target = game.gifts.find((gift) => gift.ownerId !== actorId);
    const beforeCapacity = capacityLeft(game);
    const original = game;
    game = action(game, actorId, { type: 'steal', giftId: target.id });
    assert.equal(capacityLeft(game), beforeCapacity - 2);
    assert.ok(game.gifts.every((gift) => gift.stealCount === step));
    assert.equal(original.gifts[0].stealCount, step - 1);
    assert.equal(new Set(game.gifts.map((gift) => gift.ownerId)).size, 2);
    assert.equal(game.blockedGiftId, null);
  }
  assert.equal(game.phase, 'finished');
  assert.equal(game.activePlayerId, null);
  assert.equal(game.gifts.find((gift) => gift.id === a).ownerId, 'p2');
  assert.equal(game.gifts.find((gift) => gift.id === b).ownerId, 'p1');
  assert.ok(getPublicState(game, 'p1').gifts.every((gift) => gift.locked));
  error(() => action(game, 'p1', { type: 'steal', giftId: a }), 'WRONG_PHASE', 409);
});

test('Chaos skips locked holders and wraps in the original circular turn order', () => {
  let game = openAll(started(5, { rules: chaosRules(3) }));
  const originalOrder = [...game.turnOrder];
  game = action(game, 'p1', { type: 'steal', giftId: heldBy(game, 'p2').id });
  assert.equal(game.activePlayerId, 'p2');
  game = action(game, 'p2', { type: 'steal', giftId: heldBy(game, 'p3').id });
  assert.equal(game.activePlayerId, 'p3');
  game = action(game, 'p3', { type: 'steal', giftId: heldBy(game, 'p4').id });
  const lockedGift = heldBy(game, 'p4');
  assert.equal(lockedGift.stealCount, 3);
  assert.equal(game.activePlayerId, 'p5');
  assert.equal(game.turnIndex, 4);
  error(() => action(game, 'p5', { type: 'steal', giftId: lockedGift.id }), 'GIFT_LOCKED', 409);
  game = action(game, 'p5', { type: 'steal', giftId: heldBy(game, 'p1').id });
  assert.equal(game.activePlayerId, 'p1');
  assert.equal(game.turnIndex, 0);
  assert.equal(game.blockedGiftId, null);
  assert.deepEqual(game.turnOrder, originalOrder);
  assert.equal(heldBy(game, 'p4').id, lockedGift.id);
  assert.equal(heldBy(game, 'p4').stealCount, 3);
});

test('Chaos begins with the first unlocked holder, retaining steals from regular play', () => {
  let game = started(4, { rules: chaosRules(1) });
  const [a, b, c, d] = game.gifts.map((gift) => gift.id);
  game = action(game, 'p1', { type: 'open', giftId: a });
  game = action(game, 'p2', { type: 'open', giftId: b });
  game = action(game, 'p3', { type: 'steal', giftId: a });
  game = action(game, 'p1', { type: 'steal', giftId: b });
  game = action(game, 'p2', { type: 'open', giftId: c });
  game = action(game, 'p4', { type: 'open', giftId: d });
  assert.equal(game.phase, 'chaos');
  assert.equal(game.activePlayerId, 'p2');
  assert.equal(game.turnIndex, 1);
  assert.equal(game.blockedGiftId, null);
  assert.equal(heldBy(game, 'p1').stealCount, 1);
  assert.equal(heldBy(game, 'p3').stealCount, 1);
  game = action(game, 'p2', { type: 'steal', giftId: d });
  assert.equal(game.phase, 'finished');
  assert.ok(game.gifts.every((gift) => gift.stealCount === 1));
});

test('one remaining unlocked gift ends immediately instead of creating an impossible Chaos turn', () => {
  let game = started(3, { rules: chaosRules(1) });
  const [a, b, c] = game.gifts.map((gift) => gift.id);
  game = action(game, 'p1', { type: 'open', giftId: a });
  game = action(game, 'p2', { type: 'open', giftId: b });
  game = action(game, 'p3', { type: 'steal', giftId: a });
  game = action(game, 'p1', { type: 'steal', giftId: b });
  game = action(game, 'p2', { type: 'open', giftId: c });
  assert.equal(game.phase, 'finished');
  assert.equal(game.activePlayerId, null);
  assert.equal(game.gifts.filter((gift) => gift.stealCount < game.rules.maxSteals).length, 1);
  assert.equal(getPublicState(game, 'p1').results.length, 3);

  let afterSwap = openAll(started(3, { rules: chaosRules(1) }));
  afterSwap = action(afterSwap, 'p1', { type: 'steal', giftId: heldBy(afterSwap, 'p2').id });
  assert.equal(afterSwap.phase, 'finished');
  assert.equal(afterSwap.gifts.filter((gift) => gift.stealCount === 0).length, 1);
});

test('Chaos supports host proxies, pause, resume, early end, and rejects passing or opening', () => {
  let game = openAll(started(3, { rules: chaosRules(2) }));
  const target = heldBy(game, 'p2').id;
  error(() => action(game, 'p1', { type: 'pass' }), 'WRONG_PHASE', 409);
  error(() => action(game, 'p1', { type: 'open', giftId: target }), 'WRONG_PHASE', 409);
  error(() => action(game, 'p2', { type: 'steal', giftId: target, asPlayerId: 'p1' }), 'HOST_ONLY', 403);
  error(() => action(game, 'p2', { type: 'steal', giftId: heldBy(game, 'p1').id }), 'NOT_YOUR_TURN', 409);
  error(() => action(game, 'p2', { type: 'pause' }), 'HOST_ONLY', 403);
  game = action(game, 'p1', { type: 'pause' });
  error(() => action(game, 'p1', { type: 'steal', giftId: target }), 'GAME_PAUSED', 409);
  game = action(game, 'p1', { type: 'resume' });
  game = action(game, 'p1', { type: 'steal', giftId: target });
  assert.equal(game.activePlayerId, 'p2');
  game = action(game, 'p1', { type: 'steal', giftId: heldBy(game, 'p3').id, asPlayerId: 'p2' });
  assert.match(game.history.at(-1).text, /host played for them/);
  const actorBeforeEnd = game.activePlayerId;
  error(() => action(game, 'p2', { type: 'end' }), 'HOST_ONLY', 403);
  game = action(game, 'p1', { type: 'end' });
  assert.equal(game.phase, 'finished');
  assert.ok(getPublicState(game, 'p1').results.every((result) => result.winnerId));
  game = action(game, 'p1', { type: 'undo' });
  assert.equal(game.phase, 'chaos');
  assert.equal(game.activePlayerId, actorBeforeEnd);
});

test('undo crosses the Chaos boundary and restores a completed Chaos swap after restart', () => {
  let game = started(2, { rules: chaosRules(1) });
  const [a, b] = game.gifts.map((gift) => gift.id);
  game = action(game, 'p1', { type: 'open', giftId: a });
  game = action(game, 'p2', { type: 'open', giftId: b });
  assert.equal(game.phase, 'chaos');
  game = action(game, 'p1', { type: 'undo' });
  assert.equal(game.phase, 'playing');
  assert.equal(game.activePlayerId, 'p2');
  assert.equal(game.turnIndex, 1);
  assert.equal(game.gifts[1].opened, false);
  assert.equal(getPublicState(game, 'p1').gifts[1].previouslyRevealed, true);
  game = action(game, 'p2', { type: 'open', giftId: b });
  game = action(game, 'p1', { type: 'steal', giftId: b });
  assert.equal(game.phase, 'finished');
  game = JSON.parse(JSON.stringify(game));
  game = action(game, 'p1', { type: 'undo' });
  assert.equal(game.phase, 'chaos');
  assert.equal(game.activePlayerId, 'p1');
  assert.equal(game.turnIndex, 0);
  assert.equal(game.blockedGiftId, null);
  assert.equal(game.gifts[0].ownerId, 'p1');
  assert.equal(game.gifts[1].ownerId, 'p2');
  assert.ok(game.gifts.every((gift) => gift.stealCount === 0));
  game = JSON.parse(JSON.stringify(game));
  game = action(game, 'p1', { type: 'steal', giftId: b });
  assert.equal(game.phase, 'finished');
});

test('undo within paused Chaos preserves the pause, counters, and circular cursor', () => {
  let game = openAll(started(4, { rules: chaosRules(3) }));
  const target = heldBy(game, 'p2').id;
  game = action(game, 'p1', { type: 'steal', giftId: target });
  const beforeSecond = JSON.parse(JSON.stringify(game));
  game = action(game, 'p2', { type: 'steal', giftId: heldBy(game, 'p3').id });
  game = action(game, 'p1', { type: 'pause' });
  game = JSON.parse(JSON.stringify(game));
  game = action(game, 'p1', { type: 'undo' });
  assert.equal(game.phase, 'chaos');
  assert.equal(game.paused, true);
  assert.equal(game.activePlayerId, beforeSecond.activePlayerId);
  assert.equal(game.turnIndex, beforeSecond.turnIndex);
  assert.deepEqual(game.gifts, beforeSecond.gifts);
  game = action(game, 'p1', { type: 'resume' });
  game = action(game, 'p2', { type: 'steal', giftId: heldBy(game, 'p3').id });
  assert.equal(game.activePlayerId, 'p3');
});

test('fifty-player Chaos terminates with unique owners and monotonic progress within the steal budget', () => {
  let game = openAll(started(50, { rules: chaosRules(5) }));
  const originalOrder = [...game.turnOrder];
  const maximumSwaps = Math.floor(capacityLeft(game) / 2);
  let swaps = 0;
  while (game.phase === 'chaos') {
    assert.ok(swaps < maximumSwaps, 'Chaos must finish within its finite counter budget.');
    const actorId = game.activePlayerId;
    assert.ok(heldBy(game, actorId).stealCount < game.rules.maxSteals);
    const target = game.gifts.find((gift) => gift.ownerId !== actorId && gift.stealCount < game.rules.maxSteals);
    assert.ok(target, 'Every active Chaos turn must have a legal swap.');
    const beforeCapacity = capacityLeft(game);
    game = action(game, actorId, { type: 'steal', giftId: target.id });
    assert.equal(capacityLeft(game), beforeCapacity - 2);
    assert.equal(new Set(game.gifts.map((gift) => gift.ownerId)).size, 50);
    assert.ok(game.gifts.every((gift) => gift.stealCount <= game.rules.maxSteals));
    assert.deepEqual(game.turnOrder, originalOrder);
    assert.equal(game.blockedGiftId, null);
    swaps += 1;
    if (swaps % 10 === 0) game = JSON.parse(JSON.stringify(game));
  }
  assert.equal(game.phase, 'finished');
  assert.ok(swaps > 0 && swaps <= maximumSwaps);
  assert.ok(game.gifts.filter((gift) => gift.stealCount < game.rules.maxSteals).length < 2);
  assert.equal(getPublicState(game, 'p1').results.length, 50);
  assert.equal(new Set(getPublicState(game, 'p1').results.map((result) => result.winnerId)).size, 50);
  assert.equal(game._undo.length, 40);
  assert.ok(game.history.length <= 120);
});
