import { createGame, applyAction, getPublicState, WRAPPING_OPTIONS, resolveWrapping } from './game.mjs';
import { createGiftReveal } from './reveal.mjs';
import { createPresentation, presentationState, createServerClock } from './timeline.mjs';
import { preparePhoto } from './photos.mjs';
import { createPhotoView } from './photo-view.mjs';
import { createOrganizerManager } from './organizers.mjs';

const app = document.querySelector('#app');
const modalRoot = document.querySelector('#modal-root');
const notifications = document.querySelector('#notifications');
const API_BASE = String(window.__API_BASE__ || '').replace(/\/$/, '');
const SESSION_PREFIX = 'white-elephant:session:';
const PRACTICE_KEY = 'white-elephant:practice:v1';
const CHAOS_PRACTICE_KEY = 'white-elephant:practice-chaos:v1';
let state = null;
let session = null;
let roomId = null;
let practice = false;
let practiceMode = 'classic';
let practiceGame = null;
let entryMode = 'join';
let error = '';
let busy = false;
let connection = 'connected';
let hostActing = false;
let pollTimer;
let routeGeneration = 0;
let toastTimer;
let modalLastFocus;
let modalCallback;
let recoverValue = '';
let hostRecoveryRequestId = null;
let drafts = { join: {}, create: { title: 'The team gift swap', maxSteals: '3', ending: 'classic' }, hostRecovery: {}, gift: {} };
let giftDraftRoom = null;
let organizerManager = null;
let selectedPhoto = null;
let photoWorking = false;
let photoSelection = 0;
let photoError = '';
const photoView = createPhotoView({ apiBase: API_BASE || location.origin,
  getSession: () => ({ roomId, token: session?.token }), escape, giftEmoji });
const serverClock = createServerClock();
const giftReveal = createGiftReveal({ root: document.querySelector('#reveal-root'), escape, safeUrl, giftEmoji, present, initials, imageMarkup: photoView.markup, onPaint: () => photoView.hydrate(document), now: () => practice ? Date.now() : serverClock.now(), onComplete: finishGiftPresentation });

const paths = {
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8" cy="8" r="2"/><path d="m3 17 5-5 4 4 4-6 5 7"/>',
  starburst: '<path d="M12 2v20M2 12h20M5 5l14 14M5 19 19 5"/>',
  arrow: '<path d="M5 12h14m-5-5 5 5-5 5"/>',
  gift: '<path d="M3 8h18v4H3zM5 12v9h14v-9M12 8v13"/><path d="M12 8H8a3 3 0 1 1 3-3l1 3Zm0 0h4a3 3 0 1 0-3-3l-1 3Z"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/><circle cx="9" cy="7" r="4"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  copy: '<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V3H3v13h5"/>',
  key: '<circle cx="8" cy="8" r="5"/><path d="m12 12 9 9m-3-3 3-3m-6 0 3-3"/>',
  play: '<path d="m8 4 12 8-12 8Z"/>',
  pause: '<path d="M8 5v14M16 5v14"/>',
  undo: '<path d="M3 9h10a7 7 0 0 1 0 14M3 9l5-5M3 9l5 5" transform="translate(0 -2)"/>',
  refresh: '<path d="M20 7v5h-5M4 17v-5h5"/><path d="M6 7a7 7 0 0 1 12-2l2 3M4 16l2 3a7 7 0 0 0 12-2"/>',
  swap: '<path d="M3 7h17m-5-5 5 5-5 5M21 17H4m5-5-5 5 5 5"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7h.01"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  download: '<path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/>',
  external: '<path d="M14 3h7v7m0-7L10 14M10 3H3v18h18v-7"/>',
  crown: '<path d="m3 6 4 4 5-7 5 7 4-4-3 13H6L3 6ZM7 22h10"/>',
  leaf: '<path d="M20 3C8 2 2 7 4 14c2 7 15 7 16-11ZM4 21 15 10"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  heart: '<path d="M20 5a5 5 0 0 0-8 1 5 5 0 0 0-8-1C-1 10 7 17 12 21c5-4 13-11 8-16Z"/>',
  trash: '<path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7"/>',
};

function icon(name) { return `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${paths[name] || paths.gift}</svg>`; }
function escape(value) { return String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function safeUrl(value) {
  try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : ''; }
  catch { return ''; }
}
function initials(name) { return String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(p => Array.from(p)[0]).join('').toUpperCase(); }
function playerName(id) { return state?.players.find(p => p.id === id)?.name || 'Someone'; }
function giftName(id) { return state?.gifts.find(g => g.id === id)?.title || 'A mystery gift'; }
function present(wrapping, index = 0) {
  // The landing page keeps its original little stack of presents.
  if (arguments.length === 0) return '<div class="present" aria-hidden="true"><span class="bow"></span></div>';
  const style = resolveWrapping(wrapping, index);
  return `<div class="present custom-wrapped paper-${style.paperColor} print-${style.pattern} bow-${style.bowStyle} ribbon-${style.bowColor}" aria-hidden="true"><span class="bow"></span></div>`;
}
function elephant() { return '<svg class="brand-icon" viewBox="0 0 64 64" aria-hidden="true"><path d="M10 29c0-12 9-21 23-21 14 0 23 9 23 22v16c0 10-12 13-18 6l6-6c2 3 5 2 5-2v-9h-7v23H31V43H21v15H10V29Z"/><path d="M28 17c-9 0-13 8-10 15 2 6 7 10 13 9V17h-3Z" fill="var(--paper)" opacity=".45"/><circle cx="43" cy="25" r="2.2" fill="var(--paper)"/></svg>'; }
function value(form, field, fallback = '') { return escape(drafts[form]?.[field] ?? fallback); }
function disabled(condition) { return condition ? ' disabled' : ''; }
function isGame() { return state && ['playing', 'final', 'chaos'].includes(state.phase); }
function isChaosFinish() { return state?.rules.finishMode === 'chaos'; }
function endingLabel() { return isChaosFinish() ? 'Chaos finish' : state?.rules.finalSwap ? 'Classic final swap' : 'No final swap'; }
function practiceStorageKey() { return practiceMode === 'chaos' ? CHAOS_PRACTICE_KEY : PRACTICE_KEY; }
function activeActor() { return practice || (state?.isHost && hostActing) ? state?.activePlayerId : state?.myId; }
function canAct() { return !!(isGame() && !state.paused && !state.presentation && activeActor() === state.activePlayerId && !busy && !giftReveal.active && connection !== 'offline'); }
function inviteUrl(id = roomId) { return `${location.origin}${location.pathname}${location.search}#room=${encodeURIComponent(id)}`; }

function readStored(key) { try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; } }
function writeStored(key, item) { try { localStorage.setItem(key, JSON.stringify(item)); } catch { toast('Browser storage is unavailable. Keep this tab open to stay signed in.'); } }
function saveSession(id, data) {
  const isHost = data.state?.isHost ?? data.isHost ?? false;
  writeStored(SESSION_PREFIX + id, { token: data.token, playerId: data.playerId || data.state?.myId, isHost });
}

function header() {
  return `<header class="site-header"><a class="brand" href="#" aria-label="White Elephant home">${elephant()}<span>white elephant<small>A GIFT EXCHANGE, TOGETHER.</small></span></a><div class="header-right">${state ? `<span class="connection ${connection === 'offline' ? 'offline' : ''}" role="status">${practice ? 'Practice mode' : connection === 'offline' ? 'Reconnecting…' : connection === 'checking' ? 'Connecting…' : 'Live · saved'}</span><button class="btn btn-ghost btn-small" data-action="rules" aria-label="Party rules">${icon('info')}<span>Rules</span></button>` : '<span class="header-note">GOOD GIFTS. GREAT STEALS.</span><button class="btn btn-ghost btn-small" data-action="rules">How to play</button>'}</div></header>`;
}

function errorBanner() { return error ? `<div class="error-banner" role="alert">${icon('info')}<span>${escape(error)}</span><button data-action="dismiss-error" aria-label="Dismiss error">${icon('close')}</button></div>` : ''; }

