import { getPublicState } from '../shared/game.mjs';

export const PHOTO_LIMIT = 1024 * 1024;
const MAX_DIMENSION = 4096;
const MAX_PIXELS = 16_777_216;
const PHOTO_PATH = /^\/api\/rooms\/([a-f0-9]{24})\/photos\/([a-f0-9]{64})$/;

export class PhotoError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

function invalidPhoto() { throw new PhotoError('invalid_photo', 'Choose a valid JPEG, PNG, or WebP photo.'); }
function geometry(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1
    || width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_PIXELS) {
    throw new PhotoError('photo_dimensions', 'Resize the photo to no more than 4096 pixels on either side.');
  }
  return { width, height };
}
function ascii(bytes, offset, length) { return String.fromCharCode(...bytes.subarray(offset, offset + length)); }

function pngGeometry(bytes) {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 57 || !signature.every((byte, i) => bytes[i] === byte)) invalidPhoto();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let dimensions;
  let data = false;
  let ended = false;
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = ascii(bytes, offset + 4, 4);
    if (length > bytes.length - offset - 12) invalidPhoto();
    if (offset === 8 && (type !== 'IHDR' || length !== 13)) invalidPhoto();
    if (type === 'IHDR') {
      if (dimensions || length !== 13) invalidPhoto();
      dimensions = geometry(view.getUint32(offset + 8), view.getUint32(offset + 12));
      if (![1, 2, 4, 8, 16].includes(bytes[offset + 16]) || ![0, 2, 3, 4, 6].includes(bytes[offset + 17])
        || bytes[offset + 18] !== 0 || bytes[offset + 19] !== 0 || bytes[offset + 20] > 1) invalidPhoto();
    }
    if (type === 'acTL') throw new PhotoError('animated_photo', 'Use a still photo rather than an animated image.');
    if (type === 'IDAT' && length > 0) data = true;
    offset += length + 12;
    if (type === 'IEND') {
      if (length !== 0 || offset !== bytes.length) invalidPhoto();
      ended = true;
      break;
    }
  }
  if (!dimensions || !data || !ended) invalidPhoto();
  return dimensions;
}

function jpegGeometry(bytes) {
  if (bytes.length < 20 || bytes[0] !== 255 || bytes[1] !== 216 || bytes.at(-2) !== 255 || bytes.at(-1) !== 217) invalidPhoto();
  let offset = 2;
  let dimensions;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset++] !== 255) invalidPhoto();
    while (bytes[offset] === 255) offset++;
    const marker = bytes[offset++];
    if (marker === 0 || marker === 216 || marker === 217) invalidPhoto();
    if (marker === 1 || (marker >= 208 && marker <= 215)) continue;
    if (offset + 2 > bytes.length) invalidPhoto();
    const length = (bytes[offset] << 8) | bytes[offset + 1];
    if (length < 2 || offset + length > bytes.length) invalidPhoto();
    if ([192, 193, 194].includes(marker)) {
      if (length < 8 || bytes[offset + 2] !== 8) invalidPhoto();
      dimensions = geometry((bytes[offset + 5] << 8) | bytes[offset + 6], (bytes[offset + 3] << 8) | bytes[offset + 4]);
    }
    if (marker === 218) {
      if (!dimensions || offset + length >= bytes.length - 2) invalidPhoto();
      return dimensions;
    }
    offset += length;
  }
  invalidPhoto();
}

function webpGeometry(bytes) {
  if (bytes.length < 26 || ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WEBP') invalidPhoto();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(4, true) + 8 !== bytes.length) invalidPhoto();
  let offset = 12;
  let dimensions;
  let canvas;
  while (offset + 8 <= bytes.length) {
    const type = ascii(bytes, offset, 4);
    const length = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (length > bytes.length - start) invalidPhoto();
    if (type === 'ANIM' || type === 'ANMF') throw new PhotoError('animated_photo', 'Use a still photo rather than an animated image.');
    if (type === 'VP8X') {
      if (length !== 10 || canvas || (bytes[start] & 2)) invalidPhoto();
      canvas = geometry(1 + bytes[start + 4] + (bytes[start + 5] << 8) + (bytes[start + 6] << 16), 1 + bytes[start + 7] + (bytes[start + 8] << 8) + (bytes[start + 9] << 16));
    } else if (type === 'VP8 ') {
      if (dimensions || length < 10 || (bytes[start] & 1) || ascii(bytes, start + 3, 3) !== '\x9d\x01\x2a') invalidPhoto();
      dimensions = geometry(view.getUint16(start + 6, true) & 0x3fff, view.getUint16(start + 8, true) & 0x3fff);
    } else if (type === 'VP8L') {
      if (dimensions || length < 5 || bytes[start] !== 47 || (bytes[start + 4] >> 5) !== 0) invalidPhoto();
      dimensions = geometry(1 + bytes[start + 1] + ((bytes[start + 2] & 63) << 8), 1 + (bytes[start + 2] >> 6) + (bytes[start + 3] << 2) + ((bytes[start + 4] & 15) << 10));
    }
    offset = start + length + (length & 1);
  }
  if (offset !== bytes.length || !dimensions || (canvas && (canvas.width !== dimensions.width || canvas.height !== dimensions.height))) invalidPhoto();
  return dimensions;
}

/** Bounded buffering happens only after room membership and lobby checks. */
export async function readPhoto(request) {
  const mime = (request.headers.get('Content-Type') || '').split(';', 1)[0].trim().toLowerCase();
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) throw new PhotoError('unsupported_photo_type', 'Choose a JPEG, PNG, or WebP photo.', 415);
  const size = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(size) && size > PHOTO_LIMIT) throw new PhotoError('photo_too_large', 'This photo must be 1 MiB or smaller after resizing.', 413);
  if (!request.body) invalidPhoto();
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > PHOTO_LIMIT) {
        await reader.cancel();
        throw new PhotoError('photo_too_large', 'This photo must be 1 MiB or smaller after resizing.', 413);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const dimensions = mime === 'image/png' ? pngGeometry(bytes) : mime === 'image/jpeg' ? jpegGeometry(bytes) : webpGeometry(bytes);
  return { bytes, mime, size: total, ...dimensions };
}

