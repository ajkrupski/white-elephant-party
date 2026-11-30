import test from 'node:test';
import assert from 'node:assert/strict';
import { createGame, applyAction, getPublicState } from '../shared/game.mjs';
import { getGiftTransitions, transitionStillApplies, transferAnnouncement } from '../public/transitions.mjs';

const act = (game, action, actor = 'alex') => applyAction(game, actor, action, { shuffle: ids => ids });
const view = game => getPublicState(game, 'alex');
function setup(count = 3, rules = { maxSteals: 3, finalSwap: true }) {
  let game = createGame({ id: 'presentation', title: 'Gift transitions', hostId: 'alex', hostName: 'Alex', rules });
  const names = ['alex', 'morgan', 'sam'].slice(0, count);
  for (const id of names.slice(1)) game = act(game, { type: 'join', playerId: id, name: id === 'morgan' ? 'Morgan' : 'Sam' });
  for (const [index, id] of names.entries()) game = act(game, { type: 'gift', title: `Gift ${index + 1}`, imageUrl: `https://example.com/${id}.png` }, id);
  return act(game, { type: 'start' });
}
function openAll(game) {
  for (const gift of game.gifts) game = act(game, { type: 'open', giftId: gift.id, asPlayerId: game.activePlayerId });
  return game;
}

test('opening keeps the selected gift identity, image and wrapping index', () => {
  const before = setup();
  const after = act(before, { type: 'open', giftId: before.gifts[2].id });
  const [event] = getGiftTransitions(view(before), view(after));
  assert.equal(event.kind, 'open');
  assert.equal(event.gift.id, before.gifts[2].id);
  assert.equal(event.gift.imageUrl, 'https://example.com/sam.png');
  assert.equal(event.gift.pattern, 2);
  assert.equal(event.gift.number, 3);
});

test('a host proxy steal identifies the actual thief and hands back to the displaced player', () => {
  let before = setup();
  before = act(before, { type: 'open', giftId: before.gifts[0].id });
  const after = act(before, { type: 'steal', giftId: before.gifts[0].id, asPlayerId: 'morgan' });
  const [event] = getGiftTransitions(view(before), view(after));
  assert.equal(event.kind, 'steal');
  assert.equal(event.moves[0].fromName, 'Alex');
  assert.equal(event.moves[0].toName, 'Morgan');
  assert.equal(event.nextPlayerId, 'alex');
  assert.equal(event.nextIsYou, true);
  assert.equal(transferAnnouncement(event), 'Morgan stole “Gift 1” from Alex. You’re up again.');
  assert.equal(transitionStillApplies(event, view(after)), true);
  assert.deepEqual(getGiftTransitions(view(after), view(after)), []);
  const spectator = getGiftTransitions(getPublicState(before, 'sam'), getPublicState(after, 'sam'))[0];
  assert.match(transferAnnouncement(spectator), /Alex, you’re up again/);
});

test('undo cancels a steal animation without pretending the gift was stolen back', () => {
  let before = setup();
  before = act(before, { type: 'open', giftId: before.gifts[0].id });
  const stolen = act(before, { type: 'steal', giftId: before.gifts[0].id, asPlayerId: 'morgan' });
  const [event] = getGiftTransitions(view(before), view(stolen));
  const undone = act(stolen, { type: 'undo' });
  assert.deepEqual(getGiftTransitions(view(stolen), view(undone)), []);
  assert.equal(transitionStillApplies(event, view(undone)), false);
});

test('a handoff expires once the displaced player has already chosen again', () => {
  let before = setup();
  before = act(before, { type: 'open', giftId: before.gifts[0].id });
  const stolen = act(before, { type: 'steal', giftId: before.gifts[0].id, asPlayerId: 'morgan' });
  const [event] = getGiftTransitions(view(before), view(stolen));
  const nextTurn = act(stolen, { type: 'open', giftId: stolen.gifts[1].id });
  assert.equal(transitionStillApplies(event, view(nextTurn)), false);
});

test('final swaps show both transfers even though only the taken gift gains a steal', () => {
  const before = openAll(setup(2));
  const after = act(before, { type: 'steal', giftId: before.gifts[1].id });
  const [event] = getGiftTransitions(view(before), view(after));
  assert.equal(event.kind, 'swap');
  assert.equal(event.finalSwap, true);
  assert.equal(event.finished, true);
  assert.equal(event.nextPlayerId, null);
  assert.deepEqual(event.moves.map(move => [move.fromId, move.toId, move.gained]), [['alex', 'morgan', 0], ['morgan', 'alex', 1]]);
  assert.match(transferAnnouncement(event), /The party is complete\.$/);
  assert.equal(transitionStillApplies(event, view(act(after, { type: 'undo' }))), false);
});

test('Chaos handoffs follow the engine next player and show a finish when gifts lock', () => {
  const before = openAll(setup(3, { finishMode: 'chaos', maxSteals: 2 }));
  const after = act(before, { type: 'steal', giftId: before.gifts[1].id });
  const [event] = getGiftTransitions(view(before), view(after));
  assert.equal(event.kind, 'swap');
  assert.equal(event.nextPlayerId, 'morgan');
  assert.equal(event.finished, false);
  const lastBefore = openAll(setup(3, { finishMode: 'chaos', maxSteals: 1 }));
  const lastAfter = act(lastBefore, { type: 'steal', giftId: lastBefore.gifts[1].id });
  const [lastEvent] = getGiftTransitions(view(lastBefore), view(lastAfter));
  assert.equal(lastEvent.finished, true);
  assert.equal(lastEvent.nextPlayerId, null);
});

test('a missed steal chain does not invent a direct transfer from the wrong player', () => {
  let before = setup();
  before = act(before, { type: 'open', giftId: before.gifts[0].id });
  let after = act(before, { type: 'steal', giftId: before.gifts[0].id, asPlayerId: 'morgan' });
  after = act(after, { type: 'open', giftId: before.gifts[1].id });
  after = act(after, { type: 'steal', giftId: before.gifts[0].id, asPlayerId: 'sam' });
  assert.equal(after.activePlayerId, 'morgan');
  assert.deepEqual(getGiftTransitions(view(before), view(after)).map(event => event.kind), ['open']);
});

test('joining and room changes do not replay existing moves', () => {
  const state = view(openAll(setup()));
  assert.deepEqual(getGiftTransitions(null, state), []);
  assert.deepEqual(getGiftTransitions({ ...state, id: 'different' }, state), []);
});
