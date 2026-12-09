import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { buildCacheKey } from './key.mjs';
import { withCacheLock } from './lock.mjs';

/**
 * 崩溃安全的 L2 磁盘缓存。
 *
 * 提交协议（每一步崩溃都有确定后果）：
 *  1. 写 <key>.tmp.<pid>.<rand> 并 fsync —— 崩溃只留下 tmp 文件；
 *  2. rename 为 <key>.blob 并 fsync 目录 —— rename 原子，要么旧要么新；
 *  3. 重写 index（tmp + fsync + rename + fsync 目录）—— 索引永远是完整文件。
 * 半成品因此永远不可能出现在 index 的可用集合里；启动恢复清扫残留 tmp，
 * 并对每个已提交条目做信封/校验和/身份复核，损坏即剔除。
 */
export class DiskCacheStore {
  constructor(rootDir, options = {}) {
    const { metrics, fault } = options;
    this.rootDir = rootDir;
    this.blobDir = path.join(rootDir, 'blobs');
    this.indexPath = path.join(rootDir, 'index.json');
    this.metrics = metrics;
    this.fault = fault;
    this.index = { version: 1, entries: {} };
    this.writeChain = Promise.resolve();
    this.lockOptions = options.lock ?? {};
  }

  async init() {
    await fs.mkdir(this.blobDir, { recursive: true });
    await withCacheLock(this.rootDir, () => this.#recover(), this.lockOptions);
  }

  #tmpName(key) {
    return path.join(this.blobDir, `${key}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 10)}`);
  }

