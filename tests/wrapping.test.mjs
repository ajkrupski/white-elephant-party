import test from 'node:test';
import assert from 'node:assert/strict';
import { applyAction, createGame, GameError, getPublicState, resolveWrapping, WRAPPING_OPTIONS } from '../shared/game.mjs';
import { createPresentation, presentationState } from '../public/timeline.mjs';

const selected = { paperColor: 'lavender', pattern: 'stars', bowStyle: 'rosette', bowColor: 'ivory' };
const other = { paperColor: 'coral', pattern: 'stripes', bowStyle: 'ribbon', bowColor: 'navy' };
const reload = value => JSON.parse(JSON.stringify(value));
const act = (game, actor, action) => applyAction(game, actor, action, { shuffle: ids => ids });
const ownGift = (game, player) => game.gifts.find(gift => gift.submittedBy === player);
const invalid = fn => assert.throws(fn, error => error instanceof GameError && error.code === 'INVALID_WRAPPING' && error.status === 400);

function lobby() {
  let game = createGame({ id: 'wrapping-party', title: 'Wrapped gifts', hostId: 'host', hostName: 'Host' });
  game = act(game, 'host', { type: 'join', playerId: 'guest', name: 'Guest' });
  return game;
}

function ready() {
  let game = lobby();
  game = act(game, 'host', { type: 'gift', title: 'Host secret', wrapping: selected });
  return act(game, 'guest', {
    type: 'gift', title: 'Guest secret', description: 'Private description',
    url: 'https://example.com/private-gift', imageUrl: 'https://example.com/private-image.png', wrapping: other,
  });
}

