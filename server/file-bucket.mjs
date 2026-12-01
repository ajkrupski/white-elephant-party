import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';

/** Local immutable photo files; path validation is independent of HTTP routing. */
export class FileBucket {
  constructor(root) { this.root = resolve(root); }
  path(key) {
    if (!/^rooms\/[a-f0-9]{24}\/[a-f0-9]{64}$/.test(key)) throw new Error('Invalid photo storage key.');
    const path = resolve(this.root, key);
    if (!path.startsWith(this.root + sep)) throw new Error('Photo path escaped its storage directory.');
    return path;
  }
  async put(key, value, options = {}) {
    const path = this.path(key);
    const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
    await mkdir(dirname(path), { recursive: true });
    try { await writeFile(`${path}.bin`, bytes, { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code === 'EEXIST') return null; throw error; }
    const object = { key, size: bytes.length, httpMetadata: options.httpMetadata || {}, customMetadata: options.customMetadata || {} };
    try { await writeFile(`${path}.json`, JSON.stringify(object), { flag: 'wx', mode: 0o600 }); }
    catch (error) { await this.delete(key); throw error; }
    return object;
  }
  async get(key) {
    const path = this.path(key);
    try {
      const object = JSON.parse(await readFile(`${path}.json`, 'utf8'));
      return { ...object, body: new Uint8Array(await readFile(`${path}.bin`)) };
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  async delete(keys) {
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      const path = this.path(key);
      for (const extension of ['bin', 'json']) {
        try { await unlink(`${path}.${extension}`); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    }
  }
  async list({ prefix = '', cursor = '', limit = 1000 } = {}) {
    let rooms;
    try { rooms = await readdir(resolve(this.root, 'rooms')); }
    catch (error) { if (error.code === 'ENOENT') return { objects: [], truncated: false }; throw error; }
    const keys = [];
    for (const room of rooms.filter(value => /^[a-f0-9]{24}$/.test(value))) {
      const files = await readdir(resolve(this.root, 'rooms', room));
      for (const file of files) if (/^[a-f0-9]{64}\.json$/.test(file)) {
        const key = `rooms/${room}/${file.slice(0, -5)}`;
        if (key.startsWith(prefix) && key > cursor) keys.push(key);
      }
    }
    keys.sort();
    const selected = keys.slice(0, limit);
    const objects = [];
    for (const key of selected) {
      try { objects.push(JSON.parse(await readFile(`${this.path(key)}.json`, 'utf8'))); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return { objects, truncated: keys.length > limit, cursor: keys.length > limit ? selected.at(-1) : undefined };
  }
}
