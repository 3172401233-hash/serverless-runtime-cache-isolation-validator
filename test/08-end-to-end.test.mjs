import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeRuntime, makeIdentity } from './helpers.mjs';
import { FunctionRuntime, FaultController, currentAbi } from '../src/index.mjs';

describe('端到端验收：并发预热 + 回滚 + 淘汰 + 重启 全链路', () => {
  let harness;
  after(async () => harness?.cleanup());

  test('多租户多版本持续演进下，零误命中、零半成品、固定内存、无全量清空', async () => {
    harness = await makeRuntime({ maxCacheBytes: 8 * 1024 });
    const runtime = harness.runtime;
    const tenants = ['tenant-a', 'tenant-b', 'tenant-c'];
    const functions_ = ['fn-api', 'fn-worker'];

    const invocations = [];
    for (let round = 1; round <= 4; round++) {
      const burst = [];
      for (const tenantId of tenants) {
        for (const functionId of functions_) {
          const version = round <= 2 ? 'v1' : `v${round - 1}`;
          burst.push(runtime.invoke(makeIdentity({ tenantId, functionId, version })));
        }
      }
      invocations.push(...(await Promise.all(burst)));
    }

    const rollback = await runtime.invoke(makeIdentity({ tenantId: 'tenant-a', functionId: 'fn-api', version: 'v1' }));
    assert.ok(['L1', 'L2'].includes(rollback.level), '回滚必须命中保留的旧版本缓存');

    const summary = runtime.summary();
    assert.equal(summary.crossDimensionViolations, 0, '存在跨租户/跨版本/ABI 误命中');
    assert.equal(summary.rejectedHalfWritten, 0);
    assert.equal(summary.abiRejected, 0);
    assert.ok(summary.l1.usedBytes <= summary.l1.maxBytes, '内存突破固定上限');
    assert.ok(summary.l1.evictions > 0, '压力流量下必须发生过 LRU 淘汰');
    assert.ok(summary.store.indexedEntries >= tenants.length * functions_.length, '淘汰/更新不得清空磁盘缓存');
    assert.ok(summary.compileStarted === summary.store.indexedEntries, '每个身份恰好编译一次');

    const restarted = new FunctionRuntime({ cacheRoot: harness.cacheRoot });
    await restarted.start();
    const restartHit = await restarted.invoke(makeIdentity({ tenantId: 'tenant-b', functionId: 'fn-worker', version: 'v3' }));
    assert.equal(restartHit.level, 'L2', '重启后应直接命中磁盘缓存');
    assert.deepEqual(restartHit.identity, makeIdentity({ tenantId: 'tenant-b', functionId: 'fn-worker', version: 'v3' }));
    assert.equal(restarted.metrics.crossDimensionHitViolations().length, 0);

    console.log(`  端到端指标: ${JSON.stringify({
      requests: summary.totalRequests,
      compiles: summary.compileStarted,
      l1Hits: summary.hitsL1,
      l2Hits: summary.hitsL2,
      l1Evictions: summary.l1.evictions,
      diskEntries: summary.store.indexedEntries,
      l1UsedBytes: `${summary.l1.usedBytes}/${summary.l1.maxBytes}`
    })}`);
  });

  test('故障注入 + 重启组合：写入中断的身份在恢复后产出完整可用条目，其他身份不受牵连', async () => {
    const cacheRoot = await mkdtemp(path.join(tmpdir(), 'fr-e2e-fault-'));
    const fault = new FaultController({ throwAfterTmp: 'throw' });
    const first = new FunctionRuntime({ cacheRoot, fault });
    await first.start();
    const victim = makeIdentity({ tenantId: 'tenant-victim', functionId: 'fn-v', version: 'v1' });
    const neighbor = makeIdentity({ tenantId: 'tenant-neighbor', functionId: 'fn-n', version: 'v1' });
    await assert.rejects(() => first.invoke(victim));
    const neighborResult = await first.invoke(neighbor);
    assert.equal(neighborResult.level, 'MISS');

    const second = new FunctionRuntime({ cacheRoot });
    await second.start();
    assert.deepEqual(second.usableKeys().map((key) => key).length, 1);
    const recoveredNeighbor = await second.invoke(neighbor);
    assert.equal(recoveredNeighbor.level, 'L2');
    assert.equal(recoveredNeighbor.codeFingerprint, neighborResult.codeFingerprint);

    const recoveredVictim = await second.invoke(victim);
    assert.equal(recoveredVictim.level, 'MISS');
    const victimWarm = await second.invoke(victim);
    assert.equal(victimWarm.level, 'L1');
    assert.equal(victimWarm.codeFingerprint, recoveredVictim.codeFingerprint);
    assert.equal(second.metrics.crossDimensionHitViolations().length, 0);
  });

  test('ABI 升级切换：旧 ABI 条目与新 ABI 条目共存且互不命中', async () => {
    harness = await makeRuntime();
    const oldAbi = makeIdentity({ tenantId: 'tenant-abi-e2e', functionId: 'fn-gpu', version: 'v1', abi: 'node-v127-linux-x64' });
    const newAbi = { ...oldAbi, abi: currentAbi() };
    const oldResult = await harness.runtime.invoke(oldAbi);
    const newResult = await harness.runtime.invoke(newAbi);
    assert.equal(oldResult.level, 'MISS');
    assert.equal(newResult.level, 'MISS');
    assert.notEqual(oldResult.key, newResult.key);
    assert.equal(harness.runtime.storeStats().indexedEntries, 2);
    assert.equal(harness.runtime.metrics.crossDimensionHitViolations().length, 0);
    const oldWarm = await harness.runtime.invoke(oldAbi);
    const newWarm = await harness.runtime.invoke(newAbi);
    assert.equal(oldWarm.nativeAbi, 'node-v127-linux-x64');
    assert.equal(newWarm.nativeAbi, currentAbi());
  });
});