  #blobPath(key) {
    return path.join(this.blobDir, `${key}.blob`);
  }

  async #fsyncDir(dir) {
    const fh = await fs.open(dir, 'r');
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
  }

  async #writeFileAtomic(target, contents) {
    const tmp = `${target}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 10)}`;
    const fh = await fs.open(tmp, 'w');
    try {
      await fh.writeFile(contents);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmp, target);
    await this.#fsyncDir(path.dirname(target));
  }

  async #recover() {
    const names = await fs.readdir(this.blobDir).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const name of names) {
      if (name.includes('.tmp.')) {
        await fs.rm(path.join(this.blobDir, name), { force: true });
        if (this.metrics) this.metrics.recoveredTmp++;
      }
    }
    const indexTmp = await fs.readdir(this.rootDir);
    for (const name of indexTmp) {
      if (name.startsWith('index.json.tmp.')) {
        await fs.rm(path.join(this.rootDir, name), { force: true });
        if (this.metrics) this.metrics.recoveredTmp++;
      }
    }

    try {
      this.index = await this.#readIndex();
    } catch {
      if (this.metrics) this.metrics.rejectedCorrupt++;
      this.index = { version: 1, entries: {} };
    }

    const verified = {};
    for (const [key, meta] of Object.entries(this.index.entries ?? {})) {
      const result = await this.#loadAndVerify(key);
      if (result.ok) verified[key] = meta;
    }
    this.index.entries = verified;
    await this.#persistIndex();
  }

  #verifyEnvelope(key, envelope) {
    const body = {
      schemaVersion: envelope.schemaVersion,
      identity: envelope.identity,
      sourceHash: envelope.sourceHash,
      builtAt: envelope.builtAt,
      builtWithAbi: envelope.builtWithAbi,
      blobs: envelope.blobs
    };
    const expectedEnvelope = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    if (expectedEnvelope !== envelope.envelopeSha256) return { ok: false, reason: 'CORRUPT' };
    for (const [name, slot] of Object.entries(envelope.blobs)) {
      if (slot === null) continue;
      const expected = createHash('sha256').update(JSON.stringify(slot.data)).digest('hex');
      if (expected !== slot.sha256) return { ok: false, reason: 'CORRUPT' };
      if (name === 'native' && slot.data && slot.data.abi !== envelope.identity.abi) {
        return { ok: false, reason: 'ABI_REJECTED' };
      }
    }
    if (buildCacheKey(envelope.identity) !== key) {
      return { ok: false, reason: 'IDENTITY_MISMATCH' };
    }
    return { ok: true };
  }

  async #loadAndVerify(key) {
    let raw;
    try {
      raw = await fs.readFile(this.#blobPath(key), 'utf8');
    } catch (error) {
      this.#countRejection('HALF_WRITTEN');
      return { ok: false, reason: 'HALF_WRITTEN' };
    }
    let envelope;
    try {
      envelope = JSON.parse(raw);
    } catch {
      this.#countRejection('CORRUPT');
      return { ok: false, reason: 'CORRUPT' };
    }
    const verdict = this.#verifyEnvelope(key, envelope);
    if (!verdict.ok) this.#countRejection(verdict.reason);
    return verdict.ok ? { ok: true, envelope } : verdict;
  }

  #countRejection(reason) {
    if (!this.metrics) return;
    if (reason === 'HALF_WRITTEN') this.metrics.rejectedHalfWritten++;
    else if (reason === 'CORRUPT') this.metrics.rejectedCorrupt++;
    else if (reason === 'ABI_REJECTED') this.metrics.abiRejected++;
  }

  async #persistIndex() {
    await this.#writeFileAtomic(this.indexPath, JSON.stringify(this.index));
  }

  async #readIndex() {
    let raw;
    try {
      raw = await fs.readFile(this.indexPath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return { version: 1, entries: {} };
      throw error;
    }
    const index = JSON.parse(raw);
    if (!index || typeof index !== 'object' || !index.entries || typeof index.entries !== 'object') {
      return { version: 1, entries: {} };
    }
    return index;
  }

  commit(key, sealedEnvelope) {
    const result = this.writeChain.then(() =>
      withCacheLock(this.rootDir, () => this.#commitInner(key, sealedEnvelope), this.lockOptions)
    );
    this.writeChain = result.catch(() => {});
    return result;
  }

  async #commitInner(key, sealedEnvelope) {
    const tmp = this.#tmpName(key);
    const target = this.#blobPath(key);
    const contents = JSON.stringify(sealedEnvelope);
    this.fault?.maybe('crashBeforeTmp', { key });
    const fh = await fs.open(tmp, 'w');
    try {
      await fh.writeFile(contents);
      await fh.sync();
    } finally {
      await fh.close();
    }
    this.fault?.maybe('throwAfterTmp', { key });
    this.fault?.maybe('crashAfterTmp', { key });

    await fs.rename(tmp, target);
    await this.#fsyncDir(this.blobDir);

    if (this.fault?.shouldCorruptBlob()) {
      await fs.appendFile(target, '\n{"half":');
    }

    this.index = await this.#readIndex();
    this.index.version = 1;
    this.index.entries = this.index.entries ?? {};
    this.index.entries[key] = {
      identity: sealedEnvelope.identity,
      sourceHash: sealedEnvelope.sourceHash,
      blobPath: path.relative(this.rootDir, target),
      size: Buffer.byteLength(contents),
      committedAt: Date.now()
    };
    await this.#persistIndex();
  }

  async load(key) {
    try {
      this.index = await this.#readIndex();
    } catch {
    }
    if (!this.index.entries[key]) return { ok: false, reason: 'MISS' };
    return this.#loadAndVerify(key);
  }

  has(key) {
    return Object.prototype.hasOwnProperty.call(this.index.entries, key);
  }

  usableKeys() {
    return Object.keys(this.index.entries);
  }

  async sweepRejected() {
    await withCacheLock(this.rootDir, async () => {
      this.index = await this.#readIndex();
      const verified = {};
      for (const key of Object.keys(this.index.entries)) {
        const result = await this.#loadAndVerify(key);
        if (result.ok) verified[key] = this.index.entries[key];
      }
      this.index.entries = verified;
      await this.#persistIndex();
    }, this.lockOptions);
  }

  stats() {
    return { indexedEntries: Object.keys(this.index.entries).length };
  }
}
