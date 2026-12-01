import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { createOrganizerManager } from '../public/organizers.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
function setup(t, fetcher) {
  const previous = { document: globalThis.document, fetch: globalThis.fetch, crypto: globalThis.crypto };
  globalThis.document = { activeElement: null };
  globalThis.fetch = fetcher;
  globalThis.crypto = webcrypto;
  t.after(() => Object.assign(globalThis, previous));
  const listeners = new Map();
  const root = {
    html: '', contains: value => !!value,
    querySelector: () => null, querySelectorAll: () => [],
    addEventListener: (name, listener) => listeners.set(name, listener),
    removeEventListener: name => listeners.delete(name),
    get innerHTML() { return this.html; }, set innerHTML(value) { this.html = value; },
    set textContent(value) { this.html = value; },
  };
  const manager = createOrganizerManager({ root, apiBase: 'https://game.example' });
  manager.mount();
  function submit(kind, values) {
    const form = { dataset: { organizerForm: kind }, elements: { namedItem: name => ({ value: values[name] }) } };
    form.closest = () => form;
    listeners.get('submit')({ target: form, preventDefault() {}, stopPropagation() {} });
  }
  return { root, manager, submit };
}

test('an uncertain server failure retries the same code request and keeps the master out of markup', async t => {
  const requests = [];
  let creates = 0;
  const { root, manager, submit } = setup(t, async (url, options) => {
    requests.push({ url, options, body: JSON.parse(options.body) });
    if (url.endsWith('/list')) return Response.json({ organizers: [] });
    if (++creates === 1) return Response.json({ error: { message: 'Temporary service error' } }, { status: 500 });
    return Response.json({ organizer: { id: 'a'.repeat(24), label: 'Team host', createdAt: Date.now(), revokedAt: null }, code: 'weo_' + 'b'.repeat(64) }, { status: 201 });
  });
  submit('unlock', { masterCode: 'private-test-master' });
  await tick();
  assert.match(root.html, /Generate host code/);
  assert.ok(!root.html.includes('private-test-master'));
  submit('create', { label: 'Team host' });
  await tick();
  assert.match(root.html, /Retry code generation/);
  submit('create', { label: 'Team host' });
  await tick();
  const attempts = requests.filter(item => item.url.endsWith('/create'));
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].body.requestId, attempts[1].body.requestId);
  assert.match(root.html, /weo_b{64}/);
  for (const { options } of requests) {
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.cache, 'no-store');
  }
  manager.unmount();
  assert.equal(root.html, '');
});

test('leaving the owner screen aborts requests and ignores a late credential-bearing response', async t => {
  let finishCreate;
  let signal;
  const { root, manager, submit } = setup(t, async (url, options) => {
    if (url.endsWith('/list')) return Response.json({ organizers: [] });
    signal = options.signal;
    return new Promise(resolve => { finishCreate = resolve; });
  });
  submit('unlock', { masterCode: 'private-test-master' });
  await tick();
  submit('create', { label: 'Team host' });
  await tick();
  manager.unmount();
  assert.equal(signal.aborted, true);
  finishCreate(Response.json({ organizer: { id: 'a'.repeat(24), label: 'Team host', createdAt: Date.now(), revokedAt: null }, code: 'weo_' + 'c'.repeat(64) }, { status: 201 }));
  await tick();
  assert.equal(root.html, '');
  manager.mount();
  assert.match(root.html, /Unlock organizer tools/);
  assert.ok(!root.html.includes('weo_'));
  manager.unmount();
});
