import { applyAction, createGame, getPublicState, GameError } from '../shared/game.mjs';
import { createPresentation, presentationActive, presentationState } from '../public/timeline.mjs';
import { PhotoError, readPhoto, validateGiftPhoto, canReadPhoto, prunePhotos, bestEffortPhotoDelete, sweepExpiredPhotos } from './photos.mjs';

const DAY = 86_400_000;
const BODY_LIMIT = 16_384;
const PBKDF2_ITERATIONS = 100_000;
const encoder = new TextEncoder();
const actionFields = {
  gift: ['title', 'description', 'url', 'imageUrl', 'wrapping'],
  start: [], open: ['giftId', 'asPlayerId'], steal: ['giftId', 'asPlayerId'],
  pass: ['asPlayerId'], pause: [], resume: [], undo: [], recover: ['playerId'],
  remove: ['playerId'], end: [],
};

class ApiError extends Error {
  constructor(code, message, status = 400, headers = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.headers = headers;
  }
}

function hex(bytes) { return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join(''); }
function unhex(value) { return Uint8Array.from(value.match(/.{2}/g), pair => parseInt(pair, 16)); }
function randomId(bytes = 12) { return hex(crypto.getRandomValues(new Uint8Array(bytes))); }
async function digest(value) { return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))); }

function equalHash(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || left.length !== right.length) return false;
  let different = 0;
  for (let i = 0; i < left.length; i++) different |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return different === 0;
}

async function passwordHash(passphrase, salt, iterations = PBKDF2_ITERATIONS) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(passphrase), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: unhex(salt), iterations, hash: 'SHA-256' }, key, 256);
  return hex(new Uint8Array(bits));
}

async function recoveryToken(hostToken, roomId, playerId, requestId) {
  // Deterministic only for the same authenticated host and exact request. This
  // permits safe network retries without persisting a recoverable raw token.
  const key = await crypto.subtle.importKey('raw', encoder.encode(hostToken), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`recover:${roomId}:${playerId}:${requestId}`))));
}

async function organizerCode(masterCode, organizer) {
  // The unique request ID and random record ID make retries deterministic without
  // storing an encrypted or plaintext copy of the organizer's bearer credential.
  const key = await crypto.subtle.importKey('raw', encoder.encode(masterCode), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signed = await crypto.subtle.sign('HMAC', key, encoder.encode(`organizer-code:v1:${organizer.id}:${organizer.requestId}`));
  return `weo_${hex(new Uint8Array(signed))}`;
}

function publicOrganizer(organizer) {
  return { id: organizer.id, label: organizer.label, createdAt: organizer.createdAt, revokedAt: organizer.revokedAt };
}

async function requireMaster(env, supplied) {
  if (!env.HOST_KEY) throw new ApiError('hosting_not_configured', 'The master code has not been configured.', 503);
  if (typeof supplied !== 'string' || supplied.length > 256 || !equalHash(await digest(supplied), await digest(env.HOST_KEY))) {
    throw new ApiError('invalid_master_code', 'The master code is incorrect.', 403);
  }
}

async function hostingPrincipal(store, env, supplied, errorCode = 'invalid_host_key') {
  if (!env.HOST_KEY) throw new ApiError('hosting_not_configured', 'The master code has not been configured.', 503);
  if (typeof supplied !== 'string' || supplied.length > 256) {
    throw new ApiError(errorCode, 'The organizer or master code is incorrect or has been revoked.', 403);
  }
  const hash = await digest(supplied);
  if (equalHash(hash, await digest(env.HOST_KEY))) return { organizerId: null };
  if (/^weo_[a-f0-9]{64}$/.test(supplied)) {
    const organizer = await store.getOrganizerByCodeHash(hash);
    if (organizer && organizer.revokedAt === null) return { organizerId: organizer.id };
  }
  throw new ApiError(errorCode, 'The organizer or master code is incorrect or has been revoked.', 403);
}

async function requireActiveOrganizer(store, principal, errorCode = 'invalid_host_key') {
  if (!principal.organizerId) return;
  const organizer = await store.getOrganizer(principal.organizerId);
  if (!organizer || organizer.revokedAt !== null) throw new ApiError(errorCode, 'This organizer code has been revoked. Contact the site owner.', 403);
}

function json(value, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders } });
}