function entryForm() {
  const isCreate = entryMode === 'create';
  const isRecovery = entryMode === 'recover';
  const isHostRecovery = entryMode === 'host-recover';
  const hostTab = isCreate || isHostRecovery;
  let form;
  if (isHostRecovery) {
    form = `<form id="host-recovery-form" data-form="hostRecovery"><label class="field"><span>Party code or invitation link</span><input name="room" required autocomplete="off" autocapitalize="none" spellcheck="false" value="${value('hostRecovery','room',roomId || drafts.join.room || '')}" placeholder="Paste the code or link"></label><label class="field"><span>Host code</span><input name="hostKey" type="password" required autocomplete="off" placeholder="The code used to create this party" value="${value('hostRecovery','hostKey')}"></label><label class="field"><span>Party codeword</span><input name="passphrase" type="password" required maxlength="128" autocomplete="off" placeholder="The codeword for this party" value="${value('hostRecovery','passphrase')}"></label><p class="form-intro">Your game, gifts and guests stay as they are. Your previous host browser will be signed out.</p><button class="btn btn-primary btn-full" type="submit"${disabled(busy)}>${busy ? 'Restoring your seat…' : 'Restore host access'}${icon('key')}</button><p class="entry-footer">${icon('lock')} Keep your host code private.</p></form><button class="text-button recovery-toggle" data-action="entry-create">Hosting a new party instead?</button>`;
  } else if (isCreate) {
    form = `<form id="create-form" data-form="create"><label class="field"><span>Party name</span><input name="title" required maxlength="80" autocomplete="off" value="${value('create','title')}" placeholder="The team gift swap"></label><label class="field"><span>Your name</span><input name="name" required maxlength="32" autocomplete="nickname" value="${value('create','name')}" placeholder="What should we call you?"></label><label class="field"><span>Party codeword</span><input name="passphrase" type="password" required minlength="8" maxlength="128" autocomplete="new-password" placeholder="At least 8 characters" value="${value('create','passphrase')}"><small>Share this privately with your guests.</small></label><div class="field-row"><label class="field"><span>Steals before a gift locks</span><select name="maxSteals">${[1,2,3,4,5].map(n=>`<option value="${n}" ${String(drafts.create.maxSteals) === String(n) ? 'selected' : ''}>${n} ${n === 1 ? 'steal' : 'steals'}</option>`).join('')}</select></label><label class="field"><span>Host code</span><input type="password" name="hostKey" autocomplete="off" placeholder="Your organizer code" value="${value('create','hostKey')}"></label></div><label class="field"><span>How should the party end?</span><select name="ending" aria-describedby="ending-help"><option value="classic" ${drafts.create.ending === 'classic' ? 'selected' : ''}>Classic final swap</option><option value="chaos" ${drafts.create.ending === 'chaos' ? 'selected' : ''}>Chaos finish</option><option value="none" ${drafts.create.ending === 'none' ? 'selected' : ''}>No final swap</option></select><small id="ending-help">Classic gives the first player one last choice. Chaos keeps everyone with an unlocked gift swapping until fewer than two remain.</small></label><button class="btn btn-primary btn-full" type="submit"${disabled(busy)}>${busy ? 'Getting things ready…' : 'Create your party'}${icon('arrow')}</button><p class="entry-footer">${icon('lock')} Guests won’t need the host access key.</p></form>`;
  } else {
    form = `<form id="join-form" data-form="join"><label class="field"><span>Party code or invitation link</span><input name="room" required autocomplete="off" autocapitalize="none" spellcheck="false" value="${value('join','room',roomId || '')}" placeholder="Paste the code or link"></label>${isRecovery ? `<label class="field"><span>Recovery key</span><input name="recovery" type="password" required autocomplete="off" value="${value('join','recovery')}" placeholder="Paste your private recovery key"></label>` : `<label class="field"><span>Your name</span><input name="name" required maxlength="32" autocomplete="nickname" value="${value('join','name')}" placeholder="What should we call you?"></label><label class="field"><span>Party codeword</span><input name="passphrase" type="password" required maxlength="128" autocomplete="off" value="${value('join','passphrase')}" placeholder="The secret your host shared"></label>`}<button class="btn btn-primary btn-full" type="submit"${disabled(busy)}>${busy ? 'Finding your seat…' : isRecovery ? 'Rejoin your party' : 'Let me in'}${icon('arrow')}</button><p class="entry-footer">${icon('lock')} A private party. No guest accounts needed.</p></form><button class="text-button recovery-toggle" data-action="${isRecovery ? 'entry-join' : 'entry-recover'}">${isRecovery ? 'Joining for the first time?' : 'Already joined? Use a recovery key'}</button>`;
  }
  return `<div class="entry-card"><div class="entry-tabs" role="tablist" aria-label="Join or host"><button class="entry-tab ${!hostTab ? 'active' : ''}" role="tab" aria-selected="${!hostTab}" data-action="entry-join">Join a party</button><button class="entry-tab ${hostTab ? 'active' : ''}" role="tab" aria-selected="${hostTab}" data-action="entry-create">Host a party</button></div>${errorBanner()}<h2>${isHostRecovery ? 'Your party is right here.' : isCreate ? 'Make room for a little fun.' : isRecovery ? 'Welcome back.' : 'Your people. Your party.'}</h2><p class="form-intro">${isHostRecovery ? 'Restore your host seat with your host code and party codeword.' : isCreate ? 'Set the scene. We’ll take care of the turns.' : isRecovery ? 'Use the recovery key your host shared with you.' : 'Have an invite? Pull up a chair.'}</p>${form}${!isHostRecovery ? '<button class="text-button recovery-toggle" data-action="entry-host-recover">Recover host access</button>' : ''}</div>`;
}

function renderWelcome() {
  return `${header()}<main id="main" class="welcome"><section class="hero"><div class="hero-copy"><p class="eyebrow">A LITTLE MYSTERY. A LITTLE MISCHIEF.</p><h1>Good gifts.<br>Even better<br><em>company.</em></h1><p class="hero-intro">Bring a gift. Steal a favorite. Make some memories—wherever everyone is.</p><div class="practice-options"><button class="btn btn-secondary" data-action="practice">${icon('play')} Take a practice round ${icon('arrow')}</button><button class="text-button" data-action="practice-chaos">Try a Chaos finish</button></div><p class="hero-feature">${icon('leaf')} Free to play · Made for your people</p><div class="hero-art" aria-hidden="true">${present()}${present()}${present()}<span class="sparkle">${icon('starburst')}</span><span class="sparkle">✦</span></div></div>${entryForm()}</section><section class="how-it-works" aria-label="How it works"><div class="how-step"><span class="step-number">01</span><div><h3>Bring something good.</h3><p>Add your gift before the party. We’ll keep it under wraps until its big moment.</p></div></div><div class="how-step"><span class="step-number">02</span><div><h3>Unwrap. Or make a steal.</h3><p>Take turns opening a mystery or claiming a gift that caught your eye.</p></div></div><div class="how-step"><span class="step-number">03</span><div><h3>Everyone leaves with a gift.</h3><p>We’ll show who sends what to whom. You bring the laughs.</p></div></div></section></main>${footer()}`;
}

function footer() { return '<footer class="site-footer"><span>A little friendly competition. A whole lot of holiday spirit.</span><a href="#organizers">Manage host codes</a></footer>'; }

function participantNote(player) {
  if (state.phase === 'lobby') return player.giftSubmitted ? `${icon('check')} Gift is ready` : 'Choosing a gift…';
  if (player.id === state.activePlayerId) return state.phase === 'chaos' ? 'Up next · must swap' : state.phase === 'playing' && state.blockedGiftId ? 'Choosing again · gift stolen' : 'Up next · your moment';
  const held = state.gifts.find(g=>g.ownerId === player.id);
  if (state.phase === 'chaos' && held?.locked) return `${icon('lock')} Finished · gift locked`;
  return player.heldGiftId ? escape(giftName(player.heldGiftId)) : 'Waiting for a gift';
}

