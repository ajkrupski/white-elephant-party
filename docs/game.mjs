/** Pure, JSON-serializable White Elephant rules. Authentication belongs to the API. */
export class GameError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'GameError';
    this.code = code;
    this.status = status;
  }
}

const MAX_PLAYERS = 50;
const MAX_UNDO = 40;
const MAX_HISTORY = 120;
const copy = (value) => JSON.parse(JSON.stringify(value));
const fail = (code, message, status = 400) => { throw new GameError(code, message, status); };

export const WRAPPING_OPTIONS = Object.freeze({
  paperColor: Object.freeze(['sage', 'coral', 'gold', 'lavender', 'sky', 'cream']),
  pattern: Object.freeze(['dots', 'stripes', 'stars', 'plain']),
  bowStyle: Object.freeze(['classic', 'rosette', 'ribbon']),
  bowColor: Object.freeze(['evergreen', 'cranberry', 'gold', 'navy', 'plum', 'ivory']),
});
const WRAPPING_KEYS = Object.keys(WRAPPING_OPTIONS);

/** Display only approved style IDs, including when reading a legacy gift. */
export function resolveWrapping(value, index = 0) {
  const position = Number.isSafeInteger(index) && index >= 0 ? index : 0;
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return Object.fromEntries(WRAPPING_KEYS.map((key) => {
    const options = WRAPPING_OPTIONS[key];
    const selected = Object.hasOwn(source, key) ? source[key] : undefined;
    return [key, options.includes(selected) ? selected : options[position % options.length]];
  }));
}

function submittedWrapping(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Reflect.ownKeys(value).length !== WRAPPING_KEYS.length
    || WRAPPING_KEYS.some((key) => !Object.hasOwn(value, key) || !WRAPPING_OPTIONS[key].includes(value[key]))) {
    fail('INVALID_WRAPPING', 'Choose a wrapping paper color, pattern, bow style, and bow color from the available options.');
  }
  return resolveWrapping(value);
}

function text(value, label, maximum, { optional = false, multiline = false } = {}) {
  if (optional && (value === undefined || value === null || value === '')) return '';
  if (typeof value !== 'string') fail('INVALID_INPUT', label + ' must be text.');
  const clean = value.trim();
  if ((!optional && !clean) || clean.length > maximum) {
    fail('INVALID_INPUT', label + ' must contain ' + (optional ? 'at most ' : '1–') + maximum + ' characters.');
  }
  const controls = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
  if (controls.test(clean)) fail('INVALID_INPUT', label + ' contains unsupported characters.');
  return clean;
}

function identifier(value, label) {
  return text(value, label, 128);
}

