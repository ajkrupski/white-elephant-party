import test from 'node:test';
import assert from 'node:assert/strict';
import { createServerClock } from '../public/timeline.mjs';
import { createGiftReveal } from '../public/reveal.mjs';

test('server clock corrects different device clocks and ignores slower samples', () => {
  let a = 500, b = 9000;
  const first = createServerClock(() => a, () => 999999999);
  const second = createServerClock(() => b, () => -999999999);
  // Each request spends 80ms in server processing and 20ms in transit.
  first.sample(400, 500, 100010, 100090);
  second.sample(8900, 9000, 100010, 100090);
  assert.equal(first.now(), 100100);
  assert.equal(second.now(), first.now());
  first.sample(0, 500, 100080, 100090); // Large asymmetric latency, less reliable.
  assert.equal(first.now(), second.now());
  a += 3000; b += 3000;
  assert.equal(first.now(), 103100);
  assert.equal(second.now(), 103100);
});

// A small DOM stand-in records replacements separately from in-place updates.
// This lets the timing tests catch an accidental card/image remount.
function presentationRoot() {
  let html = '', shell = null;
  const caption = {
    set innerHTML(value) {
      html = html.replace(/(<div class="reveal-caption"[^>]*>)[\s\S]*?(<\/div><\/div><\/section>)$/, (_, start, end) => start + value + end);
    },
  };
  const transferCaption = {
    set innerHTML(value) {
      html = html.replace(/(<div class="transfer-next[^"]*"[^>]*>)[\s\S]*?(<\/div><\/div><\/section>)$/, (_, start, end) => start + value + end);
    },
    classList: { toggle(name, enabled) {
      html = html.replace(/(<div class=")(transfer-next[^"]*)/, (_, prefix, value) => {
        const classes = new Set(value.split(/\s+/).filter(Boolean));
        if (enabled) classes.add(name); else classes.delete(name);
        return prefix + [...classes].join(' ');
      });
    } },
  };
  return {
    mounts: 0,
    get innerHTML() { return html; },
    set innerHTML(value) {
      html = value;
      this.mounts++;
      shell = {
        style: { setProperty(name, value) {
          html = html.replace(new RegExp(`${name}:[^;\"]+`), `${name}:${value}`);
        } },
        classList: { toggle(name, enabled) {
          html = html.replace(/(<section class=")([^"]*)/, (_, prefix, value) => {
            const classes = new Set(value.split(/\s+/).filter(Boolean));
            if (enabled) classes.add(name); else classes.delete(name);
            return prefix + [...classes].join(' ');
          });
        } },
      };
    },
    querySelector(selector) { return selector === '.gift-reveal' ? shell : selector === '.reveal-caption' ? caption : selector === '.transfer-next' ? transferCaption : null; },
    replaceChildren() { html = ''; shell = null; },
  };
}

function client({ reduced = false, present = () => '<span>Wrapped</span>' } = {}) {
  let time = 1000, id = 0;
  const timers = new Map();
  const root = presentationRoot();
  const motion = { matches: reduced, addEventListener(_, listener) { this.change = listener; } };
  globalThis.window = { matchMedia: () => motion };
  globalThis.document = { hidden: false };
  const completed = [];
  const reveal = createGiftReveal({ root, escape: String, safeUrl: value => value, giftEmoji: () => '🎁',
    present, initials: name => name[0], now: () => time,
    schedule(fn, ms) { timers.set(++id, { fn, at: time + ms }); return id; }, cancel(id) { timers.delete(id); },
    onComplete: event => completed.push(event),
  });
  return { root, reveal, motion, completed,
    advance(to) {
      for (;;) {
        const next = [...timers.entries()].filter(([, task]) => task.at <= to).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        time = next[1].at; timers.delete(next[0]); next[1].fn();
      }
      time = to;
    },
  };
}

const pending = () => ({ id: 'room', version: 7, myId: 'sam', presentation: {
  id: 'move-1', startsAt: 3000, revealsAt: 3950, endsAt: 6000,
  event: { kind: 'open', gift: { id: 'gift', title: 'Surprise coffee', number: 2, pattern: 1 } },
} });