function participantPanel() {
  const people = state.phase === 'lobby' ? state.players : [...state.players].sort((a,b)=>(a.turnNumber || 999) - (b.turnNumber || 999));
  return `<section class="panel people-panel"><div class="panel-title"><h2>${state.phase === 'lobby' ? 'The guest list' : 'Around the table'}</h2><span class="badge">${people.length}</span></div><ul class="roster">${people.map((p,i)=>`<li class="person ${p.id === state.activePlayerId ? 'active' : ''}"><span class="avatar c${i%5}">${escape(initials(p.name))}</span><div class="person-main"><p class="person-name" title="${escape(p.name)}">${escape(p.name)}${p.id === state.myId ? ' <span class="muted">(you)</span>' : ''}</p><p class="person-note">${participantNote(p)}${p.id === state.hostId ? ' · Host' : ''}</p></div>${state.isHost && p.id !== state.hostId && !practice ? `<span class="person-actions"><button class="icon-button" data-action="recover" data-id="${escape(p.id)}" title="Help ${escape(p.name)} rejoin" aria-label="Help ${escape(p.name)} rejoin">${icon('key')}</button>${state.phase === 'lobby' ? `<button class="icon-button" data-action="remove" data-id="${escape(p.id)}" title="Remove ${escape(p.name)}" aria-label="Remove ${escape(p.name)}">${icon('close')}</button>` : ''}</span>` : `<span class="person-end">${state.phase === 'lobby' ? p.giftSubmitted ? icon('check') : '—' : p.turnNumber ? `#${p.turnNumber}` : ''}</span>`}</li>`).join('')}</ul></section>`;
}

function rulesPanel() {
  const chaos = isChaosFinish();
  return `<section class="panel"><div class="panel-title"><h3>The house rules</h3>${icon('leaf')}</div><ul class="rule-list"><li>${icon('swap')}<span><strong>${state.rules.maxSteals} ${state.rules.maxSteals === 1 ? 'steal' : 'steals'}</strong>, then a gift locks.</span></li><li>${icon('undo')}<span>${chaos ? 'While opening gifts: no immediate steal-back.' : 'No taking a gift straight back.'}</span></li><li>${icon('gift')}<span>While opening, a stolen gift gives its owner the next move.</span></li>${chaos ? `<li>${icon('crown')}<span><strong>Chaos finish:</strong> after all gifts open, take turns swapping two unlocked gifts. No passing.</span></li><li>${icon('swap')}<span>Both swapped gifts gain a steal. Later swap-backs are allowed.</span></li><li>${icon('lock')}<span>Locked gift holders are finished. Stop when fewer than two gifts are unlocked.</span></li>` : `<li>${icon('crown')}<span>${state.rules.finalSwap ? 'First player gets a final swap, if their gift is unlocked.' : 'No final swap this time.'}</span></li>`}</ul></section>`;
}

function activityPanel() {
  return `<section class="panel activity-panel"><div class="panel-title"><h3>Party chatter</h3>${icon('clock')}</div><ol class="activity-list">${(state.history || []).slice(-8).reverse().map(h=>`<li>${escape(h.text)}</li>`).join('') || '<li>The best part is about to begin.</li>'}</ol></section>`;
}

function hostPanel() {
  if (!state.isHost || state.phase === 'lobby') return '';
  return `<details class="panel host-panel" ${hostActing ? 'open' : ''}><summary>${icon('crown')} Host controls ${icon('down')}</summary><div class="host-controls">${isGame() ? `<button class="btn btn-secondary" data-action="${state.paused ? 'resume' : 'pause'}"${disabled(busy)}>${icon(state.paused ? 'play' : 'pause')}${state.paused ? 'Resume the party' : 'Pause the party'}</button>` : ''}<button class="btn btn-secondary" data-action="undo"${disabled(busy || !state.canUndo)}>${icon('undo')} Undo last move</button>${isGame() && !practice ? `<label class="checkbox-row"><input type="checkbox" data-control="hostActing" ${hostActing ? 'checked' : ''}> Make moves for the current player</label>` : ''}${isGame() ? `<button class="btn btn-danger" data-action="end"${disabled(busy)}>${icon('close')} End party early</button>` : ''}</div><p class="host-hint">${practice ? 'In practice, you control everyone’s turns.' : 'Use the key beside a guest’s name to help them reconnect.'}</p>${!practice ? '<button class="text-button recovery-toggle" data-action="host-recovery-help">Hosting from another browser?</button>' : ''}</details>`;
}

function photoField() {
  const current = selectedPhoto || drafts.gift.imageUrl;
  return `<div class="gift-photo-field"><span class="field-label">Gift photo <span class="muted">(optional)</span></span><label class="btn btn-secondary photo-picker">${icon('image')} ${current ? 'Choose a different photo' : 'Choose a photo'}<input type="file" name="photoFile" accept="image/jpeg,image/png,image/webp,image/gif,image/heic,image/heif,.heic,.heif" aria-label="Choose a gift photo"${disabled(busy || photoWorking)}></label><p class="photo-help">Choose from your photos or take a picture. We’ll resize it for the party. Up to 20 MB.</p><div role="status" aria-live="polite">${photoWorking ? '<p class="photo-help">Preparing your photo…</p>' : ''}${photoError ? `<p class="photo-error">${escape(photoError)}</p>` : ''}</div>${current ? `<div class="gift-photo-preview">${selectedPhoto ? `<img src="${escape(selectedPhoto.url)}" alt="Your selected gift photo">` : photoView.markup(drafts.gift.imageUrl, drafts.gift.title || 'Your gift photo')}</div><div class="photo-preview-actions"><span>${selectedPhoto ? 'Ready to save with your gift.' : 'Photo for your gift.'}</span><button type="button" class="text-button" data-action="remove-photo"${disabled(busy || photoWorking)}>Remove photo</button></div>` : ''}<details class="photo-link-option"${drafts.gift.imageUrl && !photoView.managed(drafts.gift.imageUrl) ? ' open' : ''}><summary>Or use a picture link</summary><label class="field"><span>Picture link</span><input name="imageUrl" type="url" maxlength="2000" placeholder="https://…/your-gift.jpg" value="${value('gift','imageUrl')}"${disabled(busy || photoWorking)}><small>A direct image link also works.</small></label></details></div>`;
}

function clearSelectedPhoto() {
  photoSelection++;
  if (selectedPhoto) URL.revokeObjectURL(selectedPhoto.url);
  selectedPhoto = null;
  photoWorking = false;
  photoError = '';
}

async function selectPhoto(file) {
  if (!file || busy || photoWorking || state?.phase !== 'lobby') return;
  const generation = routeGeneration;
  const selection = ++photoSelection;
  photoWorking = true; photoError = ''; render();
  try {
    const blob = await preparePhoto(file);
    if (generation !== routeGeneration || selection !== photoSelection || state?.phase !== 'lobby') return;
    if (selectedPhoto) URL.revokeObjectURL(selectedPhoto.url);
    selectedPhoto = { blob, url: URL.createObjectURL(blob) };
  } catch (e) {
    if (generation === routeGeneration && selection === photoSelection) photoError = e.message || 'This photo could not be opened. Try a JPG or PNG.';
  } finally {
    if (generation === routeGeneration && selection === photoSelection) { photoWorking = false; render(); }
  }
}

async function submitGift(form) {
  if (busy || photoWorking || state?.phase !== 'lobby') return;
  const generation = routeGeneration;
  const data = new FormData(form);
  const values = Object.fromEntries(['title', 'description', 'url', 'imageUrl'].map(name => [name, data.get(name) || '']));
  values.wrapping = resolveWrapping(Object.fromEntries(Object.keys(WRAPPING_OPTIONS).map(key => [key, data.get(`wrapping-${key}`)])));
  if (selectedPhoto) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);
    busy = true; error = ''; render();
    try {
      const response = await fetch(`${API_BASE}/api/rooms/${encodeURIComponent(roomId)}/photos`, {
        method: 'POST', headers: { Authorization: `Bearer ${session.token}`, 'Content-Type': selectedPhoto.blob.type },
        body: selectedPhoto.blob, signal: controller.signal, credentials: 'omit', redirect: 'error',
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error?.message || 'The photo could not be uploaded. Please try again.');
      if (generation !== routeGeneration) return;
      if (result.state) acceptState(result.state);
      values.imageUrl = result.imageUrl;
      drafts.gift.imageUrl = result.imageUrl;
      clearSelectedPhoto();
    } catch (e) {
      if (generation === routeGeneration) error = e.name === 'AbortError' ? 'The upload took too long. Your photo is still selected—please try again.' : e.message || 'The photo could not be uploaded. Please try again.';
      return;
    } finally {
      clearTimeout(timer);
      if (generation === routeGeneration) { busy = false; render(); schedulePoll(); }
    }
  }
  if (generation === routeGeneration) await doAction('gift', values);
}

function wrappingLabel(id) {
  if (id === 'classic') return 'Classic loops';
  if (id === 'ribbon') return 'Flat ribbon';
  return id[0].toUpperCase() + id.slice(1);
}

function wrappingDescription(style) {
  return `${wrappingLabel(style.paperColor)} paper, ${style.pattern}, ${wrappingLabel(style.bowColor).toLowerCase()} ${style.bowStyle === 'ribbon' ? 'flat ribbon' : style.bowStyle === 'rosette' ? 'rosette' : 'classic bow'}`;
}

function wrappingPreview(style) {
  return `<div class="wrapping-preview-art wrapping-surface paper-${style.paperColor}" role="img" aria-label="${escape(wrappingDescription(style))}">${present(style)}</div><div class="wrapping-preview-caption"><strong>Wrapped appearance</strong><span>Your gift’s first impression.</span></div>`;
}

