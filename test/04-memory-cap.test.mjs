import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeRuntime, makeIdentity } from './helpers.mjs';
import { LruCache } from '../src/index.mjs';

describe('缓存内存固定上限与 LRU 淘汰', () => {
  let harness;
  after(async () => harness?.cleanup());

  test('L1 记账量永远不超过上限，淘汰按最近最少使用发生', async () => {
    harness = await makeRuntime({ maxCacheBytes: 3200 });
    const limit = harness.runtime.l1.maxBytes;
    const identities = Array.from({ length: 12 }, (_, index) =>
      makeIdentity({ tenantId: 'tenant-cap', functionId: `fn-${index}`, version: 'v1' })
    );
    for (const identity of identities) {
      await harness.runtime.invoke(identity);
      const snapshot = harness.runtime.l1Snapshot();
      assert.ok(snapshot.usedBytes <= limit, `usedBytes=${snapshot.usedBytes} 超过上限 ${limit}`);
    }
    const snapshot = harness.runtime.l1Snapshot();
    assert.ok(snapshot.evictions > 0, '未发生 LRU 淘汰');
    assert.ok(snapshot.entryCount < identities.length);

    const earliest = identities[0];
    const revived = await harness.runtime.invoke(earliest);
    assert.equal(revived.level, 'L2', '最早条目应已被 L1 淘汰，回退到 L2 命中而非旧内存');
    const latest = identities[identities.length - 1];
    const stillWarm = await harness.runtime.invoke(latest);
    assert.equal(stillWarm.level, 'L1');
  });

  test('淘汰只影响内存层，磁盘可用集合不被清空（禁止全量清缓存规避）', async () => {
    harness = await makeRuntime({ maxCacheBytes: 3000 });
    const identities = Array.from({ length: 8 }, (_, index) =>
      makeIdentity({ tenantId: 'tenant-evict', functionId: `fn-${index}`, version: 'v1' })
    );
    for (const identity of identities) await harness.runtime.invoke(identity);
    assert.ok(harness.runtime.l1Snapshot().evictions > 0);
    assert.equal(harness.runtime.storeStats().indexedEntries, 8);

    for (const identity of identities) {
      const result = await harness.runtime.invoke(identity);
      assert.ok(['L1', 'L2'].includes(result.level));
    }
    assert.equal(harness.runtime.metrics.compileStarted, 8, '淘汰后不应重新编译');
  });

  test('超大条目被拒绝而不是突破上限', () => {
    const cache = new LruCache(100);
    assert.equal(cache.set('k', {}, 101), false);
    assert.equal(cache.rejectedOversize, 1);
    assert.equal(cache.usedBytes, 0);
    assert.equal(cache.set('k', {}, 50), true);
    assert.equal(cache.set('k2', {}, 60), true);
    assert.equal(cache.has('k'), false);
    assert.ok(cache.usedBytes <= 100);
  });
});
