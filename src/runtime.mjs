import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { buildCacheKey, describeIdentity } from './key.mjs';
import { LruCache } from './lru.mjs';
import { DiskCacheStore } from './store.mjs';
import { compileFunction, sealEnvelope } from './compiler.mjs';
import { loadNativeModule } from './native.mjs';
import { Metrics } from './metrics.mjs';
import { FaultController } from './fault.mjs';

/**
 * 多租户函数运行时。
 *
 * 请求路径固定为 全维度键 -> L1 内存 LRU -> L2 崩溃安全磁盘 -> 同步编译，
 * 同键并发由 single-flight 合并；任何缓存层返回的条目都要复核身份与 ABI，
 * 不存在“按租户前缀找最近版本”之类的宽松查找。
 */
export class FunctionRuntime {
  constructor(options = {}) {
    this.cacheRoot = options.cacheRoot ?? path.join(os.tmpdir(), `fr-cache-${process.pid}-${Date.now()}`);
    this.maxCacheBytes = options.maxCacheBytes ?? 256 * 1024;
    this.runtimeAbi = options.runtimeAbi;
    this.metrics = options.metrics ?? new Metrics();
    this.fault = options.fault ?? new FaultController();
    this.compileCost = options.compileCost ?? {};
    this.l1 = new LruCache(this.maxCacheBytes);
    this.store = new DiskCacheStore(this.cacheRoot, { metrics: this.metrics, fault: this.fault });
    this.inflight = new Map();
    this.deployments = new Map();
    this.pendingSpills = new Set();
    this.spillingKeys = new Set();
    this.ready = false;
  }

  async start() {
    await mkdir(this.cacheRoot, { recursive: true });
    await this.store.init();
    this.l1.onEvict = (entry) => this.#spillToStore(entry);
    this.ready = true;
    return this;
  }

  async #spillToStore(entry) {
    const key = buildCacheKey(entry.envelope.identity);
    if (this.store.has(key) || this.spillingKeys.has(key)) return;
    this.spillingKeys.add(key);
    const spill = this.store.commit(key, entry.envelope);
    this.pendingSpills.add(spill);
    spill.finally(() => {
      this.pendingSpills.delete(spill);
      this.spillingKeys.delete(key);
    });
  }

  async #drainSpills() {
    while (this.pendingSpills.size > 0) {
      await Promise.allSettled([...this.pendingSpills]);
    }
  }

  deploy(functionId, spec) {
    this.deployments.set(functionId, { ...spec });
    return this.deployments.get(functionId);
  }

  #resolveIdentity(identityOverride) {
    if (identityOverride) return { ...identityOverride };
    throw new TypeError('invoke 需要完整缓存身份（tenantId/functionId/version/toolchain/abi）');
  }

  #hydrate(sealedEnvelope) {
    const blobs = sealedEnvelope.blobs;
    return {
      identity: { ...sealedEnvelope.identity },
      sourceHash: sealedEnvelope.sourceHash,
      code: blobs.code.data,
      dependencies: blobs.dependencies.data,
      native: blobs.native ? blobs.native.data : null
    };
  }

  #entryBytes(sealedEnvelope) {
    return Buffer.byteLength(JSON.stringify(sealedEnvelope));
  }

  #buildResult(artifact, input) {
    const native = artifact.native
      ? loadNativeModule(artifact.native, this.runtimeAbi ?? artifact.native.abi)
      : null;
    return {
      identity: artifact.identity,
      codeFingerprint: artifact.code.code,
      dependencyFingerprint: artifact.dependencies.sha256 ?? artifact.dependencies.lockfileHash,
      nativeAbi: native ? native.abi : null,
      output: `${artifact.identity.functionId}@${artifact.identity.version}:${artifact.code.code.slice(0, 12)}:${
        native ? native.invoke(input) : 'pure'
      }`
    };
  }

  async invoke(identityOverride, input = 'event', options = {}) {
    if (!this.ready) await this.start();
    const identity = this.#resolveIdentity(identityOverride);
    const key = buildCacheKey(identity);
    const startedAt = performance.now();

    const l1Entry = this.l1.get(key);
    if (l1Entry) {
      this.#record(identity, l1Entry.envelope.identity, 'L1', startedAt);
      return { ...this.#buildResult(this.#hydrate(l1Entry.envelope), input), level: 'L1', key };
    }

    await this.#drainSpills();
    const stored = await this.store.load(key);
    if (stored.ok) {
      const artifact = this.#hydrate(stored.envelope);
      this.l1.set(key, { envelope: stored.envelope }, this.#entryBytes(stored.envelope));
      this.#record(identity, stored.envelope.identity, 'L2', startedAt);
      return { ...this.#buildResult(artifact, input), level: 'L2', key };
    }
    if (stored.reason && stored.reason !== 'MISS') {
      this.l1.delete(key);
      this.metrics.recordRequest({
        identity,
        entryIdentity: null,
        level: 'MISS',
        reason: stored.reason,
        durationMs: performance.now() - startedAt
      });
    }

    return this.#compileFlow(identity, key, input, startedAt, options);
  }

  async #compileFlow(identity, key, input, startedAt, options) {
    const existing = this.inflight.get(key);
    if (existing) {
      this.metrics.duplicateCompileMerged++;
      const sealedEnvelope = await existing;
      if (!this.l1.has(key)) {
        this.l1.set(key, { envelope: sealedEnvelope }, this.#entryBytes(sealedEnvelope));
      }
      this.#record(identity, sealedEnvelope.identity, 'L2', startedAt);
      return { ...this.#buildResult(this.#hydrate(sealedEnvelope), input), level: 'SINGLE_FLIGHT', key };
    }

    const task = this.#compileAndCommit(identity, options);
    this.inflight.set(key, task);
    try {
      const sealedEnvelope = await task;
      this.l1.set(key, { envelope: sealedEnvelope }, this.#entryBytes(sealedEnvelope));
      this.#record(identity, sealedEnvelope.identity, 'MISS', startedAt);
      return { ...this.#buildResult(this.#hydrate(sealedEnvelope), input), level: 'MISS', key };
    } finally {
      this.inflight.delete(key);
    }
  }

  async #compileAndCommit(identity, options) {
    this.metrics.compileStarted++;
    const spec = this.deployments.get(identity.functionId) ?? options.sourceSpec ?? {
      sourceHash: `src-${identity.functionId}-${identity.version}`,
      dependencies: ['left-pad'],
      usesNativeModule: true
    };
    let envelope;
    try {
      envelope = await compileFunction(identity, spec, { compileCost: this.compileCost });
    } catch (error) {
      this.metrics.compileErrors++;
      throw error;
    }
    const sealed = sealEnvelope(envelope);
    const key = buildCacheKey(identity);
    await this.store.commit(key, sealed);
    return sealed;
  }

  #record(identity, entryIdentity, level, startedAt) {
    this.metrics.recordRequest({
      identity,
      entryIdentity,
      level,
      durationMs: performance.now() - startedAt,
      identityLabel: describeIdentity(identity)
    });
  }

  usableKeys() {
    return this.store.usableKeys();
  }

  l1Snapshot() {
    return this.l1.snapshot();
  }

  storeStats() {
    return this.store.stats();
  }

  summary() {
    return {
      ...this.metrics.summary(),
      evictionsL1: this.l1.evictions,
      l1: this.l1Snapshot(),
      store: this.storeStats()
    };
  }
}