const pendingSwap = () => ({ id: 'room', version: 8, myId: 'sam', presentation: {
  id: 'move-2', startsAt: 3000, secondTransferAt: 4800, revealsAt: 6200, endsAt: 8000,
  event: { kind: 'swap', nextPlayerId: 'riley', nextPlayerName: 'Riley', moves: [
    { gift: { id: 'coffee', title: 'Coffee' }, fromName: 'Riley', toName: 'Sam' },
    { gift: { id: 'blanket', title: 'Blanket' }, fromName: 'Sam', toName: 'Riley' },
  ] },
} });

test('opening uses the selected wrapping throughout the lead-in and reveal, including a late viewer', () => {
  const board = pending();
  const wrapping = { paperColor: 'sky', pattern: 'stripes', bowStyle: 'ribbon', bowColor: 'navy' };
  board.presentation.event.gift.wrapping = wrapping;
  const calls = [];
  const present = (style, index) => { calls.push({ style, index }); return '<span>Selected wrapping</span>'; };
  const first = client({ present });
  first.reveal.update(null, board);
  first.advance(3000);
  first.advance(3950);
  assert.equal(first.root.mounts, 1);
  const late = client({ present });
  late.advance(3500);
  late.reveal.update(null, board);
  assert.deepEqual(calls, [{ style: wrapping, index: 1 }, { style: wrapping, index: 1 }]);
  first.advance(6000); late.advance(6000);
  assert.equal(first.completed.length, 1); assert.equal(late.completed.length, 1);
});

test('swap transfers run in order without remounting or restarting the first animation', () => {
  const c = client();
  const board = pendingSwap();
  c.reveal.update(null, board);
  const shell = c.root.querySelector('.gift-reveal');
  assert.match(c.root.innerHTML, /Both gifts will move, one at a time/);
  assert.match(c.root.innerHTML, /--transfer-offset:0ms/);
  assert.match(c.root.innerHTML, /--transfer-offset:1800ms/);
  c.advance(3000);
  assert.match(c.root.innerHTML, /<strong>1 of 2 · First gift/);
  assert.match(c.root.innerHTML, /Riley → Sam · Coffee/);
  c.advance(4799);
  assert.doesNotMatch(c.root.innerHTML, /is-returning/);
  c.advance(4800);
  assert.match(c.root.innerHTML, /is-returning/);
  assert.match(c.root.innerHTML, /<strong>2 of 2 · In return/);
  assert.match(c.root.innerHTML, /Riley ← Sam · Blanket/);
  assert.match(c.root.innerHTML, /--elapsed:0ms/, 'The first animation must not seek or restart at the second step.');
  c.reveal.update(board, board);
  c.advance(6200);
  assert.match(c.root.innerHTML, /Riley, you’re up next/);
  c.advance(7999);
  assert.equal(c.reveal.active, true);
  assert.equal(c.root.mounts, 1);
  assert.equal(c.root.querySelector('.gift-reveal'), shell);
  c.advance(8000);
  assert.equal(c.completed.length, 1);
  assert.equal(c.reveal.active, false);
});

test('late viewers join the return transfer and finish with everyone else', () => {
  const c = client();
  c.advance(5200);
  c.reveal.update(null, pendingSwap());
  assert.match(c.root.innerHTML, /--elapsed:2200ms/);
  assert.match(c.root.innerHTML, /--transfer-offset:1800ms/);
  assert.match(c.root.innerHTML, /is-returning/);
  assert.match(c.root.innerHTML, /<strong>2 of 2 · In return/);
  c.advance(8000);
  assert.equal(c.completed.length, 1);
});

test('reduced motion describes each swap transfer on the shared schedule', () => {
  const c = client({ reduced: true });
  c.reveal.update(null, pendingSwap());
  c.advance(3000);
  assert.match(c.root.innerHTML, /1 of 2 · First gift/);
  assert.match(c.root.innerHTML, /Riley → Sam · Coffee/);
  c.advance(4800);
  assert.match(c.root.innerHTML, /2 of 2 · In return/);
  assert.match(c.root.innerHTML, /Riley ← Sam · Blanket/);
  c.advance(7999);
  assert.equal(c.reveal.active, true);
  c.advance(8000);
  assert.equal(c.completed.length, 1);
});