function textField(value, label, min, max, trim = true) {
  if (typeof value !== 'string') throw new ApiError('invalid_input', `${label} is required.`);
  const result = trim ? value.trim() : value;
  if (result.length < min || result.length > max) throw new ApiError('invalid_input', `${label} must be ${min}–${max} characters.`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(result)) throw new ApiError('invalid_input', `${label} contains unsupported characters.`);
  return result;
}

function retentionMs(env) {
  const days = Number(env.ROOM_TTL_DAYS ?? 90);
  return (Number.isInteger(days) && days >= 1 && days <= 365 ? days : 90) * DAY;
}

async function readJson(request) {
  if (!(request.headers.get('content-type') || '').toLowerCase().startsWith('application/json')) {
    throw new ApiError('invalid_content_type', 'Send this request as JSON.', 415);
  }
  const length = request.headers.get('content-length');
  if (length && Number(length) > BODY_LIMIT) throw new ApiError('request_too_large', 'This request is too large.', 413);
  if (!request.body) throw new ApiError('invalid_json', 'A JSON request body is required.');
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > BODY_LIMIT) {
        await reader.cancel();
        throw new ApiError('request_too_large', 'This request is too large.', 413);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new ApiError('invalid_json', 'The request body must be a JSON object.'); }
}

function publicState(room, viewerId, now) {
  return presentationState({ ...getPublicState(room.game, viewerId), version: room.version }, room.presentation, now);
}

function corsOrigin(request, env) {
  const origin = request.headers.get('origin');
  if (!origin) return null;
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean);
  if (origin === new URL(request.url).origin || allowed.includes(origin)) return origin;
  if (env.DEVELOPMENT === 'true' && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(origin)) return origin;
  throw new ApiError('origin_not_allowed', 'This website is not permitted to access the game service.', 403);
}

async function limit(store, key, windowMs, max, now) {
  const result = await store.consumeLimit(key, windowMs, max, now);
  if (!result.allowed) throw new ApiError('rate_limited', 'Too many attempts. Please wait and try again.', 429, { 'Retry-After': String(result.retryAfter) });
}

async function authenticate(request, room, store, ip, now) {
  const match = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get('authorization') || '');
  if (match) {
    const hash = await digest(match[1]);
    const playerId = Object.keys(room.auth.players).find(id => equalHash(room.auth.players[id], hash));
    if (playerId) return { playerId, token: match[1] };
  }
  await limit(store, `auth:${ip}`, 60_000, 60, now);
  throw new ApiError('unauthorized', 'Your session is missing or expired. Recover host access, or ask your host for a guest recovery key.', 401);
}