function wrappingPicker() {
  const style = resolveWrapping(drafts.gift.wrapping);
  const fields = [['paperColor', 'Paper color'], ['pattern', 'Paper pattern'], ['bowStyle', 'Bow style'], ['bowColor', 'Bow color']];
  return `<fieldset class="wrapping-picker" aria-describedby="wrapping-help"${disabled(busy)}><legend>Dress up your gift</legend><div class="wrapping-preview" data-wrapping-preview>${wrappingPreview(style)}</div><div class="wrapping-controls">${fields.map(([key, label]) => `<label class="field"><span>${label}</span><select name="wrapping-${key}" data-wrapping-key="${key}">${WRAPPING_OPTIONS[key].map(id => `<option value="${id}"${style[key] === id ? ' selected' : ''}>${wrappingLabel(id)}</option>`).join('')}</select></label>`).join('')}</div><button type="button" class="text-button wrapping-surprise" data-action="surprise-wrapping"${disabled(busy)}>${icon('refresh')} Surprise me</button><p id="wrapping-help" class="wrapping-help">Everyone can see the wrapping. Your gift details and photo stay hidden until it’s opened.</p></fieldset>`;
}

function updateWrappingPreview() {
  const preview = app.querySelector('[data-wrapping-preview]');
  if (preview) preview.innerHTML = wrappingPreview(resolveWrapping(drafts.gift.wrapping));
}

function updateWrappingField(field) {
  const key = field.dataset.wrappingKey;
  if (!Object.hasOwn(WRAPPING_OPTIONS, key) || busy) return;
  drafts.gift.wrapping = resolveWrapping({...resolveWrapping(drafts.gift.wrapping), [key]:field.value});
  updateWrappingPreview();
}

function giftFormPanel() {
  return `<section class="panel gift-form-panel"><div class="panel-title"><h2>${state.myGift ? 'Your gift, under wraps.' : 'What’s in your wrapping?'}</h2><span class="badge badge-green">${icon('lock')} Private details</span></div><p class="panel-subtitle">A little description goes a long way. Keep the surprise here.</p><form id="gift-form" data-form="gift"><label class="field"><span>Gift name</span><input name="title" required maxlength="120" placeholder="The thing everyone will want to steal" value="${value('gift','title')}"></label><label class="field"><span>A little about it <span class="muted">(optional)</span></span><textarea name="description" maxlength="1000" rows="3" placeholder="What makes it special?">${value('gift','description')}</textarea></label><label class="field"><span>Gift link <span class="muted">(optional)</span></span><input name="url" type="url" maxlength="2000" placeholder="https://…" value="${value('gift','url')}"></label>${photoField()}${wrappingPicker()}<button class="btn btn-primary btn-full" type="submit"${disabled(busy || photoWorking || connection === 'offline')}>${icon('gift')}${busy ? 'Wrapping it up…' : state.myGift ? 'Save gift changes' : 'Wrap my gift'}</button></form><p class="gift-form-note">${icon('lock')} Your gift details and photo are hidden until it’s opened.</p></section>`;
}

function lobby() {
  const ready = state.players.filter(p=>p.giftSubmitted).length;
  const allReady = ready === state.players.length && ready >= 2;
  return `<div class="lobby-grid">${giftFormPanel()}<section class="panel invite-panel"><div class="panel-title"><h2>Save them a seat.</h2>${icon('users')}</div><p>Share the invitation link, then send your codeword separately.</p><div class="invite-code">${escape(roomId)}</div><button class="btn btn-secondary btn-full" data-action="invite">${icon('copy')} Copy invitation</button></section><section class="panel ready-panel"><span class="ready-caption">${ready} OF ${state.players.length} GIFTS ARE READY</span><div class="ready-meter">${state.players.map(p=>`<i class="${p.giftSubmitted ? 'ready' : ''}"></i>`).join('')}</div><h2>${allReady ? 'The table is set.' : 'Good things take a moment.'}</h2><p>${allReady ? 'Everyone’s gift is wrapped. Get together on your video call and let the fun begin.' : state.players.length < 2 ? 'Invite at least one more person. Everyone brings one gift before the party starts.' : 'Once everyone has added a gift, your host can draw the turn order and start the party.'}</p>${state.isHost ? `<button class="btn" data-action="start"${disabled(!allReady || busy)}>${icon('play')} Start the party</button>` : `<div class="waiting-note" style="color:var(--green)">${icon('clock')} Your host will start when everyone is ready.</div>`}</section></div>`;
}

function giftCanSteal(gift) {
  if (!canAct() || !gift.opened || gift.locked || gift.ownerId === state.activePlayerId) return false;
  if (state.phase === 'playing' && gift.id === state.blockedGiftId) return false;
  if (state.phase === 'final' || state.phase === 'chaos') {
    const owned = state.gifts.find(g=>g.ownerId === state.activePlayerId);
    return !!owned && !owned.locked;
  }
  return true;
}

function giftCard(gift, index) {
  const known = !!gift.title;
  const opened = gift.opened;
  const canOpen = canAct() && state.phase === 'playing' && !opened;
  const canSteal = giftCanSteal(gift);
  const url = safeUrl(gift.url);
  const wrapping = resolveWrapping(gift.wrapping, index);
  let status = !opened ? 'A surprise worth waiting for.' : gift.locked ? 'Safe from stealing' : gift.ownerId === state.myId ? 'This one is yours' : 'Waiting for your turn';
  if (state.paused) status = 'Party paused';
  if (state.phase === 'playing' && gift.id === state.blockedGiftId && canAct()) status = 'No immediate steal-back';
  if (state.phase === 'final' && gift.ownerId === state.activePlayerId) status = 'The first player’s gift';
  if (state.phase === 'chaos' && gift.ownerId === state.activePlayerId) status = 'This gift will be swapped';
  if (state.phase === 'chaos' && gift.locked) status = 'Locked · this holder is finished';
  return `<article class="gift-card ${(canOpen || canSteal) ? 'available' : ''}"><div class="gift-art pattern${index % 6} wrapping-surface paper-${wrapping.paperColor}">${known ? photoView.markup(gift.imageUrl, gift.title, { lazy: true }) : present(wrapping, index)}<span class="gift-number">GIFT ${String(index + 1).padStart(2,'0')}</span>${gift.locked ? `<span class="gift-lock" title="This gift is locked">${icon('lock')}</span>` : ''}</div><div class="gift-info">${known ? `<h3>${escape(gift.title)}</h3>` : ''}<p class="gift-owner">${icon(opened ? 'users' : 'gift')}${opened ? `With ${escape(playerName(gift.ownerId))}` : known ? 'Previously revealed · back in the pile' : 'Still under wraps'}</p>${known && gift.description ? `<p class="gift-description">${escape(gift.description)}</p>` : ''}${opened ? `<div class="gift-meta"><span>${gift.stealCount}/${state.rules.maxSteals} steals</span><span class="steal-dots" aria-hidden="true">${Array.from({length:state.rules.maxSteals},(_,i)=>`<i class="${i < gift.stealCount ? 'used' : ''}"></i>`).join('')}</span>${url ? `<a class="gift-link" href="${escape(url)}" target="_blank" rel="noopener noreferrer">View gift ${icon('external')}</a>` : ''}</div>` : ''}${canOpen ? `<button class="btn btn-primary" data-action="open" data-id="${escape(gift.id)}">${icon('gift')} Unwrap this one</button>` : canSteal ? `<button class="btn btn-secondary" data-action="steal" data-id="${escape(gift.id)}">${icon('swap')} ${state.phase === 'final' || state.phase === 'chaos' ? 'Swap for this gift' : 'Make a steal'}</button>` : `<p class="gift-status">${escape(status)}</p>`}</div></article>`;
}

function giftEmoji(title = '') {
  const text = title.toLowerCase();
  if (/coffee|espresso|mug/.test(text)) return '☕';
  if (/plant|garden/.test(text)) return '🪴';
  if (/puzzle|game/.test(text)) return '🧩';
  if (/blanket|cozy|throw/.test(text)) return '🧶';
  if (/candle/.test(text)) return '🕯️';
  if (/book/.test(text)) return '📚';
  if (/tea/.test(text)) return '🫖';
  if (/chocolate|cookie|snack/.test(text)) return '🍪';
  if (/music|speaker/.test(text)) return '🎵';
  return '🎁';
}