/** Recognize our protected image routes even if an attacker changes the origin. */
export function managedPhotoUrl(value) {
  if (typeof value !== 'string' || !value) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  const match = PHOTO_PATH.exec(url.pathname);
  if (!match) {
    if (url.pathname.startsWith('/api/rooms/') && url.pathname.includes('/photos')) throw new PhotoError('invalid_photo_url', 'Choose a photo uploaded for your gift.');
    return null;
  }
  if (url.search || url.hash || url.username || url.password || !['http:', 'https:'].includes(url.protocol)) throw new PhotoError('invalid_photo_url', 'Choose a photo uploaded for your gift.');
  return { roomId: match[1], photoId: match[2], url: url.href };
}

export function validateGiftPhoto(room, actorId, imageUrl) {
  const reference = managedPhotoUrl(imageUrl);
  if (!reference) return;
  const photo = room.photos?.[reference.photoId];
  if (reference.roomId !== room.id || !photo || photo.ownerId !== actorId || photo.url !== reference.url) {
    throw new PhotoError('photo_not_owned', 'Use a photo you uploaded for your own gift in this party.', 403);
  }
}

export function canReadPhoto(room, viewerId, photo) {
  if (photo.ownerId === viewerId) return true;
  // The engine marks an accepted open as revealed before its presentation lead.
  // That permits authenticated preloading for the synchronized reveal; undo
  // retains previously revealed IDs. Wrapped gifts stay absent from this view.
  return getPublicState(room.game, viewerId).gifts.some(gift => gift.imageUrl === photo.url);
}

/** Prune metadata inside the same CAS as the gift/action. Delete blobs afterward. */
export function prunePhotos(room, { ownerId, keepPendingId, all = false } = {}) {
  const removed = [];
  const linked = new Set(room.game.gifts.map(gift => gift.imageUrl).filter(Boolean));
  for (const [id, photo] of Object.entries(room.photos || {})) {
    if (!all && photo.ownerId !== ownerId) continue;
    if (linked.has(photo.url) || id === keepPendingId) continue;
    removed.push(photo.key);
    delete room.photos[id];
  }
  return removed;
}

export async function deletePhotoObjects(bucket, keys) {
  if (!bucket || !keys.length) return;
  for (let i = 0; i < keys.length; i += 100) await bucket.delete(keys.slice(i, i + 100));
}

/** Cleanup failures cannot turn a committed game action into an apparent failure. */
export async function bestEffortPhotoDelete(bucket, keys) {
  try { await deletePhotoObjects(bucket, keys); }
  catch { console.error('Photo cleanup deferred until expiry sweep.'); }
}

/** Bounded cleanup also catches blobs orphaned by an interrupted Worker. */
export async function sweepExpiredPhotos(bucket, now) {
  if (!bucket?.list) return;
  try {
    let cursor;
    for (let page = 0; page < 10; page++) {
      const result = await bucket.list({ prefix: 'rooms/', limit: 1000, include: ['customMetadata'], ...(cursor ? { cursor } : {}) });
      const expired = result.objects.filter(object => Number(object.customMetadata?.expiresAt) > 0 && Number(object.customMetadata.expiresAt) <= now).map(object => object.key);
      await deletePhotoObjects(bucket, expired);
      if (!result.truncated) break;
      cursor = result.cursor;
      if (!cursor) break;
    }
  } catch { console.error('Expired photo cleanup deferred.'); }
}