function csvCell(value) {
  let text = value == null ? '' : String(value);
  // Prevent formula execution if a result is opened in a spreadsheet.
  if (/^[\s]*[=+@-]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

function finishedResultsCsv(room, now) {
  if (room.game.phase !== 'finished') throw new ApiError('not_finished', 'Results can be exported after the party finishes.', 409);
  if (presentationActive(room.presentation, now)) throw new ApiError('presentation_in_progress', 'Wait for the last gift to finish changing hands.', 409);
  // Reading the host's public projection does not issue or rotate a session.
  const state = publicState(room, room.game.hostId, now);
  const rows = [['Gift', 'Given by', 'Won by', 'Gift link'], ...state.results.map(result => [result.title, result.giverName, result.winnerName, result.url])];
  return new Response('\uFEFF' + rows.map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n', {
    headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="white-elephant-results.csv"' },
  });
}

function swapScope(organizerId) { return organizerId === undefined ? 'all' : organizerId === null ? 'master' : organizerId; }
function encodeSwapCursor(row, organizerId) {
  return btoa(JSON.stringify([1, row.createdAt, row.id, swapScope(organizerId)]))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
function decodeSwapCursor(value, organizerId) {
  if (value === undefined) return null;
  try {
    if (typeof value !== 'string' || value.length > 256 || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
    const decoded = JSON.parse(atob(value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - value.length % 4) % 4)));
    if (!Array.isArray(decoded) || decoded.length !== 4 || decoded[0] !== 1
      || !Number.isSafeInteger(decoded[1]) || decoded[1] < 0
      || typeof decoded[2] !== 'string' || !/^[a-f0-9]{24}$/.test(decoded[2])
      || decoded[3] !== swapScope(organizerId)) throw new Error();
    const before = { createdAt: decoded[1], id: decoded[2] };
    if (encodeSwapCursor(before, organizerId) !== value) throw new Error();
    return before;
  } catch { throw new ApiError('invalid_cursor', 'This swap-list cursor is invalid. Refresh the list to start again.'); }
}

function publicSwap(row, now) {
  let status;
  if (row.phase === 'finished') status = Number(row.presentationEndsAt) > now ? 'finishing' : 'complete';
  else if (row.paused) status = 'paused';
  else status = ({ lobby: 'waiting', playing: 'playing', final: 'final', chaos: 'chaos' })[row.phase] || 'waiting';
  return {
    id: row.id, title: row.title, organizerId: row.organizerId ?? null,
    createdAt: row.createdAt, expiresAt: row.expiresAt, phase: row.phase,
    paused: Boolean(row.paused), playerCount: row.playerCount, giftCount: row.giftCount,
    status, canExport: status === 'complete',
  };
}

async function route(request, { store, env, now, engineContext }) {
  const url = new URL(request.url);
  const pathname = url.pathname.replace(/\/$/, '');
  if (pathname === '/api/health' && request.method === 'GET') return json({ ok: true });
  if (!store) throw new ApiError('service_unavailable', 'Game storage is not configured yet.', 503);
  const ip = await digest(request.headers.get('cf-connecting-ip') || 'unavailable');

  const swapsEndpoint = /^\/api\/organizers\/swaps(?:\/([a-f0-9]{24})\/export)?$/.exec(pathname);
  if (swapsEndpoint) {
    if (request.method !== 'POST') throw new ApiError('method_not_allowed', 'Use a JSON POST request for swap administration.', 405);
    await limit(store, `organizer-admin:${ip}`, 600_000, 60, now);
    const body = await readJson(request);
    await requireMaster(env, body.masterCode);
    if (swapsEndpoint[1]) {
      const room = await store.getRoom(swapsEndpoint[1]);
      if (!room || room.expiresAt <= now) throw new ApiError('not_found', 'This party does not exist or has expired.', 404);
      return finishedResultsCsv(room, now);
    }
    const organizerId = body.organizerId;
    if (Object.hasOwn(body, 'organizerId') && organizerId !== null
      && (typeof organizerId !== 'string' || !/^[a-f0-9]{24}$/.test(organizerId))) {
      throw new ApiError('invalid_organizer', 'Choose a valid organizer group.');
    }
    const before = decodeSwapCursor(body.cursor, organizerId);
    const rows = await store.listSwapMetadata({ now, organizerId, before, limit: 51 });
    const page = rows.slice(0, 50);
    return json({ swaps: page.map(row => publicSwap(row, now)), nextCursor: rows.length > 50 ? encodeSwapCursor(page.at(-1), organizerId) : null });
  }

  const organizerEndpoint = /^\/api\/organizers\/(list|create|([a-f0-9]{24})\/revoke)$/.exec(pathname);
  if (organizerEndpoint) {
    if (request.method !== 'POST') throw new ApiError('method_not_allowed', 'Use a JSON POST request for organizer management.', 405);
    await limit(store, `organizer-admin:${ip}`, 600_000, 60, now);
    const body = await readJson(request);
    await requireMaster(env, body.masterCode);
    if (organizerEndpoint[1] === 'list') {
      return json({ organizers: (await store.listOrganizers()).map(publicOrganizer) });
    }
    if (organizerEndpoint[2]) {
      const organizer = await store.revokeOrganizer(organizerEndpoint[2], now);
      if (!organizer) throw new ApiError('organizer_not_found', 'This organizer code does not exist.', 404);
      return json({ organizer: publicOrganizer(organizer) });
    }
    const label = textField(body.label, 'Organizer label', 1, 80);
    if (/[\r\n\t]/.test(label)) throw new ApiError('invalid_input', 'Organizer labels must fit on one line.');
    if (typeof body.requestId !== 'string' || !/^[A-Za-z0-9_-]{8,96}$/.test(body.requestId)) {
      throw new ApiError('invalid_request_id', 'A unique request ID is required.');
    }
    let organizer = await store.getOrganizerByRequestId(body.requestId);
    if (!organizer) {
      await limit(store, 'organizer-create:global', DAY, 200, now);
      const proposed = { id: randomId(), label, requestId: body.requestId, createdAt: now, revokedAt: null };
      const code = await organizerCode(env.HOST_KEY, proposed);
      proposed.codeHash = await digest(code);
      if (await store.createOrganizer(proposed)) organizer = proposed;
      else organizer = await store.getOrganizerByRequestId(body.requestId);
      if (!organizer) {
        if ((await store.listOrganizers()).length >= 1000) throw new ApiError('organizer_limit', 'The site has reached its organizer-code limit.', 409);
        throw new ApiError('organizer_conflict', 'Please try creating this organizer code again.', 409);
      }
    }
    if (organizer.label !== label) throw new ApiError('request_conflict', 'This request ID was already used for another organizer label.', 409);
    if (organizer.revokedAt !== null) throw new ApiError('organizer_revoked', 'This organizer code was revoked. Create a new code with a new request.', 409);
    const code = await organizerCode(env.HOST_KEY, organizer);
    if (!equalHash(await digest(code), organizer.codeHash)) {
      throw new ApiError('organizer_code_unavailable', 'The master code changed since this code was created. Create a new code with a new request.', 409);
    }
    return json({ organizer: publicOrganizer(organizer), code }, 201);
  }

  if (pathname === '/api/rooms' && request.method === 'POST') {
    await limit(store, `create:${ip}`, 3_600_000, 20, now);
    if (!env.HOST_KEY) throw new ApiError('hosting_not_configured', 'The host access key has not been configured.', 503);
    const body = await readJson(request);
    const principal = await hostingPrincipal(store, env, body.hostKey);
    await limit(store, 'create:global', DAY, 200, now);
    const title = textField(body.title, 'Party name', 1, 80);
    const name = textField(body.name, 'Your name', 1, 32);
    const passphrase = textField(body.passphrase, 'Party passphrase', 8, 128, false);
    if (body.rules !== undefined && (body.rules === null || typeof body.rules !== 'object' || Array.isArray(body.rules))) {
      throw new ApiError('invalid_rules', 'Party rules must be an object.');
    }
    const salt = randomId(16);
    const passphraseRecord = { salt, iterations: PBKDF2_ITERATIONS, hash: await passwordHash(passphrase, salt) };
    const token = randomId(32);
    const playerId = randomId();
    const id = randomId();
    const room = {
      id, version: 0, createdAt: now, expiresAt: now + retentionMs(env), organizerId: principal.organizerId,
      game: createGame({ id, title, hostId: playerId, hostName: name, rules: body.rules }),
      auth: { passphrase: passphraseRecord, players: { [playerId]: await digest(token) } },
      requests: [],
    };
    await store.purgeExpired(now);
    if (!await store.createRoom(room, principal.organizerId)) {
      await requireActiveOrganizer(store, principal);
      throw new ApiError('conflict', 'Please try creating the party again.', 409);
    }
    await sweepExpiredPhotos(env.BUCKET, now);
    return json({ roomId: id, token, playerId, state: publicState(room, playerId, now) }, 201);
  }

  const match = /^\/api\/rooms\/([a-f0-9]{24})(?:\/(join|actions|export|recover-host|photos)(?:\/([a-f0-9]{64}))?)?$/.exec(pathname);
  if (!match) throw new ApiError('not_found', 'This endpoint does not exist.', 404);
  const [, roomId, resource, photoId] = match;
  if (photoId && resource !== 'photos') throw new ApiError('not_found', 'This endpoint does not exist.', 404);

  if (resource === 'recover-host' && request.method === 'POST') {
    // This route deliberately needs no existing browser session. Both organizer
    // credentials are required; the shared guest codeword alone grants no power.
    await limit(store, `host-recovery:${ip}`, 600_000, 20, now);
    if (!env.HOST_KEY) throw new ApiError('hosting_not_configured', 'The host access key has not been configured.', 503);
    const body = await readJson(request);
    const principal = await hostingPrincipal(store, env, body.hostKey, 'invalid_host_credentials');
    const passphrase = textField(body.passphrase, 'Party codeword', 8, 128, false);
    if (typeof body.requestId !== 'string' || !/^[A-Za-z0-9_-]{8,96}$/.test(body.requestId)) {
      throw new ApiError('invalid_request_id', 'A unique request ID is required.');
    }
    let room = await store.getRoom(roomId);
    if (!room || room.expiresAt <= now) throw new ApiError('not_found', 'This party does not exist or has expired.', 404);
    if (principal.organizerId && room.organizerId !== principal.organizerId) {
      throw new ApiError('invalid_host_credentials', 'This organizer code cannot recover this party.', 403);
    }
    const saved = room.auth.passphrase;
    if (!equalHash(await passwordHash(passphrase, saved.salt, saved.iterations), saved.hash)) {
      throw new ApiError('invalid_host_credentials', 'The host access key or party codeword is incorrect.', 403);
    }
    const playerId = room.game.hostId;
    // Domain separation keeps these tokens distinct from guest recovery tokens.
    // A lost response can be retried without persisting raw tokens or secrets.
    const token = await recoveryToken(body.hostKey, roomId, playerId, `host:${body.requestId}`);
    const tokenHash = await digest(token);
    const fingerprint = await digest(JSON.stringify({ type: 'recover-host', ...(principal.organizerId ? { organizerId: principal.organizerId } : {}) }));
    for (let attempt = 0; attempt < 5; attempt++) {
      if (!room || room.expiresAt <= now) throw new ApiError('not_found', 'This party does not exist or has expired.', 404);
      await requireActiveOrganizer(store, principal, 'invalid_host_credentials');
      if (principal.organizerId && room.organizerId !== principal.organizerId) {
        throw new ApiError('invalid_host_credentials', 'This organizer code cannot recover this party.', 403);
      }
      const prior = room.requests.find(entry => entry.id === body.requestId && entry.actorId === playerId);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new ApiError('request_conflict', 'This request ID was already used for another action.', 409);
        if (!equalHash(tokenHash, room.auth.players[playerId])) {
          throw new ApiError('recovery_superseded', 'Host access was recovered more recently. Start a new recovery to use this browser.', 409);
        }
        return json({ roomId, token, playerId, state: publicState(room, playerId, now) });
      }
      const updated = structuredClone(room);
      updated.auth.players[playerId] = tokenHash;
      updated.version++;
      updated.requests = [...room.requests, { id: body.requestId, actorId: playerId, fingerprint, type: 'recover-host' }].slice(-512);
      // Only the host credential changes. Preserve all gameplay and guest sessions,
      // retrying against the latest room if a guest acts during recovery.
      if (await store.saveRoom(updated, room.version, principal.organizerId)) return json({ roomId, token, playerId, state: publicState(updated, playerId, now) });
      room = await store.getRoom(roomId);
    }
    throw new ApiError('version_conflict', 'The party is busy. Please try recovering host access again.', 409);
  }

  if (resource === 'join' && request.method === 'POST') {
    await limit(store, `join:${ip}`, 60_000, 60, now);
    await limit(store, `join:room:${roomId}`, 600_000, 200, now);
    const body = await readJson(request);
    const name = textField(body.name, 'Your name', 1, 32);
    const passphrase = textField(body.passphrase, 'Party passphrase', 8, 128, false);
    let room = await store.getRoom(roomId);
    if (!room || room.expiresAt <= now) throw new ApiError('not_found', 'This party does not exist or has expired.', 404);
    const saved = room.auth.passphrase;
    if (!equalHash(await passwordHash(passphrase, saved.salt, saved.iterations), saved.hash)) {
      throw new ApiError('invalid_passphrase', 'The party passphrase is incorrect.', 401);
    }
    const token = randomId(32);
    const playerId = randomId();
    const tokenHash = await digest(token);
    // Join requests do not have a client revision. Retry only the CAS, preserving
    // all concurrent participants and rechecking lobby/name constraints each time.
    for (let attempt = 0; attempt < 5; attempt++) {
      if (room.expiresAt <= now) throw new ApiError('not_found', 'This party has expired.', 404);
      const updated = structuredClone(room);
      updated.game = applyAction(room.game, room.game.hostId, { type: 'join', playerId, name }, engineContext);
      updated.version++;
      updated.auth.players[playerId] = tokenHash;
      if (await store.saveRoom(updated, room.version)) return json({ roomId, token, playerId, state: publicState(updated, playerId, now) }, 201);
      room = await store.getRoom(roomId);
      if (!room) break;
    }
    throw new ApiError('version_conflict', 'Other players are joining. Please try again.', 409);
  }

  const room = await store.getRoom(roomId);
  if (!room || room.expiresAt <= now) throw new ApiError('not_found', 'This party does not exist or has expired.', 404);
  const auth = await authenticate(request, room, store, ip, now);

  if (resource === 'photos' && photoId && request.method === 'GET') {
    const photo = room.photos?.[photoId];
    if (!photo || !canReadPhoto(room, auth.playerId, photo)) throw new ApiError('photo_not_found', 'This photo is not available.', 404);
    if (!env.BUCKET) throw new ApiError('photos_unavailable', 'Photo storage is not configured yet.', 503);
    await limit(store, `photo-read:${roomId}:${auth.playerId}`, 60_000, 240, now);
    const object = await env.BUCKET.get(photo.key);
    if (!object?.body) throw new ApiError('photo_not_found', 'This photo is no longer available.', 404);
    const extension = photo.mime === 'image/jpeg' ? 'jpg' : photo.mime === 'image/webp' ? 'webp' : 'png';
    return new Response(object.body, { headers: {
      'Content-Type': photo.mime,
      'Content-Length': String(object.size ?? photo.size),
      'Content-Disposition': `inline; filename="gift-photo.${extension}"`,
      'Content-Security-Policy': "default-src 'none'; sandbox",
    } });
  }

  if (resource === 'photos' && !photoId && request.method === 'POST') {
    if (!env.BUCKET) throw new ApiError('photos_unavailable', 'Photo storage is not configured yet.', 503);
    if (room.game.phase !== 'lobby') throw new ApiError('photos_locked', 'Gift photos can only be changed before the party starts.', 409);
    await limit(store, `photo-upload:${roomId}:${auth.playerId}`, 60_000, 5, now);
    await limit(store, `photo-upload-day:${roomId}:${auth.playerId}`, DAY, 25, now);
    await limit(store, `photo-upload-room:${roomId}`, DAY, 200, now);
    await limit(store, 'photo-upload-global', DAY, 1000, now);
    // Authorization, phase, and rate checks intentionally precede body reading.
    const image = await readPhoto(request);
    const id = randomId(32);
    const key = `rooms/${roomId}/${id}`;
    const imageUrl = `${url.origin}/api/rooms/${roomId}/photos/${id}`;
    const tokenHash = await digest(auth.token);
    const assertCurrent = current => {
      if (!current || current.expiresAt <= now) throw new ApiError('not_found', 'This party does not exist or has expired.', 404);
      if (!equalHash(current.auth.players[auth.playerId], tokenHash) || !current.game.players.some(player => player.id === auth.playerId)) {
        throw new ApiError('unauthorized', 'Your player session changed. Reconnect before uploading a photo.', 401);
      }
      if (current.game.phase !== 'lobby') throw new ApiError('photos_locked', 'The party has started. Your new photo was not saved.', 409);
    };
    let current = await store.getRoom(roomId);
    assertCurrent(current);
    let wroteObject = false;
    let attemptedCommit = false;
    let committed = false;
    try {
      const object = await env.BUCKET.put(key, image.bytes, {
        onlyIf: new Headers({ 'If-None-Match': '*' }),
        httpMetadata: { contentType: image.mime, cacheControl: 'no-store, private' },
        customMetadata: { roomId, ownerId: auth.playerId, expiresAt: String(current.expiresAt) },
      });
      if (!object) throw new ApiError('photo_conflict', 'Please try uploading this photo again.', 409);
      wroteObject = true;
      for (let attempt = 0; attempt < 5; attempt++) {
        assertCurrent(current);
        const updated = structuredClone(current);
        updated.photos ||= {};
        updated.photos[id] = { id, key, url: imageUrl, ownerId: auth.playerId, mime: image.mime, size: image.size, width: image.width, height: image.height, createdAt: now };
        // Keep the saved gift image and only one pending replacement per player.
        const obsolete = prunePhotos(updated, { ownerId: auth.playerId, keepPendingId: id });
        if (Object.keys(updated.photos).length > 100) throw new ApiError('photo_limit', 'This party has reached its photo limit.', 409);
        updated.version++;
        attemptedCommit = true;
        if (await store.saveRoom(updated, current.version)) {
          committed = true;
          await bestEffortPhotoDelete(env.BUCKET, obsolete);
          return json({ imageUrl, state: publicState(updated, auth.playerId, now) }, 201);
        }
        current = await store.getRoom(roomId);
      }
      throw new ApiError('version_conflict', 'The party changed while uploading. Please try again.', 409);
    } catch (error) {
      if (wroteObject && !committed) {
        // An interrupted D1 response can leave the commit outcome uncertain.
        // Never remove a blob that a successfully committed room references.
        let safeToDelete = !attemptedCommit;
        if (attemptedCommit) {
          try { safeToDelete = !(await store.getRoom(roomId))?.photos?.[id]; }
          catch { safeToDelete = false; }
        }
        if (safeToDelete) await bestEffortPhotoDelete(env.BUCKET, [key]);
      }
      throw error;
    }
  }

  if (!resource && request.method === 'GET') return json({ state: publicState(room, auth.playerId, now) });

  if (resource === 'export' && request.method === 'GET') {
    if (auth.playerId !== room.game.hostId) throw new ApiError('forbidden', 'Only the host can export the results.', 403);
    return finishedResultsCsv(room, now);
  }

  if (resource === 'actions' && request.method === 'POST') {
    await limit(store, `action:${roomId}:${auth.playerId}`, 60_000, 120, now);
    const body = await readJson(request);
    if (typeof body.requestId !== 'string' || !/^[A-Za-z0-9_-]{8,96}$/.test(body.requestId)) {
      throw new ApiError('invalid_request_id', 'A unique request ID is required.');
    }
    if (!Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 0) {
      throw new ApiError('invalid_version', 'A valid game version is required.');
    }
    if (!Object.hasOwn(actionFields, body.type)) throw new ApiError('invalid_action', 'This game action is not supported.');
    const action = { type: body.type };
    for (const field of actionFields[body.type]) if (Object.hasOwn(body, field)) action[field] = body[field];
    const fingerprint = await digest(JSON.stringify(action));
    const prior = room.requests.find(entry => entry.id === body.requestId && entry.actorId === auth.playerId);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new ApiError('request_conflict', 'This request ID was already used for another action.', 409);
      if (prior.type === 'recover') {
        const token = await recoveryToken(auth.token, roomId, prior.playerId, body.requestId);
        if (!equalHash(await digest(token), room.auth.players[prior.playerId])) {
          throw new ApiError('recovery_superseded', 'A newer recovery link was issued for this player.', 409);
        }
        return json({ state: publicState(room, auth.playerId, now), recoveryToken: token, playerId: prior.playerId });
      }
      return json({ state: publicState(room, auth.playerId, now) });
    }
    if (body.expectedVersion !== room.version) throw new ApiError('version_conflict', 'The game has changed. Refreshing the board—please try your action again.', 409);

    const updated = structuredClone(room);
    let extra = {};
    let obsoletePhotos = [];
    if (action.type === 'recover') {
      if (auth.playerId !== room.game.hostId) throw new ApiError('forbidden', 'Only the host can recover a player session.', 403);
      if (action.playerId === room.game.hostId || !Object.hasOwn(room.auth.players, action.playerId)) {
        throw new ApiError('invalid_player', 'Choose a guest to issue a recovery link.');
      }
      const token = await recoveryToken(auth.token, roomId, action.playerId, body.requestId);
      updated.auth.players[action.playerId] = await digest(token);
      extra = { recoveryToken: token, playerId: action.playerId };
    } else {
      if (['open', 'steal', 'pass'].includes(action.type) && presentationActive(room.presentation, now)) {
        throw new ApiError('presentation_in_progress', 'Everyone is watching this move. The next turn starts when it finishes.', 409,
          { 'Retry-After': String(Math.ceil((room.presentation.endsAt - now) / 1000)) });
      }
      updated.game = applyAction(room.game, auth.playerId, action, engineContext);
      if (action.type === 'gift') {
        const gift = updated.game.gifts.find(gift => gift.submittedBy === auth.playerId);
        validateGiftPhoto(room, auth.playerId, gift.imageUrl);
        obsoletePhotos = prunePhotos(updated, { ownerId: auth.playerId });
      } else if (action.type === 'remove') obsoletePhotos = prunePhotos(updated, { ownerId: action.playerId });
      else if (['start', 'end'].includes(action.type)) obsoletePhotos = prunePhotos(updated, { all: true });
      if (['open', 'steal'].includes(action.type)) {
        updated.presentation = createPresentation(getPublicState(room.game, auth.playerId), getPublicState(updated.game, auth.playerId), now, body.requestId);
      } else if (['undo', 'end'].includes(action.type)) updated.presentation = null;
      if (action.type === 'remove') delete updated.auth.players[action.playerId];
    }
    updated.version++;
    updated.requests = [...room.requests, { id: body.requestId, actorId: auth.playerId, fingerprint, type: action.type, ...(action.type === 'recover' ? { playerId: action.playerId } : {}) }].slice(-512);
    if (!await store.saveRoom(updated, room.version)) {
      const latest = await store.getRoom(roomId);
      const accepted = latest?.requests.find(entry => entry.id === body.requestId && entry.actorId === auth.playerId);
      // Concurrent retries of the same command return the committed state.
      if (accepted?.fingerprint === fingerprint) {
        if (action.type === 'recover' && !equalHash(await digest(extra.recoveryToken), latest.auth.players[action.playerId])) {
          throw new ApiError('recovery_superseded', 'A newer recovery link was issued for this player.', 409);
        }
        return json({ state: publicState(latest, auth.playerId, now), ...extra });
      }
      throw new ApiError('version_conflict', 'Someone else acted first. Refreshing the board—please try again.', 409);
    }
    await bestEffortPhotoDelete(env.BUCKET, obsoletePhotos);
    return json({ state: publicState(updated, auth.playerId, now), ...extra });
  }

  throw new ApiError('method_not_allowed', 'This request method is not supported.', 405);
}