function safeUrl(value, label) {
  const raw = text(value, label, 2048, { optional: true });
  if (!raw) return '';
  let url;
  try { url = new URL(raw); } catch { fail('INVALID_URL', label + ' must be a complete http or https link.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    fail('INVALID_URL', label + ' must be an http or https link without embedded credentials.');
  }
  if (url.href.length > 2048) fail('INVALID_URL', label + ' is too long after encoding.');
  return url.href;
}

function normalizeName(value) {
  return value.normalize('NFKC').toLocaleLowerCase('en-US');
}

function randomId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  if (globalThis.crypto?.getRandomValues) {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  // IDs identify gifts, not sessions or secrets. Server credentials never use this fallback.
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
}

function randomBelow(maximum) {
  if (!globalThis.crypto?.getRandomValues) return Math.floor(Math.random() * maximum);
  const limit = Math.floor(0x100000000 / maximum) * maximum;
  const sample = new Uint32Array(1);
  do { globalThis.crypto.getRandomValues(sample); } while (sample[0] >= limit);
  return sample[0] % maximum;
}

function defaultShuffle(values) {
  for (let i = values.length - 1; i > 0; i -= 1) {
    const j = randomBelow(i + 1);
    [values[i], values[j]] = [values[j], values[i]];
  }
  return values;
}

function now(context = {}) {
  const value = typeof context.now === 'function' ? context.now() : context.now;
  return value ? new Date(value).toISOString() : new Date().toISOString();
}

function record(game, message, context) {
  game._eventSeq = (game._eventSeq || 0) + 1;
  const event = { id: 'event-' + game._eventSeq, text: message, at: now(context) };
  game.history.push(event);
  if (game.history.length > MAX_HISTORY) game.history.splice(0, game.history.length - MAX_HISTORY);
  return event.id;
}

function requireHost(game, actorId) {
  if (actorId !== game.hostId) fail('HOST_ONLY', 'Only the host can do that.', 403);
}

function requirePhase(game, phases) {
  if (!phases.includes(game.phase)) fail('WRONG_PHASE', 'That action is not available at this point in the party.', 409);
}

function getPlayer(game, id) {
  return game.players.find((player) => player.id === id);
}

function getGift(game, id) {
  const gift = game.gifts.find((candidate) => candidate.id === id);
  if (!gift) fail('GIFT_NOT_FOUND', 'That gift is no longer available.', 404);
  return gift;
}

function ownedGift(game, playerId) {
  return game.gifts.find((gift) => gift.ownerId === playerId);
}

function isLocked(game, gift) {
  return gift.stealCount >= game.rules.maxSteals;
}

function activeActor(game, actorId, action) {
  let id = actorId;
  if (action.asPlayerId !== undefined && action.asPlayerId !== null) {
    requireHost(game, actorId);
    id = action.asPlayerId;
  }
  const player = getPlayer(game, id);
  if (!player) fail('PLAYER_NOT_FOUND', 'That player is not in this room.', 404);
  if (game.paused) fail('GAME_PAUSED', 'The host has paused the party.', 409);
  if (game.activePlayerId !== id) fail('NOT_YOUR_TURN', 'It is not your turn. The board has been refreshed.', 409);
  return player;
}

function hostSuffix(actorId, player) {
  return actorId === player.id ? '' : ' The host played for them.';
}

function rememberRevealed(game, id) {
  if (!game.revealedIds.includes(id)) game.revealedIds.push(id);
}

function finish(game) {
  game.phase = 'finished';
  game.paused = false;
  game.activePlayerId = null;
  game.blockedGiftId = null;
  for (const gift of game.gifts) rememberRevealed(game, gift.id);
}

function advanceChaosTurn(game, startIndex) {
  game.blockedGiftId = null;
  const unlocked = game.gifts.filter((gift) => gift.opened && gift.ownerId && !isLocked(game, gift));
  if (unlocked.length < 2) {
    finish(game);
    return;
  }
  game.phase = 'chaos';
  // The cursor follows the original draw order, not the recipient of a swapped gift.
  for (let offset = 0; offset < game.turnOrder.length; offset += 1) {
    const index = (startIndex + offset) % game.turnOrder.length;
    const playerId = game.turnOrder[index];
    const gift = ownedGift(game, playerId);
    if (gift && !isLocked(game, gift)) {
      game.turnIndex = index;
      game.activePlayerId = playerId;
      return;
    }
  }
  // Every valid game has one holder per gift, so this is only a defensive fallback.
  finish(game);
}

function advanceRegularTurn(game) {
  game.turnIndex += 1;
  game.blockedGiftId = null;
  if (game.turnIndex < game.turnOrder.length) {
    game.activePlayerId = game.turnOrder[game.turnIndex];
    return;
  }
  if (game.rules.finishMode === 'chaos') {
    advanceChaosTurn(game, 0);
    return;
  }
  const firstPlayer = game.turnOrder[0];
  const firstGift = ownedGift(game, firstPlayer);
  const possibleSwap = firstGift && !isLocked(game, firstGift) && game.gifts.some((gift) =>
    gift.opened && gift.ownerId && gift.ownerId !== firstPlayer && !isLocked(game, gift));
  if (game.rules.finalSwap && possibleSwap) {
    game.phase = 'final';
    game.activePlayerId = firstPlayer;
  } else {
    finish(game);
  }
}

function snapshot(game) {
  // Gift text is intentionally not copied: bounded undo stays compact even with 50 long descriptions.
  return {
    phase: game.phase,
    turnIndex: game.turnIndex,
    activePlayerId: game.activePlayerId,
    blockedGiftId: game.blockedGiftId,
    gifts: game.gifts.map(({ id, opened, ownerId, stealCount }) => ({ id, opened, ownerId, stealCount })),
  };
}

function saveUndo(game, before, eventId) {
  game._undo.push({ before, eventId });
  if (game._undo.length > MAX_UNDO) game._undo.shift();
}

export function createGame({ id, title, hostId, hostName, rules = {} } = {}) {
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) {
    fail('INVALID_RULES', 'Party rules must be an object.');
  }
  const maximum = rules.maxSteals ?? 3;
  const finalSwap = rules.finalSwap ?? true;
  const finishMode = rules.finishMode === undefined ? 'classic' : rules.finishMode;
  if (!Number.isInteger(maximum) || maximum < 1 || maximum > 5) {
    fail('INVALID_RULES', 'The steal limit must be a whole number from 1 to 5.');
  }
  if (typeof finalSwap !== 'boolean') fail('INVALID_RULES', 'The final swap setting must be true or false.');
  if (!['classic', 'chaos'].includes(finishMode)) {
    fail('INVALID_RULES', 'Choose Classic or Chaos finish.');
  }
  const game = {
    schemaVersion: 1,
    id: identifier(id, 'Room ID'),
    title: text(title, 'Party name', 80),
    hostId: identifier(hostId, 'Host ID'),
    rules: { maxSteals: maximum, finalSwap: finishMode === 'chaos' ? false : finalSwap, finishMode },
    phase: 'lobby',
    paused: false,
    players: [{ id: identifier(hostId, 'Host ID'), name: text(hostName, 'Your name', 32) }],
    gifts: [],
    turnOrder: [],
    turnIndex: 0,
    activePlayerId: null,
    blockedGiftId: null,
    history: [],
    revealedIds: [],
    _undo: [],
    _eventSeq: 0,
  };
  record(game, game.players[0].name + ' created the party.');
  return game;
}

