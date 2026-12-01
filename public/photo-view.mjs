// Uploaded photos use authenticated fetches; player credentials never enter an
// image URL. Only this cache creates the blob URLs used by the image elements.
export function createPhotoView({ apiBase, getSession, escape, giftEmoji, fetchImage = fetch,
  objectUrls = URL, now = Date.now }) {
  const origin = new URL(apiBase || location.origin).origin;
  const cache = new Map();
  let generation = 0;

  function managed(value) {
    try {
      const url = new URL(value);
      const match = /^\/api\/rooms\/([a-f0-9]{24})\/photos\/[a-f0-9]{64}$/.exec(url.pathname);
      return url.origin === origin && !url.username && !url.password && !url.search && !url.hash && match ? match[1] : null;
    } catch { return null; }
  }

  function markup(value, title = '', { lazy = false } = {}) {
    let url;
    try { url = new URL(value); } catch { /* An optional picture can be blank. */ }
    const fallback = `<span class="gift-illustration" aria-hidden="true">${giftEmoji(title)}</span>`;
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return fallback;
    const room = managed(value);
    if (!room) return `<img src="${escape(url.href)}" alt="${escape(title)}"${lazy ? ' loading="lazy"' : ''} referrerpolicy="no-referrer">`;
    if (room !== getSession()?.roomId) return fallback;
    const source = cache.get(value)?.url;
    return `<img data-photo-url="${escape(value)}"${source ? ` src="${escape(source)}"` : ' hidden'} alt="${escape(title)}" referrerpolicy="no-referrer">${source ? '' : `<span class="gift-illustration" data-photo-fallback aria-hidden="true">${giftEmoji(title)}</span>`}`;
  }

  function apply(root) {
    for (const image of root.querySelectorAll('img[data-photo-url]')) {
      const value = image.dataset.photoUrl;
      if (managed(value) !== getSession()?.roomId) continue;
      const source = cache.get(value)?.url;
      if (!source) continue;
      if (image.getAttribute('src') !== source) image.setAttribute('src', source);
      image.hidden = false;
      image.style.removeProperty('display');
      const fallback = image.nextElementSibling;
      if (fallback?.hasAttribute('data-photo-fallback')) fallback.remove();
    }
  }

  async function load(value, root) {
    const session = getSession();
    if (!session?.token || managed(value) !== session.roomId) return;
    const existing = cache.get(value);
    if (existing?.url || existing?.pending || existing?.retryAt > now()) return;
    const current = generation;
    const controller = new AbortController();
    const entry = { pending: true, controller };
    cache.set(value, entry);
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetchImage(value, { headers: { Authorization: `Bearer ${session.token}` },
        signal: controller.signal, cache: 'no-store', credentials: 'omit', redirect: 'error' });
      if (!response.ok || !/^image\/(jpeg|png|webp)(;|$)/i.test(response.headers.get('Content-Type') || '')) throw new Error('Photo unavailable');
      const blob = await response.blob();
      if (blob.size > 1048576) throw new Error('Photo too large');
      if (current !== generation || session.token !== getSession()?.token || session.roomId !== getSession()?.roomId) return;
      entry.url = objectUrls.createObjectURL(blob);
      apply(root);
    } catch {
      // Keep the fallback usable during a connection hiccup. A later poll retries.
      entry.retryAt = now() + 5000;
    } finally { clearTimeout(timer); entry.pending = false; }
  }

  function hydrate(root) {
    apply(root);
    for (const image of root.querySelectorAll('img[data-photo-url]')) void load(image.dataset.photoUrl, root);
  }

  function clear() {
    generation++;
    for (const entry of cache.values()) {
      entry.controller?.abort();
      if (entry.url) objectUrls.revokeObjectURL(entry.url);
    }
    cache.clear();
  }

  return { markup, hydrate, clear, managed };
}