/** Shared Worker and local HTTP entry point. Does not serve static assets. */
export async function handleApi(request, { store, env = {}, now = Date.now(), engineContext = {} } = {}) {
  const receivedAt = Date.now();
  if (!new URL(request.url).pathname.startsWith('/api/')) return null;
  let origin = null;
  let response;
  try {
    origin = corsOrigin(request, env);
    if (request.method === 'OPTIONS') response = new Response(null, { status: 204 });
    else response = await route(request, { store, env, now, engineContext });
  } catch (error) {
    if (error instanceof ApiError || error instanceof GameError || error instanceof PhotoError) {
      response = json({ error: { code: error.code, message: error.message } }, error.status || 400, error.headers);
    } else {
      // Avoid logging request bodies, bearer tokens, game state, or gift contents.
      console.error('Game service error:', error?.name || 'Error');
      response = json({ error: { code: 'internal_error', message: 'The game service could not complete that request. Please try again.' } }, 500);
    }
  }
  response.headers.set('Cache-Control', 'no-store, private');
  response.headers.set('X-Server-Received', String(now));
  response.headers.set('X-Server-Time', String(now + Math.max(0, Date.now() - receivedAt)));
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('Referrer-Policy', 'no-referrer');
  response.headers.set('Vary', 'Origin');
  if (origin) {
    response.headers.set('Access-Control-Allow-Origin', origin);
    response.headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    response.headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    response.headers.set('Access-Control-Expose-Headers', 'Content-Disposition, Retry-After, X-Server-Received, X-Server-Time');
    response.headers.set('Access-Control-Max-Age', '600');
  }
  return response;
}