function board() {
  const name = playerName(state.activePlayerId);
  const mine = state.activePlayerId === state.myId;
  const acting = practice || (state.isHost && hostActing);
  const active = state.players.find(p=>p.id === state.activePlayerId);
  const opened = state.gifts.filter(g=>g.opened).length;
  const chaos = state.phase === 'chaos';
  const stolen = state.phase === 'playing' && state.gifts.find(gift => gift.id === state.blockedGiftId);
  const nextChoice = mine ? 'Open' : acting ? `Make this move for ${name}: open` : `${name} chooses again: open`;
  const unlocked = state.gifts.filter(g=>g.opened && !g.locked).length;
  const title = state.paused ? 'A little intermission.' : chaos ? `${mine ? 'Your' : `${name}’s`} turn to shake things up.` : state.phase === 'final' ? `${mine ? 'Your' : `${name}’s`} last little twist.` : stolen ? mine ? 'You’re up again.' : `${name}, you’re up again.` : mine ? 'Your moment to make a move.' : `${name}, you’re up.`;
  const description = state.paused ? 'Your gifts are safe. The host will resume when everyone is ready.' : chaos ? `${acting && !mine ? `Make this move for ${name}. ` : ''}${mine || acting ? 'Swap this player’s unlocked gift with another unlocked gift.' : `${name} must swap with another unlocked gift.`} Both gain a steal. No passing—locked gift holders are finished.` : state.phase === 'final' ? 'Keep your gift, or make one final swap with an unlocked gift. Then it’s a wrap.' : stolen ? `${playerName(stolen.ownerId)} stole “${stolen.title}”. ${nextChoice} a mystery or steal a different unlocked gift.` : acting ? `You’re making this move for ${name}. Unwrap a mystery or steal an unlocked favorite.` : mine ? 'Unwrap something unexpected, or steal an unlocked gift you’ve had your eye on.' : 'Follow along as the gifts find their people. Your turn is coming.';
  return `<section class="turn-banner ${mine ? 'your-turn' : ''} ${chaos ? 'chaos' : ''} ${stolen ? 'stolen' : ''} ${state.paused ? 'paused' : ''}" aria-live="polite"><div><p class="turn-label">${icon(state.paused ? 'pause' : chaos || stolen ? 'swap' : state.phase === 'final' ? 'crown' : 'gift')}${state.paused ? 'ON PAUSE' : chaos ? 'CHAOS FINISH · EVERY TURN IS A SWAP' : state.phase === 'final' ? 'THE FINAL SWAP' : stolen ? 'STOLEN GIFT · CHOOSE AGAIN' : 'THE FLOOR IS YOURS'}</p><h2>${escape(title)}</h2><p>${escape(description)}</p></div>${state.phase === 'final' && canAct() ? '<button class="btn" data-action="pass">Keep my gift</button>' : `<span class="turn-count">${chaos ? unlocked : active?.turnNumber || '✦'}<small>${chaos ? 'gifts still unlocked' : state.phase === 'final' ? 'one last choice' : `of ${state.players.length} players`}</small></span>`}</section><div class="board-heading"><h2>The gift table</h2><p>${chaos ? `${unlocked} unlocked · ${state.gifts.length - unlocked} locked` : `${opened} opened · ${state.gifts.length - opened} mysteries`}</p></div><div class="gift-grid">${state.gifts.map(giftCard).join('')}</div>`;
}

function results() {
  const list = state.results || [];
  return `<section class="finished-banner"><p class="eyebrow">EVERY GIFT HAS A STORY.</p><h2>That’s a wrap.</h2><p>The stealing is over. The giving is just getting started. Here’s who sends a little happiness to whom.</p></section><div class="board-heading"><h2>The happy endings</h2><span class="badge badge-green">${list.filter(r=>r.winnerId).length} gifts exchanged</span></div><div class="results-list">${list.map(r=>`<article class="result-card ${r.winnerId === state.myId ? 'your-result' : ''}"><span class="result-icon">${photoView.markup(r.imageUrl, r.title, { lazy: true })}</span><div class="result-content"><h3>${escape(r.title)}</h3><p><strong>${escape(r.giverName)}</strong> ${r.winnerId ? `sends to <strong>${escape(r.winnerName)}</strong>${r.winnerId === state.myId ? ' · That’s you!' : ''}` : 'keeps this unclaimed gift'}</p></div>${safeUrl(r.url) ? `<a class="icon-button" href="${escape(safeUrl(r.url))}" target="_blank" rel="noopener noreferrer" aria-label="View ${escape(r.title)}">${icon('external')}</a>` : ''}</article>`).join('')}</div><div class="results-actions"><p>Arrange delivery privately with your gift’s recipient.</p>${state.isHost ? `<button class="btn btn-secondary" data-action="export">${icon('download')} Download results</button>` : ''}</div>`;
}

function renderParty() {
  const subtitle = state.phase === 'lobby' ? 'The best part is still under wraps.' : state.phase === 'finished' ? 'Good gifts. Great company. One very happy table.' : 'A little friendly competition never hurt anyone.';
  return `${header()}<main id="main" class="party-page">${errorBanner()}${practice ? `<div class="practice-banner"><span><strong>${practiceMode === 'chaos' ? 'A Chaos rehearsal.' : 'A little rehearsal.'}</strong> ${practiceMode === 'chaos' ? 'All five gifts are open. You control each player’s swaps.' : 'You control all five players.'} This practice game stays in your browser.</span><button class="btn btn-ghost btn-small" data-action="reset-practice">${icon('refresh')} Start over</button></div>` : ''}<div class="party-heading"><div><p class="eyebrow">${state.phase === 'lobby' ? 'GATHERING THE GOOD COMPANY' : state.phase === 'finished' ? 'ONE FOR THE MEMORY BOOKS' : 'LET THE FRIENDLY STEALING BEGIN'}</p><h1>${escape(state.title)}</h1><p>${escape(subtitle)}</p></div><div class="party-heading-actions">${!practice && state.phase === 'lobby' ? `<button class="btn btn-secondary btn-small" data-action="invite">${icon('copy')} Invite your people</button>` : ''}<span class="badge ${isChaosFinish() ? 'badge-coral' : 'badge-green'}">${icon(isChaosFinish() ? 'swap' : 'crown')} ${endingLabel()}</span><span class="badge badge-green">${icon('users')} ${state.players.length} people</span>${state.isHost ? `<span class="badge">${icon('crown')} You’re hosting</span>` : ''}</div></div><div class="party-layout"><div class="party-main">${state.phase === 'lobby' ? lobby() : state.phase === 'finished' ? results() : board()}</div><aside class="sidebar" aria-label="Party details">${participantPanel()}${hostPanel()}${rulesPanel()}${state.phase !== 'lobby' ? activityPanel() : ''}</aside></div><p class="party-bottom-note">${icon('lock')}${practice ? 'Practice stays on this device. Real parties are private and saved automatically.' : 'Your party is private. Every move is saved automatically.'}</p></main>${footer()}`;
}

function render() {
  if (location.hash === '#organizers') {
    if (!organizerManager) {
      app.innerHTML = `${header()}<main id="main" class="organizer-page"><a class="text-button organizer-home" href="#">Back to party home</a><div id="organizer-manager"></div></main>${footer()}`;
      organizerManager = createOrganizerManager({ root: document.querySelector('#organizer-manager'), apiBase: API_BASE, escape, toast });
      organizerManager.mount();
    }
    document.title = 'Manage host codes — White Elephant';
    return;
  }
  const active = document.activeElement;
  const focus = active?.form?.dataset.form && active.name ? { form: active.form.dataset.form, name: active.name, start: active.selectionStart, end: active.selectionEnd } : null;
  const hostDetailsOpen = app.querySelector('.host-panel')?.open;
  app.innerHTML = state ? renderParty() : renderWelcome();
  if (hostDetailsOpen) { const details = app.querySelector('.host-panel'); if (details) details.open = true; }
  if (focus) {
    const field = app.querySelector(`[data-form="${focus.form}"] [name="${focus.name}"]`);
    if (field) { field.focus({preventScroll:true}); try { field.setSelectionRange(focus.start, focus.end); } catch {} }
  }
  document.title = state ? `${state.title} — White Elephant` : 'White Elephant — Good gifts. Great steals.';
  photoView.hydrate(document);
}

async function finishGiftPresentation(event) {
  const generation = routeGeneration;
  if (practice) showPracticeState();
  else await loadState({quiet:true});
  if (generation !== routeGeneration) return;
  render();
  if (event?.kind !== 'steal' || giftReveal.active || state?.paused || modalRoot.firstChild
    || event.nextPlayerId !== state?.activePlayerId || activeActor() !== state?.activePlayerId) return;
  const banner = app.querySelector('.turn-banner');
  banner?.setAttribute('tabindex', '-1');
  banner?.focus({ preventScroll: true });
  banner?.scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}

