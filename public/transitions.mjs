// Derive presentation from confirmed public snapshots, never from an attempted click.
export function getGiftTransitions(previous, next) {
  if (!previous || !next || previous.id !== next.id) return [];
  const before = new Map(previous.gifts.map(gift => [gift.id, gift]));
  const name = id => next.players.find(player => player.id === id)?.name || 'Someone';
  const opened = next.gifts.flatMap((gift, index) => gift.opened && before.get(gift.id)?.opened === false
    ? [{ kind: 'open', gift: { ...gift, pattern: index % 6, number: index + 1 } }] : []);
  const moved = next.gifts.filter(gift => {
    const old = before.get(gift.id);
    return gift.opened && old?.opened && old.ownerId && gift.ownerId && old.ownerId !== gift.ownerId;
  }).map(gift => {
    const old = before.get(gift.id);
    return { gift, fromId: old.ownerId, fromName: name(old.ownerId), toId: gift.ownerId,
      toName: name(gift.ownerId), gained: gift.stealCount - old.stealCount };
  });
  const steal = moved.length === 1 && moved[0].gained === 1 && next.phase === 'playing'
    && next.activePlayerId === moved[0].fromId && next.blockedGiftId === moved[0].gift.id;
  const swap = moved.length === 2 && ['final', 'chaos'].includes(previous.phase)
    && moved[0].fromId === moved[1].toId && moved[1].fromId === moved[0].toId
    && moved.every(move => move.gained === 0 || move.gained === 1) && moved.some(move => move.gained === 1);
  // Undo lowers counters. Missed chains may move a gift several times; don't
  // invent a direct steal or call an old owner the next player in that case.
  if (steal || swap) opened.push({ kind: steal ? 'steal' : 'swap', moves: moved,
    phase: next.phase, finalSwap: previous.phase === 'final', nextPlayerId: next.activePlayerId,
    nextPlayerName: next.activePlayerId ? name(next.activePlayerId) : null,
    nextIsYou: next.activePlayerId === next.myId, finished: next.phase === 'finished' });
  return opened;
}

export function transitionStillApplies(event, next) {
  if (event.kind === 'open') return next.gifts.some(gift => gift.id === event.gift.id && gift.opened && gift.ownerId === event.gift.ownerId);
  return next.phase === event.phase && next.activePlayerId === event.nextPlayerId
    && event.moves.every(move => next.gifts.some(gift => gift.id === move.gift.id && gift.opened
      && gift.ownerId === move.toId && gift.stealCount === move.gift.stealCount));
}

export function transferAnnouncement(event) {
  const movement = event.kind === 'steal'
    ? `${event.moves[0].toName} stole “${event.moves[0].gift.title}” from ${event.moves[0].fromName}.`
    : event.moves.map(move => `${move.toName} gets “${move.gift.title}” from ${move.fromName}.`).join(' ');
  return `${movement} ${event.finished ? 'The party is complete.' : `${event.nextIsYou ? 'You’re' : `${event.nextPlayerName}, you’re`} up${event.kind === 'steal' ? ' again' : ' next'}.`}`;
}
