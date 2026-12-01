/** Minimal R2-compatible test bucket. Runtime production always uses R2. */
export class MemoryBucket {
  constructor() { this.objects = new Map(); }
  async put(key, value, options = {}) {
    if (this.objects.has(key)) return null;
    const bytes = value instanceof Uint8Array ? value.slice() : new Uint8Array(value);
    const object = { key, size: bytes.length, bytes, httpMetadata: structuredClone(options.httpMetadata || {}), customMetadata: structuredClone(options.customMetadata || {}) };
    this.objects.set(key, object);
    return { ...object, bytes: undefined };
  }
  async get(key) {
    const object = this.objects.get(key);
    return object ? { ...structuredClone(object), body: object.bytes.slice() } : null;
  }
  async delete(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key); }
  async list({ prefix = '', cursor = '', limit = 1000 } = {}) {
    const values = [...this.objects.values()].filter(object => object.key.startsWith(prefix) && object.key > cursor).sort((a, b) => a.key.localeCompare(b.key));
    const selected = values.slice(0, limit);
    return { objects: selected.map(({ bytes, ...metadata }) => structuredClone(metadata)), truncated: values.length > limit, cursor: values.length > limit ? selected.at(-1).key : undefined };
  }
}