export function applyAction(original, actorId, action, context = {}) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) fail('INVALID_ACTION', 'Choose a valid action.');
  if (!getPlayer(original, actorId)) fail('NOT_A_MEMBER', 'Join this party before taking an action.', 403);
  const game = copy(original);
  const actor = getPlayer(game, actorId);
  // Persist legacy defaults before removals can change a gift's display index.
  for (const [index, gift] of game.gifts.entries()) gift.wrapping = resolveWrapping(gift.wrapping, index);

  switch (action.type) {
    case 'join': {
      requireHost(game, actorId);
      requirePhase(game, ['lobby']);
      if (game.players.length >= MAX_PLAYERS) fail('ROOM_FULL', 'This party already has 50 players.', 409);
      const id = identifier(action.playerId, 'Player ID');
      const name = text(action.name, 'Your name', 32);
      if (getPlayer(game, id)) fail('DUPLICATE_PLAYER', 'This player already joined.', 409);
      if (game.players.some((player) => normalizeName(player.name) === normalizeName(name))) {
        fail('NAME_TAKEN', 'That name is already in this party. Add an initial or use another name.', 409);
      }
      game.players.push({ id, name });
      record(game, name + ' joined the party.', context);
      break;
    }
    case 'remove': {
      requireHost(game, actorId);
      requirePhase(game, ['lobby']);
      const player = getPlayer(game, action.playerId);
      if (!player) fail('PLAYER_NOT_FOUND', 'That player is not in this room.', 404);
      if (player.id === game.hostId) fail('CANNOT_REMOVE_HOST', 'The host cannot be removed.', 400);
      game.players = game.players.filter((candidate) => candidate.id !== player.id);
      game.gifts = game.gifts.filter((gift) => gift.submittedBy !== player.id);
      record(game, actor.name + ' removed ' + player.name + ' from the lobby.', context);
      break;
    }
    case 'gift': {
      requirePhase(game, ['lobby']);
      if (action.asPlayerId !== undefined) fail('INVALID_ACTION', 'Submit only your own gift.', 403);
      const details = {
        title: text(action.title, 'Gift title', 120),
        description: text(action.description, 'Gift description', 2000, { optional: true, multiline: true }),
        url: safeUrl(action.url, 'Gift link'),
        imageUrl: safeUrl(action.imageUrl, 'Image link'),
      };
      const existing = game.gifts.find((gift) => gift.submittedBy === actorId);
      details.wrapping = Object.hasOwn(action, 'wrapping')
        ? submittedWrapping(action.wrapping)
        : existing?.wrapping || resolveWrapping(undefined, game.gifts.length);
      if (existing) {
        Object.assign(existing, details);
      } else {
        game.gifts.push({ id: randomId(), submittedBy: actorId, ...details, opened: false, ownerId: null, stealCount: 0 });
      }
      record(game, actor.name + (existing ? ' updated their wrapped gift.' : ' added a wrapped gift.'), context);
      break;
    }
    case 'start': {
      requireHost(game, actorId);
      requirePhase(game, ['lobby']);
      if (game.players.length < 2) fail('MORE_PLAYERS_NEEDED', 'At least two players are needed to start.', 409);
      if (game.players.some((player) => !game.gifts.some((gift) => gift.submittedBy === player.id))) {
        fail('GIFTS_MISSING', 'Every player needs to add a gift before the party starts.', 409);
      }
      const ids = game.players.map((player) => player.id);
      const input = [...ids];
      const shuffled = (context.shuffle || defaultShuffle)(input) || input;
      if (!Array.isArray(shuffled) || shuffled.length !== ids.length || new Set(shuffled).size !== ids.length || shuffled.some((id) => !ids.includes(id))) {
        fail('INVALID_SHUFFLE', 'The turn order could not be created. Try again.', 500);
      }
      game.turnOrder = [...shuffled];
      game.turnIndex = 0;
      game.activePlayerId = game.turnOrder[0];
      game.phase = 'playing';
      game.paused = false;
      game.blockedGiftId = null;
      record(game, actor.name + ' started the party. ' + getPlayer(game, game.activePlayerId).name + ' goes first.', context);
      break;
    }
    case 'open': {
      requirePhase(game, ['playing']);
      const player = activeActor(game, actorId, action);
      const gift = getGift(game, action.giftId);
      if (gift.opened) fail('ALREADY_OPENED', 'That gift has already been opened.', 409);
      if (ownedGift(game, player.id)) fail('ALREADY_HAS_GIFT', 'You already have a gift.', 409);
      const before = snapshot(game);
      gift.opened = true;
      gift.ownerId = player.id;
      rememberRevealed(game, gift.id);
      const eventId = record(game, player.name + ' opened “' + gift.title + '”.' + hostSuffix(actorId, player), context);
      advanceRegularTurn(game);
      saveUndo(game, before, eventId);
      break;
    }
    case 'steal': {
      requirePhase(game, ['playing', 'final', 'chaos']);
      const player = activeActor(game, actorId, action);
      const gift = getGift(game, action.giftId);
      if (!gift.opened || !gift.ownerId) fail('NOT_OPENED', 'Open a wrapped gift before it can be stolen.', 409);
      if (gift.ownerId === player.id) fail('OWN_GIFT', 'Choose a gift held by another player.', 409);
      if (isLocked(game, gift)) fail('GIFT_LOCKED', 'That gift has reached its steal limit.', 409);
      if (game.phase === 'playing' && game.blockedGiftId === gift.id) fail('NO_STEAL_BACK', 'You cannot immediately steal back that gift.', 409);
      const before = snapshot(game);
      const previousOwner = getPlayer(game, gift.ownerId);
      const held = ownedGift(game, player.id);
      if (game.phase === 'chaos') {
        if (!held || !held.opened || isLocked(game, held)) {
          fail('CHAOS_SWAP_UNAVAILABLE', 'You need an unlocked gift to swap during Chaos finish.', 409);
        }
        held.ownerId = previousOwner.id;
        gift.ownerId = player.id;
        held.stealCount += 1;
        gift.stealCount += 1;
        const eventId = record(game, player.name + ' swapped “' + held.title + '” for “' + gift.title + '” in Chaos finish. Both gifts gained a steal.' + hostSuffix(actorId, player), context);
        advanceChaosTurn(game, game.turnIndex + 1);
        saveUndo(game, before, eventId);
      } else if (game.phase === 'final') {
        if (!held || isLocked(game, held)) fail('FINAL_SWAP_UNAVAILABLE', 'Your gift is locked, so it cannot be swapped.', 409);
        held.ownerId = previousOwner.id;
        gift.ownerId = player.id;
        gift.stealCount += 1;
        const eventId = record(game, player.name + ' made the final swap: “' + gift.title + '” for “' + held.title + '”.' + hostSuffix(actorId, player), context);
        finish(game);
        saveUndo(game, before, eventId);
      } else {
        if (held) fail('ALREADY_HAS_GIFT', 'You already have a gift.', 409);
        gift.ownerId = player.id;
        gift.stealCount += 1;
        game.activePlayerId = previousOwner.id;
        game.blockedGiftId = gift.id;
        const eventId = record(game, player.name + ' stole “' + gift.title + '” from ' + previousOwner.name + '.' + hostSuffix(actorId, player), context);
        saveUndo(game, before, eventId);
      }
      break;
    }
    case 'pass': {
      requirePhase(game, ['final']);
      const player = activeActor(game, actorId, action);
      const before = snapshot(game);
      const eventId = record(game, player.name + ' kept their gift. The party is complete.' + hostSuffix(actorId, player), context);
      finish(game);
      saveUndo(game, before, eventId);
      break;
    }
    case 'pause': {
      requireHost(game, actorId);
      requirePhase(game, ['playing', 'final', 'chaos']);
      if (game.paused) fail('ALREADY_PAUSED', 'The party is already paused.', 409);
      game.paused = true;
      record(game, actor.name + ' paused the party.', context);
      break;
    }
    case 'resume': {
      requireHost(game, actorId);
      requirePhase(game, ['playing', 'final', 'chaos']);
      if (!game.paused) fail('NOT_PAUSED', 'The party is already running.', 409);
      game.paused = false;
      record(game, actor.name + ' resumed the party.', context);
      break;
    }
    case 'end': {
      requireHost(game, actorId);
      requirePhase(game, ['playing', 'final', 'chaos']);
      const before = snapshot(game);
      const eventId = record(game, actor.name + ' ended the party early. Unclaimed gifts are listed in the results.', context);
      finish(game);
      saveUndo(game, before, eventId);
      break;
    }
    case 'undo': {
      requireHost(game, actorId);
      if (!game._undo.length) fail('NOTHING_TO_UNDO', 'There is no move to undo yet.', 409);
      const previous = game._undo.pop();
      const fields = previous.before;
      game.phase = fields.phase;
      game.turnIndex = fields.turnIndex;
      game.activePlayerId = fields.activePlayerId;
      game.blockedGiftId = fields.blockedGiftId;
      for (const values of fields.gifts) Object.assign(getGift(game, values.id), values);
      const event = game.history.find((item) => item.id === previous.eventId);
      if (event) {
        event.text += ' (undone)';
        event.undone = true;
      }
      record(game, actor.name + ' undid the last move. Gifts already revealed remain visible.', context);
      break;
    }
    default:
      fail('UNKNOWN_ACTION', 'That action is not supported.');
  }
  return game;
}

