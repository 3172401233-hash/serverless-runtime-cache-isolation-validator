import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { makeRuntime, makeIdentity } from './helpers.mjs';
import { FunctionRuntime } from '../src/index.mjs';

describe('进程重启 / 版本回滚 / 频繁更新', () => {
  test('重启后 L2 可用集合完整，首个请求即 L2 命中且产物身份不变', async () => {
    const { runtime, cacheRoot, cleanup } = await makeRuntime();
    const identities = [
      makeIdentity({ tenantId: 't-a', functionId: 'fn-1', version: 'v1' }),
      makeIdentity({ tenantId: 't-b', functionId: 'fn-2', version: 'v3' })
    ];
    const before = [];
    for (const identity of identities) before.push(await runtime.invoke(identity));

    const restarted = new FunctionRuntime({ cacheRoot });
    await restarted.start();
    assert.equal(restarted.storeStats().indexedEntries, 2);
    for (let index = 0; index < identities.length; index++) {
      const result = await restarted.invoke(identities[index]);
      assert.equal(result.level, 'L2');
      assert.equal(result.codeFingerprint, before[index].codeFingerprint);
      assert.deepEqual(result.identity, identities[index]);
    }
    assert.deepEqual(restarted.metrics.crossDimensionHitViolations(), []);
    await cleanup();
  });

  test('版本回滚：v1 -> v2 -> v1，回滚直接命中原 v1 缓存且不重新编译', async () => {
    const { runtime, cleanup } = await makeRuntime();
    const v1 = makeIdentity({ tenantId: 'tenant-rb', functionId: 'fn-rb', version: 'v1' });
    const v2 = makeIdentity({ tenantId: 'tenant-rb', functionId: 'fn-rb', version: 'v2' });
    const v1First = await runtime.invoke(v1);
    const v2First = await runtime.invoke(v2);
    assert.equal(v1First.level, 'MISS');
    assert.equal(v2First.level, 'MISS');

    const v1Rollback = await runtime.invoke(v1);
    assert.equal(v1Rollback.codeFingerprint, v1First.codeFingerprint);
    assert.notEqual(v1Rollback.codeFingerprint, v2First.codeFingerprint);

    const compilesAfterRollback = runtime.metrics.compileStarted;
    const v1Again = await runtime.invoke(v1);
    assert.equal(runtime.metrics.compileStarted, compilesAfterRollback);
    assert.equal(v1Again.codeFingerprint, v1First.codeFingerprint);
    await cleanup();
  });

  test('频繁版本更新不清空全量缓存：其他版本与其他租户条目持续可用', async () => {
    const { runtime, cleanup } = await makeRuntime({ maxCacheBytes: 512 * 1024 });
    const spectatorA = makeIdentity({ tenantId: 'tenant-keep', functionId: 'fn-stable', version: 'v1' });
    const spectatorB = makeIdentity({ tenantId: 'tenant-other', functionId: 'fn-stable', version: 'v1' });
    const stableResults = [await runtime.invoke(spectatorA), await runtime.invoke(spectatorB)];

    for (let patch = 1; patch <= 6; patch++) {
      await runtime.invoke(makeIdentity({ tenantId: 'tenant-deploy', functionId: 'fn-hot', version: `v1.${patch}` }));
    }

    const afterA = await runtime.invoke(spectatorA);
    const afterB = await runtime.invoke(spectatorB);
    assert.equal(afterA.codeFingerprint, stableResults[0].codeFingerprint);
    assert.equal(afterB.codeFingerprint, stableResults[1].codeFingerprint);
    assert.equal(runtime.storeStats().indexedEntries, 8);
    assert.deepEqual(runtime.metrics.crossDimensionHitViolations(), []);
    await cleanup();
  });

  test('同版本产物确定性：相同身份重复编译指纹一致，杜绝偶发执行旧代码', async () => {
    const { runtime, cacheRoot, cleanup } = await makeRuntime();
    const identity = makeIdentity({ tenantId: 'tenant-det', version: 'v1' });
    const first = await runtime.invoke(identity);

    const fresh = new FunctionRuntime({ cacheRoot });
    await fresh.start();
    const second = await fresh.invoke(identity);
    assert.equal(second.level, 'L2');
    assert.equal(second.codeFingerprint, first.codeFingerprint);
    await cleanup();
  });
});