test('wrapping options are immutable and display resolution uses only approved IDs', () => {
  assert.deepEqual(Object.keys(WRAPPING_OPTIONS), ['paperColor', 'pattern', 'bowStyle', 'bowColor']);
  assert.deepEqual(WRAPPING_OPTIONS.paperColor, ['sage', 'coral', 'gold', 'lavender', 'sky', 'cream']);
  assert.deepEqual(WRAPPING_OPTIONS.pattern, ['dots', 'stripes', 'stars', 'plain']);
  assert.deepEqual(WRAPPING_OPTIONS.bowStyle, ['classic', 'rosette', 'ribbon']);
  assert.deepEqual(WRAPPING_OPTIONS.bowColor, ['evergreen', 'cranberry', 'gold', 'navy', 'plum', 'ivory']);
  assert.ok(Object.isFrozen(WRAPPING_OPTIONS));
  for (const values of Object.values(WRAPPING_OPTIONS)) assert.ok(Object.isFrozen(values));
  assert.deepEqual(resolveWrapping(undefined), { paperColor: 'sage', pattern: 'dots', bowStyle: 'classic', bowColor: 'evergreen' });
  assert.deepEqual(resolveWrapping(undefined, 5), { paperColor: 'cream', pattern: 'stripes', bowStyle: 'ribbon', bowColor: 'ivory' });
  for (const index of [-1, 0.5, NaN, Infinity, '2', Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(resolveWrapping(undefined, index), resolveWrapping());
  }
  const normalized = resolveWrapping({ ...selected, paperColor: 'url(javascript:alert(1))', secret: 'private' }, 1);
  assert.deepEqual(normalized, { ...selected, paperColor: 'coral' });
  for (const value of [null, [], 'red', 1]) assert.deepEqual(resolveWrapping(value, 1), resolveWrapping(undefined, 1));
  assert.deepEqual(resolveWrapping(Object.create(selected), 1), resolveWrapping(undefined, 1));
  const resolved = resolveWrapping(selected);
  assert.deepEqual(resolved, selected);
  assert.notEqual(resolved, selected);
});

test('every offered wrapping choice can be submitted and survives JSON persistence', () => {
  let game = lobby();
  for (const [key, values] of Object.entries(WRAPPING_OPTIONS)) {
    for (const value of values) {
      const wrapping = { ...selected, [key]: value };
      game = reload(act(game, 'host', { type: 'gift', title: 'Gift', wrapping }));
      assert.deepEqual(ownGift(game, 'host').wrapping, wrapping);
      assert.deepEqual(getPublicState(game, 'host').myGift.wrapping, wrapping);
    }
  }
  assert.equal(game.gifts.length, 1);
});

test('submitted wrapping requires an object with exactly four approved fields', () => {
  const game = ready();
  const original = reload(game);
  const malformed = [undefined, null, false, 4, 'sage', [], [selected], {},
    { ...selected, extra: 'hidden giver' },
    { ...selected, title: 'Secret gift' },
    JSON.parse('{"paperColor":"sage","pattern":"dots","bowStyle":"classic","bowColor":"gold","__proto__":{"polluted":true}}'),
    Object.create(selected),
    Object.assign(Object.create({ custom: true }), selected),
    Object.assign(new Date(), selected),
    { ...selected, [Symbol('extra')]: 'secret' },
  ];
  for (const key of Object.keys(selected)) {
    const missing = { ...selected };
    delete missing[key];
    malformed.push(missing);
  }
  for (const wrapping of malformed) invalid(() => act(game, 'host', { type: 'gift', title: 'Changed', wrapping }));
  assert.deepEqual(game, original);
  assert.equal({}.polluted, undefined);
});

test('wrapping values reject CSS, markup, alternate casing and wrong types', () => {
  const game = lobby();
  for (const key of Object.keys(selected)) {
    for (const value of ['', 'SAGE', '#ffffff', 'red; background:url(https://example.com)', '<img src=x onerror=alert(1)>',
      'var(--secret)', null, undefined, 1, true, ['sage'], { toString: () => selected[key] }]) {
      invalid(() => act(game, 'host', { type: 'gift', title: 'Gift', wrapping: { ...selected, [key]: value } }));
    }
  }
  assert.equal(game.gifts.length, 0);
});

test('own gift edits round-trip selections and old clients preserve the chosen wrapping', () => {
  let game = ready();
  const id = ownGift(game, 'host').id;
  const guest = reload(ownGift(game, 'guest'));
  game = act(game, 'host', { type: 'gift', title: 'New title', wrapping: other });
  assert.equal(ownGift(game, 'host').id, id);
  assert.deepEqual(ownGift(game, 'host').wrapping, other);
  game = reload(act(game, 'host', { type: 'gift', title: 'Old client edit', description: 'Changed text' }));
  assert.deepEqual(getPublicState(game, 'host').myGift.wrapping, other);
  assert.deepEqual(ownGift(game, 'guest'), guest);
  const view = getPublicState(game, 'host');
  view.myGift.wrapping.paperColor = 'cream';
  view.gifts[0].wrapping.bowColor = 'plum';
  assert.deepEqual(ownGift(game, 'host').wrapping, other);
  assert.equal(game.gifts.length, 2);
});

test('public wrapping never exposes concealed gift contents or submitters, even to the host', () => {
  const game = ready();
  // Old or corrupted storage must not pass arbitrary fields through the style projection.
  ownGift(game, 'guest').wrapping.secret = 'Secret giver metadata';
  for (const viewer of ['host', 'guest']) {
    const state = getPublicState(game, viewer);
    for (const gift of state.gifts) {
      assert.equal(gift.title, null);
      assert.equal(gift.description, null);
      assert.equal(gift.url, null);
      assert.equal(gift.imageUrl, null);
      assert.equal(gift.submittedBy, null);
      assert.equal(gift.ownerId, null);
      assert.deepEqual(gift.wrapping, gift.id === ownGift(game, 'host').id ? selected : other);
      assert.deepEqual(Object.keys(gift.wrapping), Object.keys(WRAPPING_OPTIONS));
    }
    assert.equal(JSON.stringify(state).includes('Secret giver metadata'), false);
    assert.equal(state.myGift.id, ownGift(game, viewer).id);
    assert.equal(JSON.stringify(state.gifts).includes('Private description'), false);
    assert.equal(JSON.stringify(state.gifts).includes('private-image'), false);
    assert.deepEqual(state.results, []);
  }
});

test('new gifts store deterministic defaults and retain them when another gift is removed', () => {
  let game = lobby();
  game = act(game, 'host', { type: 'join', playerId: 'third', name: 'Third' });
  for (const player of ['host', 'guest', 'third']) game = act(game, player, { type: 'gift', title: player + ' gift' });
  game.gifts.forEach((gift, index) => assert.deepEqual(gift.wrapping, resolveWrapping(undefined, index)));
  const third = reload(ownGift(game, 'third'));
  game = act(game, 'host', { type: 'remove', playerId: 'guest' });
  assert.deepEqual(ownGift(game, 'third'), third);
  assert.deepEqual(getPublicState(reload(game), 'third').myGift.wrapping, third.wrapping);
});

test('legacy gift defaults remain readable and materialize before a removal changes indices', () => {
  let game = ready();
  game = act(game, 'host', { type: 'join', playerId: 'third', name: 'Third' });
  game = act(game, 'third', { type: 'gift', title: 'Third gift' });
  for (const gift of game.gifts) delete gift.wrapping;
  const legacy = reload(game);
  const before = getPublicState(game, 'third');
  before.gifts.forEach((gift, index) => assert.deepEqual(gift.wrapping, resolveWrapping(undefined, index)));
  assert.deepEqual(before.myGift.wrapping, resolveWrapping(undefined, 2));
  assert.deepEqual(game, legacy, 'projection must not mutate retained storage');
  game = act(game, 'host', { type: 'remove', playerId: 'guest' });
  assert.deepEqual(ownGift(game, 'third').wrapping, resolveWrapping(undefined, 2));
  game = reload(act(game, 'third', { type: 'gift', title: 'Old client legacy edit' }));
  assert.deepEqual(getPublicState(game, 'third').myGift.wrapping, resolveWrapping(undefined, 2));
});

test('styles remain unchanged through persisted opening presentations, steals and undo', () => {
  let game = reload(act(ready(), 'host', { type: 'start' }));
  const giftId = ownGift(game, 'guest').id;
  const before = getPublicState(game, 'host');
  game = reload(act(game, 'host', { type: 'open', giftId }));
  const after = getPublicState(game, 'host');
  const presentation = reload(createPresentation(before, after, 1000, 'opening'));
  assert.equal(presentation.event.kind, 'open');
  assert.deepEqual(presentation.event.gift.wrapping, other);
  for (const at of [1000, presentation.startsAt, presentation.revealsAt, presentation.endsAt]) {
    const view = presentationState(after, presentation, at);
    assert.deepEqual(view.gifts.find(gift => gift.id === giftId).wrapping, other);
  }
  game = reload(act(game, 'guest', { type: 'steal', giftId }));
  assert.deepEqual(ownGift(game, 'guest').wrapping, other);
  game = reload(act(game, 'host', { type: 'undo' }));
  assert.deepEqual(ownGift(game, 'guest').wrapping, other);
  game = reload(act(game, 'host', { type: 'undo' }));
  const undone = getPublicState(game, 'host').gifts.find(gift => gift.id === giftId);
  assert.equal(undone.opened, false);
  assert.equal(undone.previouslyRevealed, true);
  assert.deepEqual(undone.wrapping, other);
  assert.deepEqual(ownGift(game, 'host').wrapping, selected);
});

test('wrapping edits obey existing lobby and own-gift restrictions', () => {
  const game = ready();
  assert.throws(() => act(game, 'host', { type: 'gift', title: 'Changed', wrapping: other, asPlayerId: 'guest' }),
    error => error instanceof GameError && error.code === 'INVALID_ACTION' && error.status === 403);
  const started = act(game, 'host', { type: 'start' });
  assert.throws(() => act(started, 'host', { type: 'gift', title: 'Changed', wrapping: other }),
    error => error instanceof GameError && error.code === 'WRONG_PHASE' && error.status === 409);
  assert.deepEqual(ownGift(started, 'host').wrapping, selected);
});