function acceptState(next) {
  if (!next) return false;
  // A slower poll must never replace a newer action response.
  if (state?.id === next.id && Number.isFinite(state.version) && Number.isFinite(next.version) && next.version < state.version) return false;
  // Presentation expiry changes the public view without incrementing revision.
  // A pre-deadline poll arriving late must not restore an already released hold.
  if (state?.id === next.id && state.version === next.version && !state.presentation && next.presentation) return false;
  if (giftDraftRoom !== next.id) {
    clearSelectedPhoto();
    giftDraftRoom = next.id;
    const giftIndex = next.myGift ? Math.max(0, next.gifts.findIndex(gift => gift.id === next.myGift.id)) : next.gifts.length;
    drafts.gift = { title: next.myGift?.title || '', description: next.myGift?.description || '', url: next.myGift?.url || '', imageUrl: next.myGift?.imageUrl || '', wrapping: resolveWrapping(next.myGift?.wrapping, giftIndex) };
  }
  giftReveal.update(state, next);
  state = next;
  photoView.hydrate(document);
  // Upgrade older saved sessions with role metadata, without storing host secrets.
  if (!practice && session?.token && next.id === roomId && session.isHost !== next.isHost) {
    session = {...session, playerId:next.myId, isHost:next.isHost};
    saveSession(next.id,session);
  }
  return true;
}

async function request(path, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(()=>controller.abort(), 15000);
  const headers = { 'Content-Type': 'application/json', ...(options.token ? {Authorization:`Bearer ${options.token}`} : {}) };
  try {
    const sent = performance.now();
    const response = await fetch(`${API_BASE}${path}`, {method:options.method || 'GET',headers,body:options.body ? JSON.stringify(options.body) : undefined,signal:controller.signal,cache:'no-store'});
    const received = performance.now();
    if (response.headers.has('X-Server-Time') && response.headers.has('X-Server-Received')) {
      serverClock.sample(sent, received, Number(response.headers.get('X-Server-Received')), Number(response.headers.get('X-Server-Time')));
    }
    const result = await response.json().catch(()=>({}));
    if (!response.ok) { const e = new Error(result.error?.message || 'Something went wrong. Please try again.'); e.status = response.status; e.code = result.error?.code; throw e; }
    return result;
  } catch(e) {
    if (!e.status) { const network = new Error('We couldn’t reach the party. Check your connection and try again. Your saved game is safe.'); network.network = true; throw network; }
    throw e;
  } finally { clearTimeout(timeout); }
}

async function loadState({quiet = false} = {}) {
  if (practice) {
    if (practiceGame) { showPracticeState(); render(); }
    return;
  }
  if (!roomId || !session?.token || busy) return;
  const generation = routeGeneration;
  try {
    const result = await request(`/api/rooms/${encodeURIComponent(roomId)}`, {token:session.token});
    if (generation !== routeGeneration || busy) return;
    const changed = !state || state.version !== result.state.version || state.presentation?.id !== result.state.presentation?.id || connection !== 'connected';
    connection = 'connected';
    acceptState(result.state);
    if (changed) render();
  } catch(e) {
    if (generation !== routeGeneration || busy) return;
    if ([401,403,404].includes(e.status)) {
      const wasHost = !!(state?.isHost || session?.isHost);
      giftReveal.clear();
      photoView.clear();
      state = null; session = null; connection = 'connected';
      error = e.status === 404 ? 'We couldn’t find that party. Check the invitation with your host.' : wasHost ? 'Your host session is no longer active. Restore your host access below; the party and guests are safe.' : 'This seat needs a new key. Ask your host for a recovery key to rejoin.';
      drafts.join.room = roomId;
      drafts.hostRecovery.room = roomId;
      entryMode = e.status === 404 ? 'join' : wasHost ? 'host-recover' : 'recover';
      render();
    } else {
      if (connection !== 'offline') { connection = 'offline'; if (!quiet) error = e.message; render(); }
    }
  }
}

function schedulePoll() {
  clearTimeout(pollTimer);
  if (practice || !roomId || !session?.token) return;
  const interval = state?.presentation ? 1000 : state?.phase === 'finished' ? 10000 : state?.phase === 'lobby' || state?.paused ? 3000 : 1000;
  pollTimer = setTimeout(async()=>{if (!document.hidden) await loadState({quiet:true});schedulePoll();}, interval);
}

function makePractice(mode = practiceMode) {
  const chaos = mode === 'chaos';
  let game = createGame({id:chaos ? 'practice-chaos' : 'practice',title:chaos ? 'The merry little Chaos party' : 'The very merry practice party',hostId:'you',hostName:'You',rules:{maxSteals:3,finishMode:chaos ? 'chaos' : 'classic',finalSwap:!chaos}});
  const players = [{id:'you',name:'You',title:'A very good coffee kit',description:'Fresh beans and a little morning ritual.'},{id:'morgan',name:'Morgan',title:'The coziest throw blanket',description:'For rainy Sundays and one more episode.'},{id:'sam',name:'Sam',title:'A tiny desk plant',description:'A little green company for your workday.'},{id:'riley',name:'Riley',title:'The just-one-more puzzle',description:'A thousand little pieces of a very good evening.'},{id:'jordan',name:'Jordan',title:'A golden-hour candle',description:'Warm cedar, a little citrus, and instant calm.'}];
  for (const [index, p] of players.entries()) {
    if (p.id !== 'you') game = applyAction(game,'you',{type:'join',playerId:p.id,name:p.name});
    game = applyAction(game,p.id,{type:'gift',title:p.title,description:p.description,url:'',imageUrl:'',wrapping:resolveWrapping(undefined,index)});
  }
  game = applyAction(game,'you',{type:'start'},{shuffle:items=>items});
  if (chaos) {
    // Begin the solo rehearsal at the new ending, without five preparatory clicks.
    for (let turn = 0; turn < players.length && game.phase === 'playing'; turn++) {
      const gift = game.gifts.find(g=>!g.opened);
      if (!gift) break;
      game = applyAction(game,'you',{type:'open',giftId:gift.id,asPlayerId:game.activePlayerId});
    }
  }
  return game;
}

function savePractice() { writeStored(practiceStorageKey(),practiceGame); }
function showPracticeState() {
  const next = presentationState(getPublicState(practiceGame,'you'), practiceGame.presentation, Date.now());
  next.version = (state?.version || 0) + 1;
  acceptState(next);
}

async function route() {
  const generation = ++routeGeneration;
  organizerManager?.unmount();
  organizerManager = null;
  clearSelectedPhoto();
  photoView.clear();
  clearTimeout(pollTimer);
  giftReveal.clear();
  closeModal();
  hostRecoveryRequestId = null;
  drafts.hostRecovery.hostKey = '';
  drafts.hostRecovery.passphrase = '';
  drafts.create.hostKey = '';
  state = null; session = null; roomId = null; practice = false; error = ''; busy = false; hostActing = false; connection = 'connected'; giftDraftRoom = null;
  if (location.hash === '#practice' || location.hash === '#practice-chaos') {
    practice = true; practiceMode = location.hash === '#practice-chaos' ? 'chaos' : 'classic'; roomId = practiceMode === 'chaos' ? 'practice-chaos' : 'practice';
    try { practiceGame = readStored(practiceStorageKey()) || makePractice(); showPracticeState(); }
    catch { practiceGame = makePractice(); showPracticeState(); }
    render(); return;
  }
  const params = new URLSearchParams(location.hash.slice(1));
  const id = params.get('room');
  if (id && id.length <= 128) {
    roomId = id; drafts.join.room = id;
    const recovery = params.get('recovery');
    if (recovery) {
      history.replaceState(null,'',`${location.pathname}${location.search}#room=${encodeURIComponent(id)}`);
      session = {token:recovery};
    } else session = readStored(SESSION_PREFIX + id);
    if (session?.token) {
      connection = 'checking';
      app.innerHTML = `${header()}<main id="main" class="initial-load"><span class="loading-dot"></span> Finding your seat…</main>`;
      await loadState();
      if (generation !== routeGeneration) return;
      if (state && recovery) saveSession(roomId,{token:recovery,playerId:state.myId,isHost:state.isHost});
      if (!state) render();
      schedulePoll(); return;
    }
  }
  entryMode = 'join';
  render();
}

