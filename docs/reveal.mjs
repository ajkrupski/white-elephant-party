import { presentationStage } from './timeline.mjs';
import { transferAnnouncement } from './transitions.mjs';

// The server owns the schedule and the turn lock. Clients join the current
// point on that timeline; receipt time never starts a fresh animation.
export function createGiftReveal({ root, escape, safeUrl, giftEmoji, present, initials, now = Date.now,
  onComplete, schedule = setTimeout, cancel = clearTimeout }) {
  if (!root) {
    root = document.createElement('div');
    root.id = 'reveal-root';
    document.body.append(root);
  }
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let current = null;
  let timer;
  let painted = '';
  let completedId = null;

  function clear() {
    cancel(timer);
    current = null;
    painted = '';
    root.replaceChildren();
  }

  function finish() {
    const completed = current;
    if (!completed) return;
    completedId = completed.id;
    clear();
    onComplete(completed.event);
  }

  function opening(event, stage) {
    const gift = event.gift;
    const image = safeUrl(gift.imageUrl);
    const revealed = ['revealed', 'leaving'].includes(stage);
    const confetti = Array.from({ length: 42 }, (_, i) => {
      const angle = (i * 137.5) * Math.PI / 180;
      const distance = 125 + (i % 7) * 22;
      return `<i style="--x:${Math.round(Math.cos(angle) * distance)}px;--y:${Math.round(Math.sin(angle) * distance - 75)}px;--spin:${(i % 2 ? 1 : -1) * (180 + i * 21)}deg;--delay:${i % 6 * 24}ms;--color:${['#edc769','#cb5949','#3e6657','#ed947d','#a6c1bc'][i % 5]}"></i>`;
    }).join('');
    return `<div class="reveal-card"><p class="reveal-eyebrow">GIFT ${String(gift.number).padStart(2, '0')} · A LITTLE MOMENT OF MYSTERY</p><div class="reveal-stage" aria-hidden="true"><div class="reveal-glow"></div><div class="gift-art pattern${gift.pattern} reveal-package">${present()}</div><div class="reveal-gift">${image ? `<img src="${escape(image)}" alt="" referrerpolicy="no-referrer">` : `<span class="gift-illustration">${giftEmoji(gift.title)}</span>`}</div><div class="reveal-confetti">${confetti}</div></div><div class="reveal-caption" role="status" aria-live="polite" aria-atomic="true">${revealed ? `<p class="reveal-eyebrow">LOOK WHAT’S INSIDE!</p><h2>${escape(gift.title)}</h2>` : `<h2>${stage === 'waiting' ? 'Opening together…' : 'Opening…'}</h2><p>${stage === 'waiting' ? 'Getting everyone ready for the surprise.' : 'What’s under the wrapping?'}</p>`}</div></div>`;
  }

  function transfer(event, stage) {
    if (stage === 'waiting') return `<div class="reveal-card transfer-card"><p class="reveal-eyebrow">A LITTLE FRIENDLY MISCHIEF</p><h2>Changing hands together…</h2><p>Getting everyone ready for the ${event.kind === 'swap' ? 'swap' : 'steal'}.</p></div>`;
    const rows = event.moves.map(move => {
      const image = safeUrl(move.gift.imageUrl);
      return `<div class="transfer-row"><h3>${escape(move.gift.title)}</h3><div class="transfer-path"><div class="transfer-person"><span class="transfer-avatar" aria-hidden="true">${escape(initials(move.fromName))}</span><small>From</small><strong>${escape(move.fromName)}</strong></div><div class="transfer-lane" aria-hidden="true"><span class="transfer-arrow">→</span><span class="transfer-parcel">${image ? `<img src="${escape(image)}" alt="" referrerpolicy="no-referrer">` : `<span class="gift-illustration">${giftEmoji(move.gift.title)}</span>`}</span></div><div class="transfer-person transfer-recipient"><span class="transfer-avatar" aria-hidden="true">${escape(initials(move.toName))}</span><small>To</small><strong>${escape(move.toName)}</strong></div></div></div>`;
    }).join('');
    const ready = ['revealed', 'leaving'].includes(stage);
    const heading = event.finished ? 'That’s a wrap.' : `${event.nextIsYou ? 'You’re' : `${event.nextPlayerName}, you’re`} up${event.kind === 'steal' ? ' again' : ' next'}.`;
    const hint = event.finished ? 'Everyone’s final gift is ready in the results.' : event.kind === 'steal'
      ? 'Open a mystery or steal a different unlocked gift.' : 'Choose another unlocked gift to swap with.';
    return `<div class="reveal-card transfer-card"><p class="reveal-eyebrow">A LITTLE FRIENDLY MISCHIEF</p><h2>${event.kind === 'steal' ? 'Stolen!' : event.finalSwap ? 'The final swap!' : 'A Chaos swap!'}</h2>${rows}<div class="transfer-next ${ready ? 'is-ready' : ''}" role="status" aria-live="polite" aria-atomic="true">${ready ? `<strong>${escape(heading)}</strong><p>${escape(hint)}</p>` : '<strong>Changing hands…</strong>'}</div></div>`;
  }

  function refresh(force = false) {
    cancel(timer);
    if (!current || document.hidden) return;
    const time = now();
    const stage = presentationStage(current, time);
    if (stage === 'finished') { finish(); return; }
    const key = `${stage}:${motion.matches}`;
    if (force || painted !== key) {
      painted = key;
      const elapsed = Math.max(0, time - current.startsAt);
      const revealAge = Math.max(0, time - current.revealsAt);
      const exitAge = Math.max(0, time - (current.endsAt - 250));
      const event = current.event;
      const revealed = ['revealed', 'leaving'].includes(stage);
      const content = motion.matches
        ? `<div class="reveal-card"><div class="reveal-caption" role="status" aria-live="polite" aria-atomic="true"><h2>${revealed ? event.kind === 'open' ? escape(event.gift.title) : escape(transferAnnouncement(event)) : 'A moment together…'}</h2><p>${revealed ? 'The next turn will begin in a moment.' : 'Waiting for the shared reveal.'}</p></div></div>`
        : event.kind === 'open' ? opening(event, stage) : transfer(event, stage);
      root.innerHTML = `<section class="gift-reveal synchronized ${event.kind !== 'open' ? 'transfer-reveal' : ''} ${stage === 'waiting' ? 'is-waiting' : ''} ${revealed ? 'is-unwrapped' : ''} ${stage === 'leaving' ? 'is-leaving' : ''}" aria-label="${event.kind === 'open' ? 'Gift opening' : 'Gift transfer'}" style="--elapsed:${elapsed}ms;--reveal-age:${revealAge}ms;--exit-age:${exitAge}ms">${content}</section>`;
    }
    const next = [current.startsAt, current.revealsAt, current.endsAt - 250, current.endsAt].find(deadline => deadline > time);
    timer = schedule(refresh, Math.max(1, next - time));
  }

  function update(previous, next) {
    if (document.hidden) { clear(); return; }
    const presentation = next.presentation;
    if (!presentation || now() >= presentation.endsAt) {
      if (current && (now() >= current.endsAt || previous?.version === next.version)) finish();
      else clear();
      return;
    }
    if (presentation.id === completedId) return;
    if (current?.id !== presentation.id) {
      clear();
      current = { ...presentation, event: { ...presentation.event, nextIsYou: presentation.event.nextPlayerId === next.myId } };
    }
    refresh();
  }

  motion.addEventListener('change', () => refresh(true));
  return { update, clear, get active() { return !!current; } };
}
