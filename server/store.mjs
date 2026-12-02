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

  async createRoom(room, organizerId = null) {
    const values = [room.id, room.version, JSON.stringify(room), room.expiresAt, room.createdAt];
    const sql = organizerId
      ? 'INSERT OR IGNORE INTO rooms (id, version, payload, expires_at, updated_at) SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM organizers WHERE id = ? AND revoked_at IS NULL)'
      : 'INSERT OR IGNORE INTO rooms (id, version, payload, expires_at, updated_at) VALUES (?, ?, ?, ?, ?)';
    if (organizerId) values.push(organizerId);
    const result = await this.db.prepare(sql).bind(...values).run();
    return result.meta.changes === 1;
  }

  async saveRoom(room, expectedVersion, organizerId = null) {
    const values = [room.version, JSON.stringify(room), room.expiresAt, Date.now(), room.id, expectedVersion];
    let sql = 'UPDATE rooms SET version = ?, payload = ?, expires_at = ?, updated_at = ? WHERE id = ? AND version = ?';
    if (organizerId) {
      sql += " AND json_extract(payload, '$.organizerId') = ? AND EXISTS (SELECT 1 FROM organizers WHERE id = ? AND revoked_at IS NULL)";
      values.push(organizerId, organizerId);
    }
    const result = await this.db.prepare(sql).bind(...values).run();
    return result.meta.changes === 1;
  }

  async getOrganizer(id) {
    return this.db.prepare('SELECT id, label, code_hash AS codeHash, request_id AS requestId, created_at AS createdAt, revoked_at AS revokedAt FROM organizers WHERE id = ?').bind(id).first();
  }

  async getOrganizerByRequestId(requestId) {
    return this.db.prepare('SELECT id, label, code_hash AS codeHash, request_id AS requestId, created_at AS createdAt, revoked_at AS revokedAt FROM organizers WHERE request_id = ?').bind(requestId).first();
  }

  async getOrganizerByCodeHash(hash) {
    return this.db.prepare('SELECT id, label, code_hash AS codeHash, request_id AS requestId, created_at AS createdAt, revoked_at AS revokedAt FROM organizers WHERE code_hash = ?').bind(hash).first();
  }

  async listOrganizers() {
    const result = await this.db.prepare('SELECT id, label, code_hash AS codeHash, request_id AS requestId, created_at AS createdAt, revoked_at AS revokedAt FROM organizers ORDER BY created_at DESC, id ASC LIMIT 1000').all();
    return result.results;
  }

  async listSwapMetadata({ now, organizerId, before = null, limit = 51 }) {
    const clauses = ['expires_at > ?'];
    const values = [now];
    if (organizerId === null) clauses.push("json_extract(payload, '$.organizerId') IS NULL");
    else if (organizerId !== undefined) {
      clauses.push("json_extract(payload, '$.organizerId') = ?");
      values.push(organizerId);
    }
    if (before) {
      clauses.push("(COALESCE(json_extract(payload, '$.createdAt'), 0) < ? OR (COALESCE(json_extract(payload, '$.createdAt'), 0) = ? AND id < ?))");
      values.push(before.createdAt, before.createdAt, before.id);
    }
    values.push(Math.max(1, Math.min(51, Number.isInteger(limit) ? limit : 51)));
    // Project only bounded metadata in SQLite; room JSON, gifts, credentials,
    // histories and photo records never leave the database for this list.
    const sql = `SELECT id,
      substr(json_extract(payload, '$.game.title'), 1, 80) AS title,
      json_extract(payload, '$.organizerId') AS organizerId,
      COALESCE(json_extract(payload, '$.createdAt'), 0) AS createdAt,
      expires_at AS expiresAt,
      substr(json_extract(payload, '$.game.phase'), 1, 16) AS phase,
      COALESCE(json_extract(payload, '$.game.paused'), 0) AS paused,
      COALESCE(json_array_length(payload, '$.game.players'), 0) AS playerCount,
      COALESCE(json_array_length(payload, '$.game.gifts'), 0) AS giftCount,
      json_extract(payload, '$.presentation.endsAt') AS presentationEndsAt
      FROM rooms WHERE ${clauses.join(' AND ')}
      ORDER BY createdAt DESC, id DESC LIMIT ?`;
    const result = await this.db.prepare(sql).bind(...values).all();
    return result.results;
  }

  async createOrganizer(organizer) {
    // Unique request IDs make concurrent creation retries converge on one code.
    // The count guard bounds the complete admin list, including revoked history.
    const result = await this.db.prepare('INSERT OR IGNORE INTO organizers (id, label, code_hash, request_id, created_at, revoked_at) SELECT ?, ?, ?, ?, ?, NULL WHERE (SELECT COUNT(*) FROM organizers) < 1000')
      .bind(organizer.id, organizer.label, organizer.codeHash, organizer.requestId, organizer.createdAt).run();
    return result.meta.changes === 1;
  }

  async revokeOrganizer(id, now) {
    return this.db.prepare('UPDATE organizers SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? RETURNING id, label, code_hash AS codeHash, request_id AS requestId, created_at AS createdAt, revoked_at AS revokedAt').bind(now, id).first();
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
    this.organizers = new Map();
  }

  async getRoom(id) { return structuredClone(this.rooms.get(id) ?? null); }

  async createRoom(room, organizerId = null) {
    if (organizerId && (!this.organizers.has(organizerId) || this.organizers.get(organizerId).revokedAt !== null)) return false;
    if (this.rooms.has(room.id)) return false;
    this.rooms.set(room.id, structuredClone(room));
    return true;
  }

  async saveRoom(room, expectedVersion, organizerId = null) {
    if (organizerId && (!this.organizers.has(organizerId) || this.organizers.get(organizerId).revokedAt !== null || this.rooms.get(room.id)?.organizerId !== organizerId)) return false;
    if (this.rooms.get(room.id)?.version !== expectedVersion) return false;
    this.rooms.set(room.id, structuredClone(room));
    return true;
  }

  async getOrganizer(id) { return structuredClone(this.organizers.get(id) ?? null); }
  async getOrganizerByRequestId(requestId) { return structuredClone([...this.organizers.values()].find(value => value.requestId === requestId) ?? null); }
  async getOrganizerByCodeHash(hash) { return structuredClone([...this.organizers.values()].find(value => value.codeHash === hash) ?? null); }
  async listOrganizers() { return structuredClone([...this.organizers.values()].sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)).slice(0, 1000)); }
  async listSwapMetadata({ now, organizerId, before = null, limit = 51 }) {
    return [...this.rooms.values()]
      .filter(room => room.expiresAt > now && (organizerId === undefined || (room.organizerId ?? null) === organizerId))
      .filter(room => !before || (room.createdAt ?? 0) < before.createdAt || ((room.createdAt ?? 0) === before.createdAt && room.id < before.id))
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || (a.id === b.id ? 0 : a.id > b.id ? -1 : 1))
      .slice(0, Math.max(1, Math.min(51, Number.isInteger(limit) ? limit : 51)))
      .map(room => ({
        id: room.id, title: room.game.title.slice(0, 80), organizerId: room.organizerId ?? null,
        createdAt: room.createdAt ?? 0, expiresAt: room.expiresAt,
        phase: room.game.phase.slice(0, 16), paused: Boolean(room.game.paused),
        playerCount: room.game.players.length, giftCount: room.game.gifts.length,
        presentationEndsAt: room.presentation?.endsAt ?? null,
      }));
  }
  async createOrganizer(organizer) {
    if (this.organizers.size >= 1000 || this.organizers.has(organizer.id)
      || [...this.organizers.values()].some(value => value.requestId === organizer.requestId || value.codeHash === organizer.codeHash)) return false;
    this.organizers.set(organizer.id, structuredClone(organizer));
    return true;
  }
  async revokeOrganizer(id, now) {
    const organizer = this.organizers.get(id);
    if (!organizer) return null;
    const updated = { ...organizer, revokedAt: organizer.revokedAt ?? now };
    this.organizers.set(id, updated);
    return structuredClone(updated);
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
