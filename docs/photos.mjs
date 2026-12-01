/** Browser-side normalization for private gift photos. No files are uploaded here. */
export const PHOTO_LIMITS = Object.freeze({
  maxInputBytes: 20 * 1024 * 1024,
  maxOutputBytes: 1024 * 1024,
  maxEdge: 1600,
  maxPixels: 60_000_000,
});

export class PhotoError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PhotoError';
    this.code = code;
  }
}

function checkDimensions(width, height) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw new PhotoError('PHOTO_DIMENSIONS', 'This photo has invalid dimensions. Export it as a JPEG and try again.');
  }
  if (width * height > PHOTO_LIMITS.maxPixels) {
    throw new PhotoError('PHOTO_DIMENSIONS', 'This photo is larger than 60 megapixels. Resize it before adding it to your gift.');
  }
}

/** Fit inside 1600 × 1600 without enlarging, cropping, or changing the aspect ratio. */
export function calculatePhotoSize(width, height) {
  checkDimensions(width, height);
  const ratio = Math.min(1, PHOTO_LIMITS.maxEdge / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * ratio)), height: Math.max(1, Math.round(height * ratio)) };
}

const ascii = (bytes, offset, length) => String.fromCharCode(...bytes.subarray(offset, offset + length));
const u16be = (bytes, offset) => bytes[offset] * 256 + bytes[offset + 1];
const u16le = (bytes, offset) => bytes[offset] + bytes[offset + 1] * 256;
const u24le = (bytes, offset) => bytes[offset] + bytes[offset + 1] * 256 + bytes[offset + 2] * 65536;
const u32le = (bytes, offset) => u16le(bytes, offset) + u16le(bytes, offset + 2) * 65536;
const u32be = (bytes, offset) => u16be(bytes, offset) * 65536 + u16be(bytes, offset + 2);

function photoFormat(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.length >= 8 && bytes[0] === 137 && ascii(bytes, 1, 7) === 'PNG\r\n\x1a\n') return 'png';
  if (['GIF87a', 'GIF89a'].includes(ascii(bytes, 0, 6))) return 'gif';
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return 'webp';
  if (bytes.length >= 16 && ascii(bytes, 4, 4) === 'ftyp') {
    const boxLength = Math.min(u32be(bytes, 0), bytes.length, 256);
    const brands = [ascii(bytes, 8, 4)];
    for (let offset = 16; offset + 4 <= boxLength; offset += 4) brands.push(ascii(bytes, offset, 4));
    if (!brands.some(brand => ['avif', 'avis'].includes(brand)) && brands.some(brand => ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1'].includes(brand))) return 'heic';
  }
  throw new PhotoError('UNSUPPORTED_PHOTO', 'Choose a JPEG, PNG, WebP, or GIF photo. SVG files and other file types aren’t supported.');
}

// Check common raster headers before allocating a decoded bitmap. The decoded
// dimensions are checked again because browser decoding is the final authority.
function headerDimensions(bytes, format) {
  if (format === 'png' && bytes.length >= 24 && ascii(bytes, 12, 4) === 'IHDR') {
    return { width: u32be(bytes, 16), height: u32be(bytes, 20) };
  }
  if (format === 'gif' && bytes.length >= 10) return { width: u16le(bytes, 6), height: u16le(bytes, 8) };
  if (format === 'jpeg') {
    let offset = 2;
    const frameMarkers = [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf];
    while (offset + 3 < bytes.length && bytes[offset] === 0xff) {
      while (bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++];
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      const length = u16be(bytes, offset);
      if (length < 2 || offset + length > bytes.length) break;
      if (frameMarkers.includes(marker) && length >= 7) return { width: u16be(bytes, offset + 5), height: u16be(bytes, offset + 3) };
      offset += length;
    }
  }
  if (format === 'webp') {
    for (let offset = 12; offset + 8 <= bytes.length;) {
      const chunk = ascii(bytes, offset, 4);
      const length = u32le(bytes, offset + 4);
      const start = offset + 8;
      if (start + length > bytes.length) break;
      if (chunk === 'VP8X' && length >= 10) return { width: u24le(bytes, start + 4) + 1, height: u24le(bytes, start + 7) + 1 };
      if (chunk === 'VP8L' && length >= 5 && bytes[start] === 0x2f) return {
        width: (u16le(bytes, start + 1) & 0x3fff) + 1,
        height: (((bytes[start + 2] >> 6) | (bytes[start + 3] << 2) | (bytes[start + 4] << 10)) & 0x3fff) + 1,
      };
      if (chunk === 'VP8 ' && length >= 10 && bytes[start + 3] === 0x9d && bytes[start + 4] === 0x01 && bytes[start + 5] === 0x2a) return {
        width: u16le(bytes, start + 6) & 0x3fff,
        height: u16le(bytes, start + 8) & 0x3fff,
      };
      offset = start + length + (length % 2);
    }
  }
  return null;
}

async function decodePhoto(file, format) {
  if (typeof globalThis.createImageBitmap === 'function') {
    try {
      // Modern browser decoding applies the photo's EXIF orientation here.
      const image = await globalThis.createImageBitmap(file, { imageOrientation: 'from-image' });
      return { image, width: image.width, height: image.height, release: () => image.close?.() };
    } catch { /* Some browsers decode more formats through an image element. */ }
  }
  if (typeof globalThis.Image === 'function' && typeof globalThis.URL?.createObjectURL === 'function') {
    let image;
    let url;
    try {
      image = new Image();
      url = URL.createObjectURL(file);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { image.onload = image.onerror = null; reject(new Error('Photo decoding timed out')); }, 20_000);
        image.onload = () => { clearTimeout(timer); image.onload = image.onerror = null; resolve(); };
        image.onerror = () => { clearTimeout(timer); image.onload = image.onerror = null; reject(new Error('Photo decoding failed')); };
        image.decoding = 'async';
        image.src = url;
      });
      return { image, width: image.naturalWidth, height: image.naturalHeight, release: () => { URL.revokeObjectURL(url); image.src = ''; } };
    } catch {
      if (url) URL.revokeObjectURL(url);
      if (image) image.src = '';
    }
  }
  if (format === 'heic') throw new PhotoError('HEIC_UNSUPPORTED', 'This browser can’t open this HEIC photo. Export or save it as a JPEG in your Photos app, then choose the JPEG.');
  throw new PhotoError('PHOTO_DECODE', 'This photo couldn’t be opened. Try another photo, or export it as a JPEG first.');
}

