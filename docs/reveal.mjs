// Presentation only: the server has already saved the opening before this runs.
// Keep this outside the board so polling/rerenders cannot restart the animation.
export function createGiftReveal({ root, escape, safeUrl, giftEmoji, present, onComplete, announce }) {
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
    timers.forEach(clearTimeout);
    timers = [];
    current = null;
    root.replaceChildren();
    playNext();
    onComplete();
  }

  function playNext() {
    if (current || !queue.length) return;
    const gift = queue.shift();
    if (document.hidden) { clear(); return; }
    if (motion.matches) {
      announce(`Unwrapped! ${gift.title}`);
      queue = [];
      return;
    }
    current = gift;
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

  function update(previous, next) {
    if (!previous || previous.id !== next.id || document.hidden) { clear(); return; }
    // An undo can put a gift back in the pile while a spectator is celebrating it.
    const stillOpen = gift => next.gifts.some(g => g.id === gift.id && g.opened);
    if (current && !stillOpen(current)) clear();
    queue = queue.filter(stillOpen);
    const before = new Map(previous.gifts.map(g => [g.id, g]));
    // Use the same gift index, markup and pattern rules as the selection card.
    // Capture it now so queued spectator reveals keep their own wrapping.
    const opened = next.gifts.flatMap((g, index) => g.opened && before.get(g.id)?.opened === false
      ? [{ ...g, pattern: index % 6, number: index + 1 }] : []);
    // Catch up gently after missed polls; never build a long animation backlog.
    queue.push(...opened);
    queue = queue.slice(-3);
    playNext();
  }

  motion.addEventListener('change', () => {
    if (motion.matches && current) {
      const title = current.title;
      clear();
      announce(`Unwrapped! ${title}`);
      onComplete();
    }
  });
  return { update, clear, get active() { return !!current; } };
}
