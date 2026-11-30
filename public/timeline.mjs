import { getGiftTransitions } from './transitions.mjs';

// One persisted schedule per move. A short lead gives the one-second polling
// clients time to receive it before the animation begins.
export const PRESENTATION_LEAD_MS = 2000;

export function createPresentation(previous, next, now, id) {
  const event = getGiftTransitions(previous, next)[0];
  if (!event) return null;
  delete event.nextIsYou;
  const swap = event.kind === 'swap';
  // Show the chosen gift arriving first, then the initiator's gift in return.
  if (swap) event.moves.sort((a, b) => Number(b.toId === previous.activePlayerId) - Number(a.toId === previous.activePlayerId));
  const startsAt = now + PRESENTATION_LEAD_MS;
  const ids = new Set(event.kind === 'open' ? [event.gift.id] : event.moves.map(move => move.gift.id));
  return {
    id, event, startsAt,
    ...(swap ? { secondTransferAt: startsAt + 1800 } : {}),
    revealsAt: startsAt + (event.kind === 'open' ? 950 : swap ? 3200 : 1100),
    endsAt: startsAt + (event.kind === 'open' ? 3000 : swap ? 5000 : 3200),
    // Only public fields needed to hold the board during the presentation.
    // Never persist a viewer's myGift/session in this shared snapshot.
    before: {
      phase: previous.phase, activePlayerId: previous.activePlayerId,
      blockedGiftId: previous.blockedGiftId,
      gifts: previous.gifts.filter(gift => ids.has(gift.id)),
      eventIds: next.history.filter(item => !previous.history.some(old => old.id === item.id)).map(item => item.id),
    },
  };
}

export function presentationActive(presentation, now) {
  return !!presentation && now < presentation.endsAt;
}

export function presentationState(next, presentation, now) {
  if (!presentationActive(presentation, now)) return { ...next, presentation: null };
  const { before, ...schedule } = presentation;
  const gifts = next.gifts.map(gift => before.gifts.find(old => old.id === gift.id) || gift);
  return {
    ...next, phase: before.phase, activePlayerId: before.activePlayerId,
    blockedGiftId: before.blockedGiftId, gifts, results: [],
    players: next.players.map(player => ({ ...player, heldGiftId: gifts.find(gift => gift.ownerId === player.id)?.id || null })),
    history: next.history.filter(item => !before.eventIds.includes(item.id)),
    presentation: schedule,
  };
}

export function presentationStage(presentation, now) {
  if (now >= presentation.endsAt) return 'finished';
  if (now >= presentation.endsAt - 250) return 'leaving';
  if (now >= presentation.revealsAt) return 'revealed';
  if (now >= presentation.secondTransferAt) return 'returning';
  return now >= presentation.startsAt ? 'playing' : 'waiting';
}

// Calibrate against server timestamps using a monotonic browser clock. The
// lowest-delay recent sample limits skew from variable network/DB latency.
export function createServerClock(tick = () => performance.now(), wall = () => Date.now()) {
  let offset = wall() - tick();
  let samples = [];
  return {
    now: () => tick() + offset,
    sample(sent, received, serverReceived, serverSent) {
      if (![sent, received, serverReceived, serverSent].every(Number.isFinite)
        || received < sent || serverSent < serverReceived) return;
      const delay = Math.max(0, received - sent - (serverSent - serverReceived));
      samples.push({ offset: (serverReceived - sent + serverSent - received) / 2, delay });
      samples = samples.slice(-8);
      offset = samples.reduce((best, sample) => sample.delay <= best.delay ? sample : best).offset;
    },
  };
}