async function doAction(type, payload = {}) {
  if (busy || !state) return;
  if ((giftReveal.active || state.presentation) && ['open','steal','pass'].includes(type)) return;
  const generation = routeGeneration;
  const actionRoom = roomId;
  const actionToken = session?.token;
  const expectedVersion = state.version;
  error = ''; busy = true;
  const action = {type,...payload};
  if (['open','steal','pass'].includes(type) && (practice || (state.isHost && hostActing))) action.asPlayerId = state.activePlayerId;
  render();
  try {
    if (practice) {
      const previous = getPublicState(practiceGame,'you');
      practiceGame = applyAction(practiceGame,'you',action);
      if (['open','steal'].includes(type)) practiceGame.presentation = createPresentation(previous, getPublicState(practiceGame,'you'), Date.now(), crypto.randomUUID());
      else if (['undo','end'].includes(type)) practiceGame.presentation = null;
      savePractice(); showPracticeState();
    } else {
      const result = await request(`/api/rooms/${encodeURIComponent(actionRoom)}/actions`,{method:'POST',token:actionToken,body:{...action,requestId:crypto.randomUUID(),expectedVersion}});
      if (generation !== routeGeneration) return;
      acceptState(result.state); connection = 'connected';
      if (result.recoveryToken) { recoverValue = result.recoveryToken; recoveryModal(result.playerId); }
    }
    if (type === 'gift') toast('Your gift is wrapped and ready.');
    if (type === 'pause') toast('Party paused. Take your time.');
    if (type === 'resume') toast('Back to the good stuff.');
  } catch(e) {
    if (generation !== routeGeneration) return;
    error = e.message || 'That move couldn’t be completed. Please try again.';
    if (e.network) connection = 'offline';
    if (e.status === 409 && !practice) {
      busy = false;
      await loadState({quiet:true});
      if (generation !== routeGeneration) return;
      error = e.code === 'presentation_in_progress' ? e.message : 'The party moved on while you were choosing. The board is up to date—please choose again.';
    }
  } finally {
    if (generation === routeGeneration) { busy = false; render(); schedulePoll(); }
  }
}

