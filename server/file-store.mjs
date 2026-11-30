import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { MemoryStore } from './store.mjs';

/** Local single-process development store. Serializes and atomically replaces its JSON file. */
export class FileStore extends MemoryStore {
  constructor(path) {
    super();
    this.path = path;
    this.queue = Promise.resolve();
  }

  static async open(path) {
    const store = new FileStore(path);
    try {
      const saved = JSON.parse(await readFile(path, 'utf8'));
      if (saved.schemaVersion !== 1 || !Array.isArray(saved.rooms) || !Array.isArray(saved.limits)) {
        throw new Error('Local database format is unsupported. Preserve the file before migrating it.');
      }
      store.rooms = new Map(saved.rooms);
      store.limits = new Map(saved.limits);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return store;
  }

  async locked(operation) {
    const pending = this.queue.then(async () => {
      // MemoryStore replaces records instead of mutating them, so copying the
      // maps preserves the previous committed state if the disk write fails.
      const previousRooms = new Map(this.rooms);
      const previousLimits = new Map(this.limits);
      try { return await operation(); }
      catch (error) {
        this.rooms = previousRooms;
        this.limits = previousLimits;
        throw error;
      }
    });
    this.queue = pending.catch(() => {});
    return pending;
  }

  async flush() {
    await mkdir(dirname(this.path), { recursive: true });
    const temp = `${this.path}.tmp`;
    await writeFile(temp, JSON.stringify({ schemaVersion: 1, rooms: [...this.rooms], limits: [...this.limits] }), { mode: 0o600 });
    await rename(temp, this.path);
  }

  async getRoom(id) { await this.queue; return super.getRoom(id); }

  async createRoom(room) {
    return this.locked(async () => {
      const result = await super.createRoom(room);
      if (result) await this.flush();
      return result;
    });
  }

  async saveRoom(room, expectedVersion) {
    return this.locked(async () => {
      const result = await super.saveRoom(room, expectedVersion);
      if (result) await this.flush();
      return result;
    });
  }

  async consumeLimit(...args) {
    return this.locked(async () => {
      const result = await super.consumeLimit(...args);
      await this.flush();
      return result;
    });
  }

  async purgeExpired(now) {
    return this.locked(async () => { await super.purgeExpired(now); await this.flush(); });
  }
}