test('clients receiving a move at different times reveal and finish on the same schedule', () => {
  const first = client(), second = client();
  first.reveal.update(null, pending());
  second.advance(2700);
  second.reveal.update(null, pending());
  for (const c of [first, second]) {
    assert.match(c.root.innerHTML, /Opening together/);
    assert.doesNotMatch(c.root.innerHTML, /<h2>Surprise coffee/);
    c.advance(3949);
    assert.match(c.root.innerHTML, /<h2>Opening together…/);
    c.advance(3950);
    assert.match(c.root.innerHTML, /<h2>Surprise coffee/);
    c.advance(5999);
    assert.equal(c.reveal.active, true);
    c.advance(6000);
    assert.equal(c.reveal.active, false);
    assert.equal(c.completed.length, 1);
  }
});

test('late or returning clients seek into an active reveal and never replay an expired move', () => {
  const c = client();
  c.advance(4300);
  c.reveal.update(null, pending());
  assert.match(c.root.innerHTML, /--elapsed:1300ms/);
  assert.match(c.root.innerHTML, /--reveal-age:350ms/);
  assert.match(c.root.innerHTML, /<h2>Surprise coffee/);
  c.reveal.clear(); // Tab hidden, then shown again during the same move.
  c.advance(4800);
  c.reveal.update(pending(), pending());
  assert.match(c.root.innerHTML, /--elapsed:1800ms/);
  c.advance(6000);
  c.reveal.update(pending(), pending());
  assert.equal(c.root.innerHTML, '');
  assert.equal(c.completed.length, 1);
  const fresh = client();
  fresh.advance(6100);
  fresh.reveal.update(null, pending());
  assert.equal(fresh.reveal.active, false);
  assert.equal(fresh.completed.length, 0);
});

test('opening keeps one mounted card from the lead-in through unwrapping and fading out', () => {
  const c = client();
  const board = pending();
  board.presentation.event.gift.imageUrl = 'https://example.com/gift.png';
  c.reveal.update(null, board);
  const shell = c.root.querySelector('.gift-reveal');
  for (const time of [3000, 3950, 5750]) {
    c.advance(time);
    assert.equal(c.root.querySelector('.gift-reveal'), shell);
    assert.equal(c.root.mounts, 1, 'The wrapping and loaded image must not be replaced between stages.');
  }
  assert.match(c.root.innerHTML, /is-unwrapped/);
  assert.match(c.root.innerHTML, /is-leaving/);
  assert.match(c.root.innerHTML, /--reveal-age:0ms/, 'Fading out must not seek the gift-pop animation a second time.');
  c.advance(6000);
  assert.equal(c.root.innerHTML, '');
  assert.equal(c.completed.length, 1);
});

test('reduced motion retains the shared reveal moment and full turn hold', () => {
  const c = client({ reduced: true });
  c.reveal.update(null, pending());
  assert.doesNotMatch(c.root.innerHTML, /Surprise coffee/);
  c.advance(3950);
  assert.match(c.root.innerHTML, /Surprise coffee/);
  c.motion.matches = false; c.motion.change();
  assert.match(c.root.innerHTML, /is-unwrapped/);
  c.advance(5999);
  assert.equal(c.reveal.active, true);
  c.advance(6000);
  assert.equal(c.completed.length, 1);
});

test('undo cancels pending timers and a duplicate poll never restarts the animation', () => {
  const c = client();
  const board = pending();
  c.reveal.update(null, board);
  c.advance(3200);
  const markup = c.root.innerHTML;
  c.reveal.update(board, board);
  assert.equal(c.root.innerHTML, markup);
  c.reveal.update(board, { ...board, version: 8, presentation: null });
  assert.equal(c.reveal.active, false);
  c.advance(10000);
  assert.equal(c.completed.length, 0);
  assert.equal(c.root.innerHTML, '');
});
