/**
 * 固定字节上限的 L1 内存缓存。
 *
 * 缓存内存有硬上限：所有插入都按预留记账，超限时按最近最少使用淘汰，
 * 记账量永不超过 maxBytes。单个条目本身大于上限时拒绝写入（不允许
 * 通过超大条目绕过限制）。
 */
export class LruCache {
  constructor(maxBytes) {
    if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
      throw new RangeError('maxBytes 必须是正整数');
    }
    this.maxBytes = maxBytes;
    this.usedBytes = 0;
    this.entries = new Map();
    this.evictions = 0;
    this.rejectedOversize = 0;
    this.onEvict = null;
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    entry.lastAccessAt = Date.now();
    return entry.value;
  }

  has(key) {
    return this.entries.has(key);
  }

  set(key, value, size) {
    if (!Number.isInteger(size) || size < 0) {
      throw new RangeError('size 必须是非负整数');
    }
    if (size > this.maxBytes) {
      this.rejectedOversize++;
      return false;
    }
    if (this.entries.has(key)) {
      this.#delete(key);
    }
    while (this.usedBytes + size > this.maxBytes && this.entries.size > 0) {
      this.#evictOldest();
    }
    this.entries.set(key, { value, size, lastAccessAt: Date.now() });
    this.usedBytes += size;
    return true;
  }

  delete(key) {
    if (this.entries.has(key)) {
      this.#delete(key);
      return true;
    }
    return false;
  }

  #delete(key) {
    const entry = this.entries.get(key);
    this.usedBytes -= entry.size;
    this.entries.delete(key);
  }

  #evictOldest() {
    const oldestKey = this.entries.keys().next().value;
    const oldest = this.entries.get(oldestKey);
    this.#delete(oldestKey);
    this.evictions++;
    this.onEvict?.(oldest.value);
  }

  clear() {
    this.entries.clear();
    this.usedBytes = 0;
  }

  snapshot() {
    return {
      maxBytes: this.maxBytes,
      usedBytes: this.usedBytes,
      entryCount: this.entries.size,
      evictions: this.evictions,
      rejectedOversize: this.rejectedOversize
    };
  }
}
