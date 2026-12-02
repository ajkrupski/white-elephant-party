import { presentationStage } from './timeline.mjs';
import { transferAnnouncement } from './transitions.mjs';

// The server owns the schedule and the turn lock. Clients join the current
// point on that timeline; receipt time never starts a fresh animation.
export function createGiftReveal({ root, escape, safeUrl, giftEmoji, present, initials, now = Date.now,
  onComplete, imageMarkup, onPaint, schedule = setTimeout, cancel = clearTimeout }) {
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

  function giftImage(gift) {
    if (imageMarkup) return imageMarkup(gift.imageUrl, gift.title);
    const image = safeUrl(gift.imageUrl);
    return image ? `<img src="${escape(image)}" alt="" referrerpolicy="no-referrer">` : `<span class="gift-illustration">${giftEmoji(gift.title)}</span>`;
  }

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
    const confetti = Array.from({ length: 42 }, (_, i) => {
      const angle = (i * 137.5) * Math.PI / 180;
      const distance = 125 + (i % 7) * 22;
      return `<i style="--x:${Math.round(Math.cos(angle) * distance)}px;--y:${Math.round(Math.sin(angle) * distance - 75)}px;--spin:${(i % 2 ? 1 : -1) * (180 + i * 21)}deg;--delay:${i % 6 * 24}ms;--color:${['#edc769','#cb5949','#3e6657','#ed947d','#a6c1bc'][i % 5]}"></i>`;
    }).join('');
    return `<div class="reveal-card"><p class="reveal-eyebrow">GIFT ${String(gift.number).padStart(2, '0')} · A LITTLE MOMENT OF MYSTERY</p><div class="reveal-stage" aria-hidden="true"><div class="reveal-glow"></div><div class="gift-art pattern${gift.pattern} reveal-package">${present(gift.wrapping, gift.pattern)}</div><div class="reveal-gift">${giftImage(gift)}</div><div class="reveal-confetti">${confetti}</div></div><div class="reveal-caption" role="status" aria-live="polite" aria-atomic="true">${openingCaption(gift, stage)}</div></div>`;
  }

  function openingCaption(gift, stage) {
    return ['revealed', 'leaving'].includes(stage)
      ? `<p class="reveal-eyebrow">LOOK WHAT’S INSIDE!</p><h2>${escape(gift.title)}</h2>`
      : `<h2>Opening together…</h2><p>${stage === 'waiting' ? 'Getting everyone ready for the surprise.' : 'What’s under the wrapping?'}</p>`;
  }

  function transfer(event, stage) {
    const rows = event.moves.map((move, index) => {
      const offset = index && current.secondTransferAt ? current.secondTransferAt - current.startsAt : 0;
      // Keep each participant on the same side for both halves of a swap.
      const returning = event.kind === 'swap' && index === 1;
      const sender = `<div class="transfer-person"><span class="transfer-avatar" aria-hidden="true">${escape(initials(move.fromName))}</span><small>From</small><strong>${escape(move.fromName)}</strong></div>`;
      const recipient = `<div class="transfer-person transfer-recipient"><span class="transfer-avatar" aria-hidden="true">${escape(initials(move.toName))}</span><small>To</small><strong>${escape(move.toName)}</strong></div>`;
      return `<div class="transfer-row transfer-step-${index + 1}${returning ? ' transfer-return' : ''}" style="--transfer-offset:${offset}ms">${event.kind === 'swap' ? `<p class="transfer-step-label">${index + 1} OF 2 · ${index ? 'IN RETURN' : 'FIRST GIFT'}</p>` : ''}<h3>${escape(move.gift.title)}</h3><div class="transfer-path">${returning ? recipient : sender}<div class="transfer-lane" aria-hidden="true"><span class="transfer-arrow">${returning ? '←' : '→'}</span><span class="transfer-parcel">${giftImage(move.gift)}</span></div>${returning ? sender : recipient}</div></div>`;
    }).join('');
    const ready = ['revealed', 'leaving'].includes(stage);
    return `<div class="reveal-card transfer-card"><p class="reveal-eyebrow">A LITTLE FRIENDLY MISCHIEF</p><h2>${event.kind === 'steal' ? 'Stolen!' : event.finalSwap ? 'The final swap!' : 'A Chaos swap!'}</h2>${rows}<div class="transfer-next ${ready ? 'is-ready' : ''}" role="status" aria-live="polite" aria-atomic="true">${transferCaption(event, stage)}</div></div>`;
  }

  function transferCaption(event, stage) {
    if (stage === 'waiting') return `<strong>${event.kind === 'swap' ? 'Swapping' : 'Changing hands'} together…</strong><p>${event.kind === 'swap' ? 'Both gifts will move, one at a time.' : 'Getting everyone ready for the steal.'}</p>`;
    if (!['revealed', 'leaving'].includes(stage)) {
      const second = stage === 'returning';
      const move = event.moves[second ? 1 : 0];
      const path = second ? `${escape(move.toName)} ← ${escape(move.fromName)}` : `${escape(move.fromName)} → ${escape(move.toName)}`;
      return `<strong>${event.kind === 'swap' ? second ? '2 of 2 · In return' : '1 of 2 · First gift' : 'Changing hands…'}</strong><p>${path} · ${escape(move.gift.title)}</p>`;
    }
    const heading = event.finished ? 'That’s a wrap.' : `${event.nextIsYou ? 'You’re' : `${event.nextPlayerName}, you’re`} up${event.kind === 'steal' ? ' again' : ' next'}.`;
    const hint = event.finished ? 'Everyone’s final gift is ready in the results.' : event.kind === 'steal'
      ? 'Open a mystery or steal a different unlocked gift.' : 'Choose another unlocked gift to swap with.';
    return `<strong>${escape(heading)}</strong><p>${escape(hint)}</p>`;
  }

  function refresh(force = false) {
    cancel(timer);
    if (!current || document.hidden) return;
    const time = now();
    const stage = presentationStage(current, time);
    if (stage === 'finished') { finish(); return; }
    const key = `${stage}:${motion.matches}`;
    if (force || painted !== key) {
      const previousStage = painted.split(':')[0];
      const keepCard = !force && !motion.matches && painted.endsWith(':false');
      const elapsed = Math.max(0, time - current.startsAt);
      const revealAge = Math.max(0, time - current.revealsAt);
      const exitAge = Math.max(0, time - (current.endsAt - 250));
      const event = current.event;
      const revealed = ['revealed', 'leaving'].includes(stage);
      if (keepCard) {
        const shell = root.querySelector('.gift-reveal');
        // Keep the card, image and wrapping mounted. Only seek an animation
        // when it first starts; changing its delay later would make it jump.
        if (previousStage === 'waiting') shell.style.setProperty('--elapsed', `${elapsed}ms`);
        if (revealed && !['revealed', 'leaving'].includes(previousStage)) shell.style.setProperty('--reveal-age', `${revealAge}ms`);
        if (stage === 'leaving') shell.style.setProperty('--exit-age', `${exitAge}ms`);
        if (stage !== 'leaving') {
          if (event.kind === 'open') root.querySelector('.reveal-caption').innerHTML = openingCaption(event.gift, stage);
          else {
            const caption = root.querySelector('.transfer-next');
            caption.innerHTML = transferCaption(event, stage);
            caption.classList.toggle('is-ready', revealed);
          }
        }
        shell.classList.toggle('is-waiting', stage === 'waiting');
        shell.classList.toggle('is-returning', stage === 'returning');
        shell.classList.toggle('is-unwrapped', revealed);
        shell.classList.toggle('is-leaving', stage === 'leaving');
      } else {
      const content = motion.matches
        ? `<div class="reveal-card"><div class="reveal-caption" role="status" aria-live="polite" aria-atomic="true">${event.kind === 'open' ? `<h2>${revealed ? escape(event.gift.title) : 'A moment together…'}</h2><p>${revealed ? 'The next turn will begin in a moment.' : 'Waiting for the shared reveal.'}</p>` : `${revealed ? `<p>${escape(transferAnnouncement(event))}</p>` : ''}${transferCaption(event, stage)}`}</div></div>`
        : event.kind === 'open' ? opening(event, stage) : transfer(event, stage);
      root.innerHTML = `<section class="gift-reveal synchronized ${event.kind !== 'open' ? 'transfer-reveal' : ''} ${event.kind === 'swap' ? 'sequential-swap' : ''} ${stage === 'waiting' ? 'is-waiting' : ''} ${stage === 'returning' ? 'is-returning' : ''} ${revealed ? 'is-unwrapped' : ''} ${stage === 'leaving' ? 'is-leaving' : ''}" aria-label="${event.kind === 'open' ? 'Gift opening' : 'Gift transfer'}" style="--elapsed:${elapsed}ms;--reveal-age:${revealAge}ms;--exit-age:${exitAge}ms">${content}</section>`;
      }
      painted = key;
    }
    onPaint?.();
    const next = [current.startsAt, current.secondTransferAt, current.revealsAt, current.endsAt - 250, current.endsAt].find(deadline => deadline > time);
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