function parseRoom(input) {
  const text = String(input || '').trim();
  if (/^https?:\/\//i.test(text)) {
    try { const url = new URL(text); return new URLSearchParams(url.hash.slice(1)).get('room') || url.searchParams.get('room') || ''; } catch { return ''; }
  }
  return text.replace(/^#?room=/,'').trim();
}

async function submitEntry(form) {
  if (busy) return;
  const generation = routeGeneration;
  const formType = form.dataset.form;
  const submittedMode = entryMode;
  const data = new FormData(form);
  let submittedRecoveryRequestId = null;
  error = ''; busy = true; render();
  try {
    let result;
    if (formType === 'hostRecovery') {
      const id = parseRoom(data.get('room'));
      if (!id || id.length > 128) throw new Error('Enter a valid party code or invitation link.');
      hostRecoveryRequestId ||= crypto.randomUUID();
      submittedRecoveryRequestId = hostRecoveryRequestId;
      result = await request(`/api/rooms/${encodeURIComponent(id)}/recover-host`,{method:'POST',body:{hostKey:data.get('hostKey'),passphrase:data.get('passphrase'),requestId:submittedRecoveryRequestId}});
      saveSession(result.roomId || result.state.id,result);
      if (generation !== routeGeneration) return;
      if (hostRecoveryRequestId === submittedRecoveryRequestId) hostRecoveryRequestId = null;
      drafts.hostRecovery.hostKey = ''; drafts.hostRecovery.passphrase = '';
    } else if (formType === 'create') {
      const ending = data.get('ending') || 'classic';
      result = await request('/api/rooms',{method:'POST',body:{hostKey:data.get('hostKey'),title:data.get('title'),name:data.get('name'),passphrase:data.get('passphrase'),rules:{maxSteals:Number(data.get('maxSteals')),finishMode:ending === 'chaos' ? 'chaos' : 'classic',finalSwap:ending === 'classic'}}});
      saveSession(result.roomId || result.state.id,result);
      if (generation !== routeGeneration) return;
      drafts.create.hostKey = ''; drafts.create.passphrase = '';
    } else {
      const id = parseRoom(data.get('room'));
      if (!id || id.length > 128) throw new Error('Enter a valid party code or invitation link.');
      if (submittedMode === 'recover') {
        const token = String(data.get('recovery') || '').trim();
        const response = await request(`/api/rooms/${encodeURIComponent(id)}`,{token});
        result = {...response,roomId:id,token,playerId:response.state.myId};
      } else result = await request(`/api/rooms/${encodeURIComponent(id)}/join`,{method:'POST',body:{name:data.get('name'),passphrase:data.get('passphrase')}});
      saveSession(result.roomId || result.state.id,result);
      if (generation !== routeGeneration) return;
      drafts.join.passphrase = ''; drafts.join.recovery = '';
    }
    const id = result.roomId || result.state.id;
    saveSession(id,result);
    const hash = `#room=${encodeURIComponent(id)}`;
    if (location.hash === hash) await route(); else location.hash = hash;
    toast(formType === 'hostRecovery' ? 'Your host seat is restored. The party is right where you left it.' : formType === 'create' ? 'Your party is ready for its people.' : 'You’re in. Make yourself at home.');
  } catch(e) {
    if (generation === routeGeneration) {
      // Keep one ID for a network retry: the first request may already have rotated the token.
      if (formType === 'hostRecovery' && !e.network && hostRecoveryRequestId === submittedRecoveryRequestId) hostRecoveryRequestId = null;
      error = formType === 'hostRecovery' && e.network ? 'We couldn’t confirm host recovery. Your game is safe. Try again here with the same details.' : e.message;
      busy = false; render();
    }
  }
  finally { if (generation === routeGeneration) busy = false; }
}

function toast(message) {
  clearTimeout(toastTimer); notifications.innerHTML = `<div class="toast">${escape(message)}</div>`;
  toastTimer = setTimeout(()=>{notifications.textContent='';},4500);
}

async function copy(text, success) {
  try { await navigator.clipboard.writeText(text); toast(success || 'Copied.'); }
  catch { showModal('Copy this link',`<p>Select and copy the text below.</p><code class="recovery-code">${escape(text)}</code>`); }
}

function showModal(title, body, actions = '') {
  modalLastFocus = document.activeElement;
  modalRoot.innerHTML = `<div class="modal-backdrop"><section class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><button class="modal-close" data-action="close-modal" aria-label="Close dialog">${icon('close')}</button><h2 id="modal-title">${escape(title)}</h2>${body}${actions ? `<div class="modal-actions">${actions}</div>` : ''}</section></div>`;
  document.body.style.overflow='hidden';
  modalRoot.querySelector('button')?.focus();
}
function closeModal() { modalRoot.textContent=''; document.body.style.overflow=''; modalCallback=null; recoverValue=''; if(modalLastFocus?.isConnected) modalLastFocus.focus({preventScroll:true}); }
function confirmAction(title, explanation, callback, label = 'Confirm') {
  showModal(title,`<p>${escape(explanation)}</p>`,`<button class="btn btn-secondary" data-action="close-modal">Never mind</button><button class="btn btn-primary" data-action="confirm-modal">${escape(label)}</button>`);
  modalCallback=callback;
}
function recoveryModal(playerId) {
  const name = playerName(playerId);
  showModal(`A fresh seat for ${name}.`,`<p>Send this private recovery key directly to ${escape(name)}. Their previous key no longer works. They can select “Use a recovery key” on the join screen.</p><code class="recovery-code">${escape(recoverValue)}</code><p class="small">Treat this like a password. Don’t post it to the party chat.</p>`,`<button class="btn btn-secondary" data-action="copy-recovery">${icon('copy')} Copy key</button><button class="btn btn-primary" data-action="close-modal">Done</button>`);
}
function rulesModal() {
  const max = state?.rules.maxSteals || 3;
  const ending = isChaosFinish() ? '<li><strong>Chaos finish:</strong> once all gifts are opened, everyone holding an unlocked gift must swap on their turn. Both gifts must be unlocked, and both gain one steal.</li><li>Follow the original turn order, skipping holders of locked gifts. No passing. You may swap a gift back on a later Chaos turn.</li><li>When fewer than two gifts remain unlocked, the party finishes. Chaos replaces the first player’s final swap.</li>' : `<li>${state?.rules.finalSwap === false ? 'This party skips the final swap.' : 'At the end, the first player may swap their unlocked gift with another unlocked gift—or keep it. No extra chain of steals.'}</li>`;
  showModal(isChaosFinish() ? 'A little extra chaos.' : 'A little friendly mischief.',`<p>Everyone brings one gift. Everyone leaves with one, too.</p><ul><li>Before starting, add a gift and join your team’s video call.</li><li>We draw the turn order. The first player opens a mystery gift.</li><li>While gifts remain wrapped, open one or steal an unlocked gift. If your gift is stolen, you choose again. No immediate steal-back in this part of the game.</li><li>A gift locks after ${max} ${max === 1 ? 'steal' : 'steals'}.</li>${ending}</ul><p>After the party, send your gift to its final owner. Arrange shipping privately.</p>`,`<button class="btn btn-primary" data-action="close-modal">Sounds like a party</button>`);
}

async function exportResults() {
  try {
    let blob;
    if (practice) {
      const csv = v => `"${String(v??'').replace(/"/g,'""')}"`;
      blob = new Blob([['Gift','From','To','Link'].map(csv).join(',')+'\r\n'+state.results.map(r=>[r.title,r.giverName,r.winnerName || 'Unclaimed',r.url || ''].map(csv).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'});
    } else {
      const response = await fetch(`${API_BASE}/api/rooms/${encodeURIComponent(roomId)}/export`,{headers:{Authorization:`Bearer ${session.token}`},cache:'no-store'});
      if(!response.ok) throw new Error('The results couldn’t be downloaded. Please try again.');
      blob=await response.blob();
    }
    const url=URL.createObjectURL(blob); const anchor=document.createElement('a');anchor.href=url;anchor.download='white-elephant-results.csv';anchor.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  } catch(e) { error=e.message;render(); }
}

document.addEventListener('input',event=>{
  const field=event.target; const form=field.form?.dataset.form;
  if (form === 'gift' && field.dataset.wrappingKey) { updateWrappingField(field); return; }
  if (field.type === 'file') return;
  if (form === 'gift' && field.name === 'imageUrl') clearSelectedPhoto();
  if(form && field.name) { drafts[form] ||= {};drafts[form][field.name]=field.type==='checkbox'?field.checked:field.value; }
  if(form==='hostRecovery') hostRecoveryRequestId=null;
});
document.addEventListener('change',event=>{
  const field=event.target;const form=field.form?.dataset.form;
  if (form === 'gift' && field.dataset.wrappingKey) { updateWrappingField(field); return; }
  if (form === 'gift' && field.type === 'file') { void selectPhoto(field.files?.[0]); return; }
  if(form && field.name) { drafts[form] ||= {};drafts[form][field.name]=field.type==='checkbox'?field.checked:field.value; }
  if(form==='hostRecovery') hostRecoveryRequestId=null;
  if(field.dataset.control==='hostActing'){hostActing=field.checked;render();}
  if(form==='gift' && field.name==='imageUrl')render();
});
document.addEventListener('submit',async event=>{
  const form=event.target;if(!form.matches('form[data-form]'))return;
  event.preventDefault();
  if(form.dataset.form==='gift') await submitGift(form);
  else await submitEntry(form);
});
document.addEventListener('click',async event=>{
  if (event.target.closest('.skip-link')) {
    event.preventDefault();
    const main = document.querySelector('#main');
    main?.setAttribute('tabindex','-1');
    main?.focus();
    main?.scrollIntoView({block:'start'});
    return;
  }
  const button=event.target.closest('[data-action]');if(!button || button.disabled)return;
  const action=button.dataset.action;const id=button.dataset.id;
  if(['entry-join','entry-create','entry-recover','entry-host-recover'].includes(action)){
    if(entryMode==='host-recover' && action!=='entry-host-recover') {drafts.hostRecovery.hostKey='';drafts.hostRecovery.passphrase='';hostRecoveryRequestId=null;}
    if(action==='entry-host-recover') drafts.hostRecovery.room=drafts.join.room || roomId || drafts.hostRecovery.room || '';
    entryMode=action.slice(6);error='';render();return;
  }
  if(action==='dismiss-error'){error='';render();return;}
  if(action==='remove-photo'){if(busy || photoWorking)return;clearSelectedPhoto();drafts.gift.imageUrl='';render();return;}
  if(action==='surprise-wrapping'){
    if(busy || state?.phase!=='lobby')return;
    drafts.gift.wrapping=Object.fromEntries(Object.entries(WRAPPING_OPTIONS).map(([key,options])=>[key,options[Math.floor(Math.random()*options.length)]]));
    for(const field of app.querySelectorAll('[data-wrapping-key]'))field.value=drafts.gift.wrapping[field.dataset.wrappingKey];
    updateWrappingPreview();
    toast('A fresh look. Save your gift when you’re ready.');
    return;
  }
  if(action==='rules'){rulesModal();return;}
  if(action==='host-recovery-help'){
    showModal('Your host seat can move with you.',`<p>On another browser, open the home screen and choose <strong>Recover host access</strong>. Enter this party code, your private host access key, and the party codeword.</p><code class="recovery-code">${escape(roomId)}</code><p>Your game and guests stay in place. Recovering signs out your previous host browser, so only recover when you want to move your host seat.</p>`,`<button class="btn btn-primary" data-action="close-modal">Got it</button>`);
    return;
  }
  if(action==='practice'){location.hash='practice';return;}
  if(action==='practice-chaos'){location.hash='practice-chaos';return;}
  if(action==='reset-practice'){confirmAction('Another round?',practiceMode === 'chaos' ? 'Start a fresh Chaos finish with five opened, unlocked gifts.' : 'Start a fresh practice party with five wrapped gifts.',()=>{practiceGame=makePractice();savePractice();showPracticeState();error='';render();},'Start fresh');return;}
  if(action==='invite'){await copy(inviteUrl(),'Invitation copied. Send the codeword separately.');return;}
  if(action==='close-modal'){closeModal();return;}
  if(action==='confirm-modal'){const callback=modalCallback;closeModal();await callback?.();return;}
  if(action==='copy-recovery'){await copy(recoverValue,'Recovery key copied. Share it privately.');return;}
  if(action==='export'){await exportResults();return;}
  if(action==='recover'){confirmAction(`Help ${playerName(id)} rejoin?`,'This creates a new private recovery key and signs out their previous session.',()=>doAction('recover',{playerId:id}),'Create recovery key');return;}
  if(action==='remove'){confirmAction(`Remove ${playerName(id)}?`,'Their gift will also be removed from the party. They can join again before the game starts.',()=>doAction('remove',{playerId:id}),'Remove guest');return;}
  if(action==='start'){confirmAction('Everyone ready for some fun?','We’ll draw the turn order and close gift submissions. Make sure everyone is on the call.',()=>doAction('start'),'Let’s play');return;}
  if(action==='end'){confirmAction('Wrap up the party early?','Current gift holders keep their gifts. Unopened gifts remain unclaimed. You can undo this if needed.',()=>doAction('end'),'End the party');return;}
  if(action==='undo'){confirmAction('Take back the last move?','The previous turn and gift owners will be restored. Gifts already seen will stay visible.',()=>doAction('undo'),'Undo move');return;}
  if(['open','steal'].includes(action)){await doAction(action,{giftId:id});return;}
  if(['pause','resume','pass'].includes(action)){await doAction(action);return;}
});
document.addEventListener('keydown',event=>{
  const modal=modalRoot.querySelector('.modal');if(!modal)return;
  if(event.key==='Escape'){closeModal();return;}
  if(event.key==='Tab'){
    const focusable=[...modal.querySelectorAll('button:not(:disabled),a[href],input,textarea,select,[tabindex="0"]')];
    const first=focusable[0],last=focusable.at(-1);
    if(event.shiftKey && document.activeElement===first){event.preventDefault();last?.focus();}
    else if(!event.shiftKey && document.activeElement===last){event.preventDefault();first?.focus();}
  }
});
document.addEventListener('error',event=>{if(event.target instanceof HTMLImageElement){const image=event.target;image.removeAttribute('src');image.style.display='none';const span=document.createElement('span');span.className='gift-illustration';span.textContent='🎁';span.setAttribute('aria-hidden','true');image.parentElement?.append(span);}},true);
window.addEventListener('hashchange',route);
window.addEventListener('online',()=>{loadState();schedulePoll();});
window.addEventListener('offline',()=>{if(!practice && state){connection='offline';render();}});
window.addEventListener('focus',()=>{loadState({quiet:true});schedulePoll();});
document.addEventListener('visibilitychange',()=>{
  if (document.hidden) { giftReveal.clear(); render(); }
  else { loadState({quiet:true}); schedulePoll(); }
});
await route();