export function getPublicState(game, viewerId) {
  if (!getPlayer(game, viewerId)) fail('NOT_A_MEMBER', 'Join this party to view the board.', 403);
  const visibleIds = new Set(game.revealedIds || []);
  const own = game.gifts.find((gift) => gift.submittedBy === viewerId);
  const giftDetails = (gift) => ({
    id: gift.id, title: gift.title, description: gift.description, url: gift.url, imageUrl: gift.imageUrl,
    wrapping: resolveWrapping(gift.wrapping, game.gifts.indexOf(gift)),
  });
  const players = game.players.map((player) => {
    const position = game.turnOrder.indexOf(player.id);
    return {
      id: player.id,
      name: player.name,
      giftSubmitted: game.gifts.some((gift) => gift.submittedBy === player.id),
      heldGiftId: ownedGift(game, player.id)?.id || null,
      turnNumber: position < 0 ? null : position + 1,
    };
  });
  return {
    id: game.id,
    title: game.title,
    phase: game.phase,
    paused: game.paused,
    hostId: game.hostId,
    myId: viewerId,
    isHost: viewerId === game.hostId,
    version: game.version || 0,
    rules: { ...game.rules, finishMode: game.rules.finishMode || 'classic' },
    players,
    gifts: game.gifts.map((gift, index) => {
      const visible = gift.opened || visibleIds.has(gift.id) || game.phase === 'finished';
      return {
        id: gift.id,
        opened: gift.opened,
        previouslyRevealed: !gift.opened && visible,
        ownerId: gift.ownerId,
        stealCount: gift.stealCount,
        locked: isLocked(game, gift),
        wrapping: resolveWrapping(gift.wrapping, index),
        title: visible ? gift.title : null,
        description: visible ? gift.description : null,
        url: visible ? gift.url : null,
        imageUrl: visible ? gift.imageUrl : null,
        submittedBy: game.phase === 'finished' ? gift.submittedBy : null,
      };
    }),
    myGift: own ? giftDetails(own) : null,
    turnOrder: [...game.turnOrder],
    activePlayerId: game.activePlayerId,
    blockedGiftId: game.blockedGiftId,
    history: game.history.map(({ id, text: message, at, undone }) => ({ id, text: message, at, ...(undone ? { undone: true } : {}) })),
    canUndo: viewerId === game.hostId && game._undo.length > 0,
    results: game.phase === 'finished' ? game.gifts.map((gift) => ({
      giftId: gift.id,
      title: gift.title,
      url: gift.url,
      imageUrl: gift.imageUrl,
      giverId: gift.submittedBy,
      giverName: getPlayer(game, gift.submittedBy)?.name || 'Unknown player',
      winnerId: gift.ownerId || null,
      winnerName: getPlayer(game, gift.ownerId)?.name || null,
    })) : [],
  };
}
