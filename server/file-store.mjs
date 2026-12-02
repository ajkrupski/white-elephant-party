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
      if (saved.schemaVersion !== 1 || !Array.isArray(saved.rooms) || !Array.isArray(saved.limits)
        || (saved.organizers !== undefined && !Array.isArray(saved.organizers))) {
        throw new Error('Local database format is unsupported. Preserve the file before migrating it.');
      }
      store.rooms = new Map(saved.rooms);
      store.limits = new Map(saved.limits);
      store.organizers = new Map(saved.organizers || []);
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
      const previousOrganizers = new Map(this.organizers);
      try { return await operation(); }
      catch (error) {
        this.rooms = previousRooms;
        this.limits = previousLimits;
        this.organizers = previousOrganizers;
        throw error;
      }
    });
    this.queue = pending.catch(() => {});
    return pending;
  }

  async flush() {
    await mkdir(dirname(this.path), { recursive: true });
    const temp = `${this.path}.tmp`;
    await writeFile(temp, JSON.stringify({ schemaVersion: 1, rooms: [...this.rooms], limits: [...this.limits], organizers: [...this.organizers] }), { mode: 0o600 });
    await rename(temp, this.path);
  }

  async getRoom(id) { await this.queue; return super.getRoom(id); }

  async createRoom(room, organizerId = null) {
    return this.locked(async () => {
      const result = await super.createRoom(room, organizerId);
      if (result) await this.flush();
      return result;
    });
  }

  async saveRoom(room, expectedVersion, organizerId = null) {
    return this.locked(async () => {
      const result = await super.saveRoom(room, expectedVersion, organizerId);
      if (result) await this.flush();
      return result;
    });
  }

  async getOrganizer(id) { await this.queue; return super.getOrganizer(id); }
  async getOrganizerByRequestId(id) { await this.queue; return super.getOrganizerByRequestId(id); }
  async getOrganizerByCodeHash(hash) { await this.queue; return super.getOrganizerByCodeHash(hash); }
  async listOrganizers() { await this.queue; return super.listOrganizers(); }
  async listSwapMetadata(options) { await this.queue; return super.listSwapMetadata(options); }
  async createOrganizer(organizer) {
    return this.locked(async () => {
      const result = await super.createOrganizer(organizer);
      if (result) await this.flush();
      return result;
    });
  }
  async revokeOrganizer(id, now) {
    return this.locked(async () => {
      const result = await super.revokeOrganizer(id, now);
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
