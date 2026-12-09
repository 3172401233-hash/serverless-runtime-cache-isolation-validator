import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeRuntime, makeIdentity, withChangedAbi } from './helpers.mjs';
import { buildCacheKey, CacheKeyError, loadNativeModule, AbiMismatchError } from '../src/index.mjs';

describe('缓存键全维度隔离', () => {
  test('身份任一维度变化都会产生不同键', () => {
    const base = makeIdentity();
    const baseKey = buildCacheKey(base);
    const variants = [
      { tenantId: 'tenant-b' },
      { version: 'v2.0.0' },
      { toolchainName: 'deno' },
      { toolchainVersion: '22.0.0' },
      { toolchainTarget: 'linux-arm64' },
      { abi: 'node-v99-linux-x64' }
    ];
    for (const patch of variants) {
      assert.notEqual(buildCacheKey({ ...base, ...patch }), baseKey, `维度 ${Object.keys(patch)[0]} 未参与键计算`);
    }
  });

  test('键对身份序列化顺序稳定', () => {
    const a = makeIdentity();
    const b = { abi: a.abi, toolchainTarget: a.toolchainTarget, toolchainVersion: a.toolchainVersion, toolchainName: a.toolchainName, version: a.version, functionId: a.functionId, tenantId: a.tenantId };
    assert.equal(buildCacheKey(a), buildCacheKey(b));
  });

  test('缺失隔离维度直接拒绝，绝不回退默认值', () => {
    const broken = makeIdentity();
    delete broken.abi;
    assert.throws(() => buildCacheKey(broken), CacheKeyError);
  });
});

describe('跨租户 / 跨版本 / 工具链 / ABI 运行时隔离', () => {
  let harness;
  after(async () => harness?.cleanup());

  before(async () => {
    harness = await makeRuntime();
  });

  test('同名函数跨租户零误命中：分别冷编译，产物指纹不同', async () => {
    const tenantA = makeIdentity({ tenantId: 'tenant-a' });
    const tenantB = makeIdentity({ tenantId: 'tenant-b' });
    const r1 = await harness.runtime.invoke(tenantA);
    const r2 = await harness.runtime.invoke(tenantB);
    assert.equal(r1.level, 'MISS');
    assert.equal(r2.level, 'MISS');
    assert.notEqual(r1.codeFingerprint, r2.codeFingerprint);
    const r1Again = await harness.runtime.invoke(tenantA);
    assert.equal(r1Again.level, 'L1');
    assert.equal(r1Again.codeFingerprint, r1.codeFingerprint);
    assert.equal(r1Again.identity.tenantId, 'tenant-a');
  });

  test('版本切换后新版本绝不加载旧产物', async () => {
    const v1 = makeIdentity({ tenantId: 'tenant-x', version: 'v1' });
    const v2 = makeIdentity({ tenantId: 'tenant-x', version: 'v2' });
    const oldResult = await harness.runtime.invoke(v1);
    const newResult = await harness.runtime.invoke(v2);
    assert.equal(newResult.level, 'MISS');
    assert.notEqual(newResult.codeFingerprint, oldResult.codeFingerprint);
    const v1Warm = await harness.runtime.invoke(v1);
    const v2Warm = await harness.runtime.invoke(v2);
    assert.equal(v1Warm.codeFingerprint, oldResult.codeFingerprint);
    assert.equal(v2Warm.codeFingerprint, newResult.codeFingerprint);
  });

  test('工具链名称/版本/目标任一变化都重新编译', async () => {
    const base = makeIdentity({ tenantId: 'tenant-tc', functionId: 'fn-tc', version: 'v1' });
    const baseline = await harness.runtime.invoke(base);
    for (const patch of [
      { toolchainName: 'bun' },
      { toolchainVersion: '22.1.0' },
      { toolchainTarget: 'linux-arm64' }
    ]) {
      const result = await harness.runtime.invoke({ ...base, ...patch });
      assert.equal(result.level, 'MISS', `工具链变化 ${JSON.stringify(patch)} 发生了错误命中`);
      assert.notEqual(result.codeFingerprint, baseline.codeFingerprint);
    }
  });

  test('ABI 不匹配的磁盘条目不进入可用集合，原生加载器直接拒绝', async () => {
    const identity = makeIdentity({ tenantId: 'tenant-abi', functionId: 'fn-native', version: 'v1', abi: 'node-v99-darwin-arm64' });
    const result = await harness.runtime.invoke(identity);
    assert.equal(result.nativeAbi, 'node-v99-darwin-arm64');
    assert.throws(
      () => loadNativeModule({ kind: 'native-module', abi: 'node-v99-darwin-arm64', compute: () => null }, 'node-v137-linux-x64'),
      AbiMismatchError
    );
    const goodIdentity = withChangedAbi(identity, 'node-v137-linux-x64');
    const rebuilt = await harness.runtime.invoke(goodIdentity);
    assert.equal(rebuilt.level, 'MISS');
    assert.equal(rebuilt.nativeAbi, 'node-v137-linux-x64');
  });

  test('审计器记录的跨维度命中违规为零', () => {
    assert.deepEqual(harness.runtime.metrics.crossDimensionHitViolations(), []);
  });
});