function encodeJpeg(canvas, quality) {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob(blob => {
        if (!blob || !blob.size || blob.type !== 'image/jpeg') {
          reject(new PhotoError('PHOTO_ENCODE', 'Your browser couldn’t save this photo as a JPEG. Try a smaller photo or another browser.'));
        } else resolve(blob);
      }, 'image/jpeg', quality);
    } catch {
      reject(new PhotoError('PHOTO_ENCODE', 'Your browser couldn’t prepare this photo. Try a smaller photo or another browser.'));
    }
  });
}

/**
 * Normalize a selected File to a fresh JPEG Blob of at most 1 MiB. Browser
 * decoding honors orientation; re-encoding discards the source metadata and
 * animation. Transparent pixels are flattened onto white. No source bytes are
 * included in the result and no network request is made.
 */
export async function preparePhoto(file) {
  if (!file || typeof file.arrayBuffer !== 'function' || !Number.isFinite(file.size) || file.size <= 0) {
    throw new PhotoError('INVALID_PHOTO', 'Choose a photo that contains an image. Empty files can’t be added.');
  }
  if (file.size > PHOTO_LIMITS.maxInputBytes) throw new PhotoError('INPUT_TOO_LARGE', 'Choose a photo of 20 MiB or smaller, or resize this one first.');
  if (/svg/i.test(file.type || '') || /\.svgz?$/i.test(file.name || '')) throw new PhotoError('UNSUPPORTED_PHOTO', 'SVG files aren’t supported. Choose a JPEG, PNG, WebP, or GIF photo instead.');
  let bytes;
  try { bytes = new Uint8Array(await file.arrayBuffer()); }
  catch { throw new PhotoError('INVALID_PHOTO', 'This photo couldn’t be read. Choose it again, or try another file.'); }
  if (bytes.byteLength > PHOTO_LIMITS.maxInputBytes) throw new PhotoError('INPUT_TOO_LARGE', 'Choose a photo of 20 MiB or smaller, or resize this one first.');
  const format = photoFormat(bytes);
  const dimensions = headerDimensions(bytes, format);
  if (dimensions) checkDimensions(dimensions.width, dimensions.height);
  const decoded = await decodePhoto(file, format);
  let canvas;
  try {
    const size = calculatePhotoSize(decoded.width, decoded.height);
    if (typeof globalThis.document?.createElement !== 'function') throw new PhotoError('PHOTO_UNAVAILABLE', 'Photo uploads need a browser with image editing support. Try an up-to-date browser.');
    canvas = document.createElement('canvas');
    if (typeof canvas.toBlob !== 'function') throw new PhotoError('PHOTO_UNAVAILABLE', 'Photo uploads need a browser with JPEG support. Try an up-to-date browser.');
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new PhotoError('PHOTO_UNAVAILABLE', 'Your browser couldn’t prepare a photo. Close a few tabs and try again.');
    // Try quality before further shrinking; every returned image satisfies the
    // output cap even for noisy or unusually hard-to-compress photos.
    for (let step = 0; step < 4; step++) {
      const scale = 0.8 ** step;
      canvas.width = Math.max(1, Math.round(size.width * scale));
      canvas.height = Math.max(1, Math.round(size.height * scale));
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = 'high';
      context.drawImage(decoded.image, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.88, 0.72, 0.56]) {
        const blob = await encodeJpeg(canvas, quality);
        if (blob.size <= PHOTO_LIMITS.maxOutputBytes) return blob;
      }
    }
    throw new PhotoError('OUTPUT_TOO_LARGE', 'This photo is still too large after resizing. Crop it or choose a simpler photo.');
  } catch (error) {
    if (error instanceof PhotoError) throw error;
    throw new PhotoError('PHOTO_ENCODE', 'Your browser couldn’t prepare this photo. Try a smaller photo or another browser.');
  } finally {
    decoded.release();
    if (canvas) { canvas.width = 1; canvas.height = 1; }
  }
}
