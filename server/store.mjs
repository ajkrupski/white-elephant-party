/** Persistent production store. Every room mutation uses a compare-and-swap. */
export class D1Store {
  constructor(db) {
    if (!db) throw new Error('The DB binding is not configured.');
    this.db = db;
  }

  async getRoom(id) {
    const row = await this.db.prepare('SELECT payload FROM rooms WHERE id = ?').bind(id).first();
    return row ? JSON.parse(row.payload) : null;
  }

  async createRoom(room) {
    const result = await this.db.prepare(
      'INSERT OR IGNORE INTO rooms (id, version, payload, expires_at, updated_at) VALUES (?, ?, ?, ?, ?)'
    ).bind(room.id, room.version, JSON.stringify(room), room.expiresAt, room.createdAt).run();
    return result.meta.changes === 1;
  }

  async saveRoom(room, expectedVersion) {
    const result = await this.db.prepare(
      'UPDATE rooms SET version = ?, payload = ?, expires_at = ?, updated_at = ? WHERE id = ? AND version = ?'
    ).bind(room.version, JSON.stringify(room), room.expiresAt, Date.now(), room.id, expectedVersion).run();
    return result.meta.changes === 1;
  }

  async consumeLimit(key, windowMs, limit, now) {
    const bucket = Math.floor(now / windowMs);
    const expiresAt = (bucket + 1) * windowMs;
    const row = await this.db.prepare(
      'INSERT INTO rate_limits (key, count, expires_at) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET count = count + 1 RETURNING count'
    ).bind(`${key}:${bucket}`, expiresAt).first();
    return { allowed: row.count <= limit, retryAfter: Math.max(1, Math.ceil((expiresAt - now) / 1000)) };
  }

  async purgeExpired(now) {
    await this.db.batch([
      this.db.prepare('DELETE FROM rooms WHERE expires_at < ?').bind(now),
      this.db.prepare('DELETE FROM rate_limits WHERE expires_at < ?').bind(now),
    ]);
  }
}

/** In-memory implementation used by integration tests. */
export class MemoryStore {
  constructor() {
    this.rooms = new Map();
    this.limits = new Map();
  }

  async getRoom(id) { return structuredClone(this.rooms.get(id) ?? null); }

  async createRoom(room) {
    if (this.rooms.has(room.id)) return false;
    this.rooms.set(room.id, structuredClone(room));
    return true;
  }

  async saveRoom(room, expectedVersion) {
    if (this.rooms.get(room.id)?.version !== expectedVersion) return false;
    this.rooms.set(room.id, structuredClone(room));
    return true;
  }

  async consumeLimit(key, windowMs, limit, now) {
    const bucket = Math.floor(now / windowMs);
    const expiresAt = (bucket + 1) * windowMs;
    const fullKey = `${key}:${bucket}`;
    const count = (this.limits.get(fullKey)?.count ?? 0) + 1;
    this.limits.set(fullKey, { count, expiresAt });
    return { allowed: count <= limit, retryAfter: Math.max(1, Math.ceil((expiresAt - now) / 1000)) };
  }

  async purgeExpired(now) {
    for (const [id, room] of this.rooms) if (room.expiresAt < now) this.rooms.delete(id);
    for (const [key, row] of this.limits) if (row.expiresAt < now) this.limits.delete(key);
  }
}
