import { getGiftTransitions, transitionStillApplies, transferAnnouncement } from './transitions.mjs';

// Presentation only: the server has already saved the move before this runs.
// Keep this outside the board so polling/rerenders cannot restart the animation.
export function createGiftReveal({ root, escape, safeUrl, giftEmoji, present, initials, onComplete, announce }) {
  // A cached HTML shell may outlive its JavaScript during a static-site deploy.
  if (!root) {
    root = document.createElement('div');
    root.id = 'reveal-root';
    document.body.append(root);
  }
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let current = null;
  let queue = [];
  let timers = [];

  function clear() {
    timers.forEach(clearTimeout);
    timers = [];
    current = null;
    queue = [];
    root.replaceChildren();
  }

  function finish() {
    const completed = current;
    timers.forEach(clearTimeout);
    timers = [];
    current = null;
    root.replaceChildren();
    playNext();
    onComplete(completed);
  }

  function playNext() {
    if (current || !queue.length) return;
    const event = queue.shift();
    if (document.hidden) { clear(); return; }
    if (motion.matches) {
      announce(event.kind === 'open' ? `Unwrapped! ${event.gift.title}` : transferAnnouncement(event));
      queue = [];
      return;
    }
    current = event;
    if (event.kind !== 'open') { playTransfer(event); return; }
    const gift = event.gift;
    const image = safeUrl(gift.imageUrl);
    const confetti = Array.from({ length: 42 }, (_, i) => {
      const angle = (i * 137.5) * Math.PI / 180;
      const distance = 125 + (i % 7) * 22;
      return `<i style="--x:${Math.round(Math.cos(angle) * distance)}px;--y:${Math.round(Math.sin(angle) * distance - 75)}px;--spin:${(i % 2 ? 1 : -1) * (180 + i * 21)}deg;--delay:${i % 6 * 24}ms;--color:${['#edc769','#cb5949','#3e6657','#ed947d','#a6c1bc'][i % 5]}"></i>`;
    }).join('');
    root.innerHTML = `<section class="gift-reveal" aria-label="Gift opening"><div class="reveal-card"><p class="reveal-eyebrow">GIFT ${String(gift.number).padStart(2, '0')} · A LITTLE MOMENT OF MYSTERY</p><div class="reveal-stage" aria-hidden="true"><div class="reveal-glow"></div><div class="gift-art pattern${gift.pattern} reveal-package">${present()}</div><div class="reveal-gift">${image ? `<img src="${escape(image)}" alt="" referrerpolicy="no-referrer">` : `<span class="gift-illustration">${giftEmoji(gift.title)}</span>`}</div><div class="reveal-confetti">${confetti}</div></div><div class="reveal-caption" role="status" aria-live="polite" aria-atomic="true"><h2>Opening…</h2><p>What’s under the wrapping?</p></div></div></section>`;
    timers.push(setTimeout(() => {
      root.querySelector('.gift-reveal')?.classList.add('is-unwrapped');
      const caption = root.querySelector('.reveal-caption');
      if (caption) caption.innerHTML = `<p class="reveal-eyebrow">LOOK WHAT’S INSIDE!</p><h2>${escape(gift.title)}</h2>`;
    }, 950));
    timers.push(setTimeout(() => root.querySelector('.gift-reveal')?.classList.add('is-leaving'), 2750));
    timers.push(setTimeout(finish, 3000));
  }

  function playTransfer(event) {
    const rows = event.moves.map(move => {
      const image = safeUrl(move.gift.imageUrl);
      return `<div class="transfer-row"><h3>${escape(move.gift.title)}</h3><div class="transfer-path"><div class="transfer-person"><span class="transfer-avatar" aria-hidden="true">${escape(initials(move.fromName))}</span><small>From</small><strong>${escape(move.fromName)}</strong></div><div class="transfer-lane" aria-hidden="true"><span class="transfer-arrow">→</span><span class="transfer-parcel">${image ? `<img src="${escape(image)}" alt="" referrerpolicy="no-referrer">` : `<span class="gift-illustration">${giftEmoji(move.gift.title)}</span>`}</span></div><div class="transfer-person transfer-recipient"><span class="transfer-avatar" aria-hidden="true">${escape(initials(move.toName))}</span><small>To</small><strong>${escape(move.toName)}</strong></div></div></div>`;
    }).join('');
    root.innerHTML = `<section class="gift-reveal transfer-reveal" aria-label="Gift transfer"><div class="reveal-card transfer-card"><p class="reveal-eyebrow">A LITTLE FRIENDLY MISCHIEF</p><h2>${event.kind === 'steal' ? 'Stolen!' : event.finalSwap ? 'The final swap!' : 'A Chaos swap!'}</h2>${rows}<div class="transfer-next" role="status" aria-live="polite" aria-atomic="true"><strong>Changing hands…</strong></div></div></section>`;
    timers.push(setTimeout(() => {
      const next = root.querySelector('.transfer-next');
      if (!next) return;
      const heading = event.finished ? 'That’s a wrap.' : `${event.nextIsYou ? 'You’re' : `${event.nextPlayerName}, you’re`} up${event.kind === 'steal' ? ' again' : ' next'}.`;
      const hint = event.finished ? 'Everyone’s final gift is ready in the results.' : event.kind === 'steal'
        ? 'Open a mystery or steal a different unlocked gift.' : 'Choose another unlocked gift to swap with.';
      next.innerHTML = `<strong>${escape(heading)}</strong><p>${escape(hint)}</p>`;
      next.classList.add('is-ready');
    }, 1100));
    timers.push(setTimeout(() => root.querySelector('.gift-reveal')?.classList.add('is-leaving'), 2950));
    timers.push(setTimeout(finish, 3200));
  }

  function update(previous, next) {
    if (!previous || previous.id !== next.id || document.hidden) { clear(); return; }
    // Cancel an undone move or a handoff whose turn has already passed.
    if (current && !transitionStillApplies(current, next)) clear();
    queue = queue.filter(event => transitionStillApplies(event, next));
    // Catch up gently after missed polls; never build a long animation backlog.
    queue.push(...getGiftTransitions(previous, next));
    queue = queue.slice(-3);
    playNext();
  }

  motion.addEventListener('change', () => {
    if (motion.matches && current) {
      const message = current.kind === 'open' ? `Unwrapped! ${current.gift.title}` : transferAnnouncement(current);
      clear();
      announce(message);
      onComplete();
    }
  });
  return { update, clear, get active() { return !!current; } };
}
