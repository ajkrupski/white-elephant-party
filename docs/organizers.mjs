/** Private organizer administration. Credentials stay in this mounted instance. */
export function createOrganizerManager({ root, apiBase = '', escape: escapeText, toast = () => {} }) {
  if (!root) throw new Error('Organizer manager needs a root element.');
  const escape = escapeText || (value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[character])));
  const base = String(apiBase).replace(/\/$/, '');
  let mounted = false;
  let generation = 0;
  let masterCode = '';
  let unlocked = false;
  let organizers = [];
  let label = '';
  let busy = '';
  let error = '';
  let generated = null;
  let pendingCreate = null;
  let confirmation = null;
  let copyNote = '';
  let swaps = [];
  let swapFilter = 'all';
  let swapCursor = null;
  let swapsLoaded = false;
  let swapsBusy = false;
  let swapsError = '';
  let swapsGeneration = 0;
  let swapsController = null;
  const downloading = new Set();
  const downloadUrls = new Map();
  const requests = new Set();

  const icon = name => `<svg class="org-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${({
    lock:'<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3"/>',
    key:'<circle cx="8" cy="8" r="5"/><path d="m12 12 9 9m-3-3 3-3m-6 0 3-3"/>',
    copy:'<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V3H3v13h5"/>',
    plus:'<path d="M12 5v14M5 12h14"/>',
    close:'<path d="m6 6 12 12M6 18 18 6"/>',
    refresh:'<path d="M20 7v5h-5M4 17v-5h5"/><path d="M6 7a7 7 0 0 1 12-2l2 3M4 16l2 3a7 7 0 0 0 12-2"/>',
    check:'<path d="m5 12 4 4L19 6"/>',
    download:'<path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/>',
  })[name] || ''}</svg>`;
  const isRevoked = organizer => organizer.revokedAt !== null && organizer.revokedAt !== undefined && organizer.revokedAt !== '';
  const disabled = condition => condition ? ' disabled' : '';
  const current = epoch => mounted && generation === epoch;

  function formatDate(value) {
    const normalized = typeof value === 'number' && value < 1e12 ? value * 1000 : value;
    const date = new Date(normalized);
    if (value === null || value === undefined || Number.isNaN(date.getTime())) return 'Date unavailable';
    return new Intl.DateTimeFormat(undefined, { month:'short', day:'numeric', year:'numeric' }).format(date);
  }

  function focusControl(name) {
    const control = [...root.querySelectorAll('[data-organizer-focus]')].find(element => element.dataset.organizerFocus === name);
    control?.focus({ preventScroll:true });
  }

  function alertMarkup() {
    return error ? `<div class="org-error" role="alert"><p>${escape(error)}</p><button type="button" class="org-icon-button" data-organizer-action="dismiss-error" aria-label="Dismiss error">${icon('close')}</button></div>` : '';
  }

  function loginMarkup() {
    // Never interpolate the master credential into markup, even while retrying.
    return `<section class="org-unlock"><div class="org-unlock-symbol">${icon('lock')}</div><h2>Unlock organizer tools.</h2><p>The master code lets you create and manage private host codes for your organizers.</p>${alertMarkup()}<form data-organizer-form="unlock"><label class="org-field"><span>Master code</span><input type="password" name="masterCode" required maxlength="256" autocomplete="off" spellcheck="false" data-organizer-focus="master" placeholder="Your private master code"${disabled(Boolean(busy))}></label><button class="org-button org-button-primary org-button-full" type="submit"${disabled(Boolean(busy))}>${icon('key')}${busy === 'unlock' ? 'Unlocking…' : 'Unlock organizer tools'}</button></form><p class="org-footnote">${icon('lock')} This code stays in memory for this visit. Lock the page when you’re finished.</p></section>`;
  }

  function generatedMarkup() {
    if (!generated) return '';
    const revoked = isRevoked(generated.organizer);
    return `<section class="org-generated ${revoked ? 'org-generated-revoked' : ''}" aria-labelledby="org-generated-title"><div class="org-section-heading"><h2 id="org-generated-title">${revoked ? 'This host code is revoked.' : 'A new host is invited.'}</h2><span class="org-status ${revoked ? 'org-status-revoked' : 'org-status-active'}">${icon(revoked ? 'close' : 'check')} ${revoked ? 'Revoked' : 'Created'}</span></div><p>Host code for <strong>${escape(generated.organizer.label)}</strong></p><code class="org-code" tabindex="0" data-organizer-focus="generated-code" aria-label="${revoked ? 'Revoked host code. This code no longer works.' : 'New host code. Save this code before dismissing.'}">${escape(generated.code)}</code><p>${revoked ? 'This code no longer creates parties or recovers host access. Existing games can continue.' : '<strong>Save this code now.</strong> Once you dismiss it, it won’t appear in the organizer list. Share it privately with this organizer.'}</p><div class="org-generated-actions"><button type="button" class="org-button org-button-primary" data-organizer-action="copy" data-organizer-focus="copy"${disabled(revoked)}>${icon('copy')} Copy host code</button><button type="button" class="org-button org-button-secondary" data-organizer-action="dismiss-code">${revoked ? 'Dismiss code' : 'I’ve saved it'}</button></div>${copyNote && !revoked ? `<p class="org-copy-note" role="status">${escape(copyNote)}</p>` : ''}</section>`;
  }

  function listMarkup() {
    const activeCount = organizers.filter(organizer => !isRevoked(organizer)).length;
    const ordered = [...organizers].sort((a,b) => Number(isRevoked(a)) - Number(isRevoked(b)) || new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return `<section class="org-list-panel"><div class="org-section-heading"><div><h2>Your organizers</h2><p>${activeCount} active ${activeCount === 1 ? 'code' : 'codes'} · ${organizers.length - activeCount} revoked</p></div><button type="button" class="org-button org-button-secondary org-button-compact" data-organizer-action="refresh"${disabled(Boolean(busy))}>${icon('refresh')} ${busy === 'list' ? 'Refreshing…' : 'Refresh list'}</button></div>${ordered.length ? `<ul class="org-list">${ordered.map(organizer => `<li class="org-person ${isRevoked(organizer) ? 'org-person-revoked' : ''}"><div class="org-person-symbol">${icon('key')}</div><div class="org-person-details"><h3>${escape(organizer.label)}</h3><p>Created ${escape(formatDate(organizer.createdAt))}${isRevoked(organizer) ? ` · Revoked ${escape(formatDate(organizer.revokedAt))}` : ''}</p></div><div class="org-person-actions"><span class="org-status ${isRevoked(organizer) ? 'org-status-revoked' : 'org-status-active'}">${isRevoked(organizer) ? 'Revoked' : 'Active'}</span><button type="button" class="org-button org-button-secondary org-button-compact" data-organizer-action="view-swaps" data-organizer-id="${escape(organizer.id)}" aria-label="View swaps for ${escape(organizer.label)}">View swaps</button>${!isRevoked(organizer) ? `<button type="button" class="org-button org-button-revoke org-button-compact" data-organizer-action="revoke" data-organizer-id="${escape(organizer.id)}" data-organizer-focus="revoke-${escape(organizer.id)}" aria-label="Revoke code for ${escape(organizer.label)}"${disabled(Boolean(busy))}>Revoke</button>` : ''}</div></li>`).join('')}</ul>` : '<div class="org-empty"><p>No organizers yet.</p><span>Create a named code to give someone permission to host.</span></div>'}<p class="org-list-note">Host codes are hidden here. If a code is lost, revoke it and create a replacement.</p></section>`;
  }

  function swapOrganizerName(organizerId) {
    if (organizerId === null || organizerId === undefined) return 'My own swaps';
    const organizer = organizers.find(item => item.id === organizerId);
    return organizer ? `${organizer.label}${isRevoked(organizer) ? ' · code revoked' : ''}` : 'Organizer unavailable';
  }

  function swapsMarkup() {
    const statuses = { waiting:'Waiting for gifts', playing:'In progress', final:'Final swap', chaos:'Chaos finish', paused:'Paused', finishing:'Finishing up', complete:'Complete' };
    const ordered = [...organizers].sort((a,b) => a.label.localeCompare(b.label));
    return `<section class="org-swaps-panel" aria-labelledby="org-swaps-title"><div class="org-section-heading"><div><h2 id="org-swaps-title">Your swaps</h2><p>One host code can host multiple swaps. Swaps are retained for 90 days.</p></div><button type="button" class="org-button org-button-secondary" data-organizer-action="refresh-swaps" data-organizer-focus="refresh-swaps"${disabled(swapsBusy)}>${icon('refresh')} ${swapsBusy ? 'Refreshing…' : 'Refresh swaps'}</button></div><div class="org-swaps-toolbar"><label class="org-field org-swaps-filter"><span>Show swaps for</span><select data-organizer-filter="swaps" data-organizer-focus="swap-filter"><option value="all"${swapFilter === 'all' ? ' selected' : ''}>All organizers</option><option value="master"${swapFilter === 'master' ? ' selected' : ''}>My own swaps</option>${ordered.map(organizer => `<option value="organizer:${escape(organizer.id)}"${swapFilter === `organizer:${organizer.id}` ? ' selected' : ''}>${escape(organizer.label)}${isRevoked(organizer) ? ' (revoked)' : ''}</option>`).join('')}</select></label><p class="org-swaps-count" role="status">${swapsBusy ? 'Updating swap statuses…' : swapsLoaded ? `Showing ${swaps.length} ${swaps.length === 1 ? 'swap' : 'swaps'}${swapCursor ? ' · more available' : ''}` : 'Swap statuses will appear here.'}</p></div>${swapsError ? `<div class="org-error" role="alert"><p>${escape(swapsError)}</p><button type="button" class="org-icon-button" data-organizer-action="dismiss-swaps-error" aria-label="Dismiss swap error">${icon('close')}</button></div>` : ''}${swaps.length ? `<ul class="org-swaps-list">${swaps.map(swap => {
      const status = swap.status === 'waiting' && swap.playerCount >= 2 && swap.giftCount === swap.playerCount
        ? 'Ready to start' : statuses[swap.status] || (swap.paused ? statuses.paused : 'Status unavailable');
      const statusStyle = swap.status === 'complete' ? 'complete' : swap.status === 'paused' ? 'paused' : 'active';
      return `<li class="org-swap-row"><div class="org-swap-info"><h3>${escape(swap.title)}</h3><p>${escape(swapOrganizerName(swap.organizerId))}</p><dl class="org-swap-dates"><div><dt>Created</dt><dd>${escape(formatDate(swap.createdAt))}</dd></div><div><dt>Expires</dt><dd>${escape(formatDate(swap.expiresAt))}</dd></div></dl></div><div class="org-swap-state"><span class="org-status org-swap-status-${statusStyle}">${escape(status)}</span><p>${escape(swap.playerCount)} ${swap.playerCount === 1 ? 'person' : 'people'} · ${escape(swap.giftCount)} ${swap.giftCount === 1 ? 'gift' : 'gifts'}</p></div><div class="org-swap-export">${swap.canExport ? `<button type="button" class="org-button org-button-secondary org-button-compact" data-organizer-action="export-swap" data-organizer-swap-id="${escape(swap.id)}" data-organizer-focus="export-${escape(swap.id)}" aria-label="Download CSV results for ${escape(swap.title)}"${disabled(downloading.has(swap.id))}>${icon('download')} ${downloading.has(swap.id) ? 'Downloading…' : 'Download CSV'}</button>` : '<p>Results available<br>when complete.</p>'}</div></li>`;
    }).join('')}</ul>` : `<div class="org-empty"><p>${swapsBusy ? 'Finding your swaps…' : swapsLoaded ? 'No swaps for this selection yet.' : 'Your swaps will appear here.'}</p><span>${swapsBusy ? 'Checking the latest saved progress.' : 'Use a host code to create a party, then refresh this list.'}</span></div>`}<div class="org-swaps-footer"><p>Download completed results before a swap expires. My own swaps includes parties created with your master code and earlier parties.</p>${swapCursor ? `<button type="button" class="org-button org-button-secondary" data-organizer-action="more-swaps" data-organizer-focus="more-swaps"${disabled(swapsBusy)}>${swapsBusy ? 'Loading…' : 'Load more swaps'}</button>` : ''}</div></section>`;
  }

  function dashboardMarkup() {
    return `${alertMarkup()}${generatedMarkup()}<div class="org-workspace"><section class="org-create-panel"><span class="org-eyebrow">MAKE ROOM FOR ANOTHER HOST</span><h2>A code with a name.</h2><p>Give each organizer their own code so you can manage access individually.</p><form data-organizer-form="create"><label class="org-field"><span>Organizer name or label</span><input type="text" name="label" required maxlength="80" autocomplete="off" data-organizer-focus="label" value="${escape(label)}" placeholder="e.g. Maya · Design team"${disabled(Boolean(busy))}${pendingCreate?.uncertain ? ' readonly' : ''}><small>A name you’ll recognize. Up to 80 characters.</small></label>${pendingCreate?.uncertain ? '<p class="org-retry-note" role="status">We couldn’t confirm the last request. Retry to retrieve the same host code.</p>' : ''}<button class="org-button org-button-primary org-button-full" type="submit"${disabled(Boolean(busy))}>${icon('plus')}${busy === 'create' ? 'Generating…' : pendingCreate?.uncertain ? 'Retry code generation' : 'Generate host code'}</button></form>${pendingCreate?.uncertain ? '<button type="button" class="org-text-button" data-organizer-action="abandon-request">Start a different request</button>' : ''}<p class="org-footnote">${icon('lock')} Host codes allow new parties and host recovery. Guests still use their party’s codeword.</p></section>${listMarkup()}</div>${swapsMarkup()}`;
  }

  function dialogMarkup() {
    if (!confirmation) return '';
    const revoke = confirmation.type === 'revoke';
    const abandon = confirmation.type === 'abandon';
    const title = revoke ? `Revoke ${confirmation.organizer.label}’s code?` : abandon ? 'Start a different request?' : 'Lock organizer access?';
    const description = revoke ? 'Existing games will continue. This code will no longer work for creating new parties or recovering host access.' : abandon ? 'The previous request may already have created a code. Check the organizer list and revoke that code if you couldn’t save it.' : `Your master code${generated ? ' and the host code displayed here' : ''} will be cleared from this page.${generated && !isRevoked(generated.organizer) ? ' Save the host code before locking.' : ''}${pendingCreate ? ' The unfinished request may already have created a code. After unlocking, refresh the list and revoke that code if you couldn’t save it.' : ''}`;
    const dialogBusy = Boolean(busy) && confirmation.type !== 'lock';
    return `<dialog class="org-dialog" aria-labelledby="org-dialog-title"><h2 id="org-dialog-title">${escape(title)}</h2><p>${escape(description)}</p><div class="org-dialog-actions"><button type="button" class="org-button org-button-secondary" data-organizer-action="cancel-confirmation"${disabled(dialogBusy)}>Keep things as they are</button><button type="button" class="org-button ${revoke ? 'org-button-danger' : 'org-button-primary'}" data-organizer-action="confirm"${disabled(dialogBusy)}>${revoke && busy === 'revoke' ? 'Revoking…' : revoke ? 'Revoke host code' : abandon ? 'Start a new request' : 'Lock now'}</button></div></dialog>`;
  }

  function render({ focus } = {}) {
    if (!mounted) return;
    const active = root.contains(document.activeElement) ? document.activeElement : null;
    const previousFocus = active?.dataset.organizerFocus;
    const selection = active?.name === 'label' ? [active.selectionStart, active.selectionEnd] : null;
    root.querySelector('dialog[open]')?.close();
    root.innerHTML = `<div class="org-manager"><div class="org-page-heading"><div><span class="org-eyebrow">PRIVATE ORGANIZER TOOLS</span><h1>More hosts.<br>More good company.</h1><p>Create a private host code for each organizer, and keep track of who can host.</p></div>${unlocked ? `<button type="button" class="org-button org-button-secondary" data-organizer-action="lock">${icon('lock')} Lock organizer access</button>` : ''}</div>${unlocked ? dashboardMarkup() : loginMarkup()}${dialogMarkup()}</div>`;
    const dialog = root.querySelector('dialog');
    if (dialog) {
      dialog.showModal();
      dialog.querySelector('[data-organizer-action="cancel-confirmation"]')?.focus();
    } else if (focus || previousFocus) {
      focusControl(focus || previousFocus);
      if (selection && document.activeElement?.name === 'label') document.activeElement.setSelectionRange(...selection);
    }
  }

  async function request(path, body, { controller: providedController, responseType = 'json' } = {}) {
    const controller = providedController || new AbortController();
    requests.add(controller);
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const response = await fetch(`${base}${path}`, {
        method:'POST', headers:{ 'Content-Type':'application/json', ...(responseType === 'blob' ? { Accept:'text/csv' } : {}) },
        body:JSON.stringify(body), signal:controller.signal, cache:'no-store', credentials:'omit', redirect:'error',
      });
      if (response.ok && responseType === 'blob') {
        const blob = await response.blob();
        if (!blob.size || !/^text\/csv(?:;|$)/i.test(blob.type)) {
          const failure = new Error('The CSV download couldn’t be confirmed. Please try again.');
          failure.network = true;
          throw failure;
        }
        return blob;
      }
      let result;
      try { result = await response.json(); }
      catch { const failure = new Error('The server response couldn’t be confirmed. Please try again.'); failure.network = true; throw failure; }
      if (!response.ok) {
        const failure = new Error(result.error?.message || 'This request couldn’t be completed. Please try again.');
        failure.status = response.status;
        throw failure;
      }
      return result;
    } catch (failure) {
      if (failure.status || failure.network) throw failure;
      const network = new Error('We couldn’t reach organizer tools. Check your connection and try again.');
      network.network = true;
      throw network;
    } finally { clearTimeout(timer); requests.delete(controller); }
  }

  function normalizeList(result) {
    if (!Array.isArray(result.organizers)) throw new Error('The organizer list couldn’t be loaded. Please try again.');
    return result.organizers.filter(organizer => organizer && typeof organizer.id === 'string' && typeof organizer.label === 'string');
  }

  function mergeOrganizer(organizer) {
    organizers = [organizer, ...organizers.filter(existing => existing.id !== organizer.id)];
  }

  function reconcileGenerated() {
    if (!generated) return;
    const listed = organizers.find(organizer => organizer.id === generated.organizer.id);
    if (listed) generated.organizer = listed;
    if (isRevoked(generated.organizer)) copyNote = '';
  }

  function clearDownloads() {
    for (const [url, timer] of downloadUrls) {
      clearTimeout(timer);
      URL.revokeObjectURL(url);
    }
    downloadUrls.clear();
    downloading.clear();
  }

  function clearSwaps() {
    swapsGeneration++;
    swapsController?.abort();
    swapsController = null;
    swaps = []; swapFilter = 'all'; swapCursor = null;
    swapsLoaded = false; swapsBusy = false; swapsError = '';
    clearDownloads();
  }

  function normalizeSwaps(result) {
    if (!Array.isArray(result.swaps) || (result.nextCursor !== null && typeof result.nextCursor !== 'string')) {
      throw new Error('The swap list couldn’t be loaded. Please try again.');
    }
    return {
      swaps:result.swaps.filter(swap => swap && typeof swap.id === 'string' && typeof swap.title === 'string').map(swap => ({
        ...swap,
        playerCount:Number.isInteger(swap.playerCount) && swap.playerCount >= 0 ? swap.playerCount : 0,
        giftCount:Number.isInteger(swap.giftCount) && swap.giftCount >= 0 ? swap.giftCount : 0,
        canExport:swap.canExport === true,
      })),
      nextCursor:result.nextCursor || null,
    };
  }

  async function loadSwaps({ append = false } = {}) {
    if (!mounted || !unlocked || (append && (swapsBusy || !swapCursor))) return;
    const epoch = generation;
    const swapEpoch = ++swapsGeneration;
    swapsController?.abort();
    const controller = new AbortController();
    swapsController = controller;
    const body = { masterCode };
    if (swapFilter === 'master') body.organizerId = null;
    else if (swapFilter.startsWith('organizer:')) body.organizerId = swapFilter.slice(10);
    if (append) body.cursor = swapCursor;
    swapsBusy = true; swapsError = ''; render();
    try {
      const result = await request('/api/organizers/swaps', body, { controller });
      if (!current(epoch) || swapEpoch !== swapsGeneration) return;
      const page = normalizeSwaps(result);
      swaps = append ? [...new Map([...swaps, ...page.swaps].map(swap => [swap.id,swap])).values()] : page.swaps;
      swapCursor = page.nextCursor;
      swapsLoaded = true;
    } catch (failure) {
      if (current(epoch) && swapEpoch === swapsGeneration) swapsError = failure.message;
    } finally {
      if (current(epoch) && swapEpoch === swapsGeneration) {
        swapsBusy = false;
        swapsController = null;
        render();
      }
    }
  }

  function selectSwapFilter(value, { scroll = false } = {}) {
    if (!unlocked) return;
    const valid = value === 'all' || value === 'master' || organizers.some(organizer => value === `organizer:${organizer.id}`);
    if (!valid) return;
    if (swapFilter !== value) {
      swaps = []; swapCursor = null; swapsLoaded = false;
    }
    swapFilter = value;
    void loadSwaps();
    if (scroll) {
      root.querySelector('.org-swaps-panel')?.scrollIntoView({ block:'start' });
      focusControl('swap-filter');
    }
  }

  async function exportSwap(swap) {
    if (!unlocked || !swap?.canExport || downloading.has(swap.id)) return;
    const epoch = generation;
    downloading.add(swap.id); swapsError = ''; render();
    try {
      const blob = await request(`/api/organizers/swaps/${encodeURIComponent(swap.id)}/export`, { masterCode }, { responseType:'blob' });
      if (!current(epoch)) return;
      const url = URL.createObjectURL(blob);
      const timer = setTimeout(() => { URL.revokeObjectURL(url); downloadUrls.delete(url); }, 2000);
      downloadUrls.set(url,timer);
      const anchor = document.createElement('a');
      anchor.href = url;
      const title = swap.title.replace(/[^a-z0-9]+/gi,'-').replace(/^-|-$/g,'').slice(0,60) || 'swap';
      anchor.download = `white-elephant-${title}.csv`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      toast('Swap results downloaded.');
    } catch (failure) { if (current(epoch)) swapsError = failure.message; }
    finally { if (current(epoch)) { downloading.delete(swap.id); render(); } }
  }

  function lock() {
    generation++;
    for (const controller of requests) controller.abort();
    clearSwaps();
    masterCode = ''; unlocked = false; organizers = []; generated = null;
    pendingCreate = null; label = ''; busy = ''; error = ''; confirmation = null; copyNote = '';
    render({ focus:'master' });
  }

  async function unlock(form) {
    if (busy) return;
    const input = form.elements.namedItem('masterCode');
    masterCode = input.value;
    input.value = '';
    if (!masterCode.trim()) { masterCode = ''; error = 'Enter your master code to continue.'; render({focus:'master'}); return; }
    const epoch = generation;
    busy = 'unlock'; error = ''; render();
    try {
      const result = await request('/api/organizers/list', { masterCode });
      if (!current(epoch)) return;
      organizers = normalizeList(result); unlocked = true;
    } catch (failure) {
      if (!current(epoch)) return;
      masterCode = ''; error = failure.message;
    } finally {
      if (current(epoch)) {
        busy = ''; render({ focus:unlocked ? 'label' : 'master' });
        if (unlocked) void loadSwaps();
      }
    }
  }

  async function refreshList() {
    if (busy || !unlocked) return;
    const epoch = generation;
    busy = 'list'; error = ''; render();
    try {
      const result = await request('/api/organizers/list', { masterCode });
      if (current(epoch)) { organizers = normalizeList(result); reconcileGenerated(); void loadSwaps(); }
    } catch (failure) { if (current(epoch)) error = failure.message; }
    finally { if (current(epoch)) { busy = ''; render(); } }
  }

  async function createCode(form) {
    if (busy || !unlocked) return;
    const submittedLabel = pendingCreate?.uncertain ? pendingCreate.label : form.elements.namedItem('label').value.trim();
    if (!submittedLabel || submittedLabel.length > 80) { error = 'Give this organizer a name between 1 and 80 characters.'; render({focus:'label'}); return; }
    if (!pendingCreate || pendingCreate.label !== submittedLabel) pendingCreate = { label:submittedLabel, requestId:crypto.randomUUID(), uncertain:false };
    const attempt = pendingCreate;
    const epoch = generation;
    label = submittedLabel; busy = 'create'; error = ''; render();
    try {
      const result = await request('/api/organizers/create', { masterCode, label:attempt.label, requestId:attempt.requestId });
      if (!current(epoch)) return;
      if (!result.organizer?.id || typeof result.organizer.label !== 'string' || typeof result.code !== 'string' || !result.code) {
        const failure = new Error('The new code couldn’t be confirmed. Retry to retrieve the same code.'); failure.network = true; throw failure;
      }
      mergeOrganizer(result.organizer);
      generated = { organizer:result.organizer, code:result.code };
      pendingCreate = null; label = ''; copyNote = '';
      toast('Host code created. Save it and share it privately.');
    } catch (failure) {
      if (!current(epoch)) return;
      if (failure.network || failure.status >= 500) attempt.uncertain = true;
      // A later rejection cannot prove that an earlier uncertain request failed.
      if (!attempt.uncertain) pendingCreate = null;
      error = failure.message;
    } finally { if (current(epoch)) { busy = ''; render({focus:generated ? 'copy' : 'label'}); } }
  }

  async function revokeCode(organizer) {
    if (busy || !unlocked) return;
    const epoch = generation;
    busy = 'revoke'; error = ''; render();
    try {
      const result = await request(`/api/organizers/${encodeURIComponent(organizer.id)}/revoke`, { masterCode });
      if (!current(epoch)) return;
      if (!result.organizer?.id) throw new Error('The revocation couldn’t be confirmed. Refresh the organizer list.');
      mergeOrganizer(result.organizer);
      reconcileGenerated();
      toast('Host code revoked. Existing games can continue.');
    } catch (failure) { if (current(epoch)) error = failure.message; }
    finally { if (current(epoch)) { busy = ''; confirmation = null; render(); } }
  }

  async function copyCode() {
    if (!generated || isRevoked(generated.organizer)) return;
    const epoch = generation;
    const code = generated.code;
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(code);
      if (current(epoch) && generated?.code === code) { copyNote = 'Copied. Save it somewhere private before dismissing.'; render({focus:'copy'}); toast('Host code copied. Share it privately.'); }
    } catch {
      if (!current(epoch) || generated?.code !== code) return;
      copyNote = 'Automatic copying isn’t available. Select and copy the code above.';
      render({focus:'generated-code'});
      const codeElement = root.querySelector('.org-code');
      const range = document.createRange();
      range.selectNodeContents(codeElement);
      const selection = window.getSelection();
      selection?.removeAllRanges(); selection?.addRange(range);
    }
  }

  function onSubmit(event) {
    const form = event.target.closest('[data-organizer-form]');
    if (!form || !root.contains(form)) return;
    event.preventDefault(); event.stopPropagation();
    if (form.dataset.organizerForm === 'unlock') void unlock(form);
    else if (form.dataset.organizerForm === 'create') void createCode(form);
  }

  function onInput(event) {
    if (!event.target.closest('[data-organizer-form]')) return;
    event.stopPropagation();
    if (event.target.name === 'label' && !pendingCreate?.uncertain) label = event.target.value;
  }

  function onChange(event) {
    if (event.target.dataset.organizerFilter !== 'swaps') return;
    event.stopPropagation();
    selectSwapFilter(event.target.value);
  }

  function onClick(event) {
    const button = event.target.closest('[data-organizer-action]');
    if (!button || !root.contains(button) || button.disabled) return;
    event.preventDefault(); event.stopPropagation();
    const action = button.dataset.organizerAction;
    if (action === 'dismiss-error') { error = ''; render(); }
    else if (action === 'dismiss-swaps-error') { swapsError = ''; render(); }
    else if (action === 'lock') {
      if (generated || pendingCreate) { confirmation = { type:'lock' }; render(); } else lock();
    } else if (action === 'copy') void copyCode();
    else if (action === 'dismiss-code') { generated = null; copyNote = ''; render({focus:'label'}); }
    else if (action === 'refresh') void refreshList();
    else if (action === 'refresh-swaps') void loadSwaps();
    else if (action === 'more-swaps') void loadSwaps({append:true});
    else if (action === 'view-swaps') selectSwapFilter(`organizer:${button.dataset.organizerId}`,{scroll:true});
    else if (action === 'export-swap') void exportSwap(swaps.find(swap => swap.id === button.dataset.organizerSwapId));
    else if (action === 'revoke' && !busy) {
      const organizer = organizers.find(item => item.id === button.dataset.organizerId);
      if (organizer && !isRevoked(organizer)) { confirmation = { type:'revoke', organizer }; render(); }
    } else if (action === 'abandon-request' && !busy) { confirmation = { type:'abandon' }; render(); }
    else if (action === 'cancel-confirmation' && (!busy || confirmation?.type === 'lock')) { const id = confirmation?.organizer?.id; confirmation = null; render({focus:id ? `revoke-${id}` : 'label'}); }
    else if (action === 'confirm' && confirmation && (!busy || confirmation.type === 'lock')) {
      if (confirmation.type === 'revoke') void revokeCode(confirmation.organizer);
      else if (confirmation.type === 'lock') lock();
      else { pendingCreate = null; confirmation = null; error = ''; render({focus:'label'}); void refreshList(); }
    }
  }

  function onCancel(event) {
    if (!event.target.matches('.org-dialog')) return;
    event.preventDefault(); event.stopPropagation();
    if (!busy || confirmation?.type === 'lock') { confirmation = null; render({focus:'label'}); }
  }

  return {
    mount() {
      if (mounted) return;
      mounted = true; generation++;
      root.addEventListener('submit', onSubmit);
      root.addEventListener('input', onInput);
      root.addEventListener('change', onChange);
      root.addEventListener('click', onClick);
      root.addEventListener('cancel', onCancel, true);
      render();
    },
    unmount() {
      if (!mounted) return;
      mounted = false; generation++;
      for (const controller of requests) controller.abort();
      clearSwaps();
      root.removeEventListener('submit', onSubmit);
      root.removeEventListener('input', onInput);
      root.removeEventListener('change', onChange);
      root.removeEventListener('click', onClick);
      root.removeEventListener('cancel', onCancel, true);
      root.querySelector('dialog[open]')?.close();
      root.textContent = '';
      masterCode = ''; unlocked = false; organizers = []; label = ''; busy = ''; error = '';
      generated = null; pendingCreate = null; confirmation = null; copyNote = '';
    },
  };
}
