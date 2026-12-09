import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeRuntime, makeIdentity } from './helpers.mjs';

describe('并发预热与 single-flight', () => {
  let harness;
  after(async () => harness?.cleanup());

  test('同一身份的 N 个并发请求只触发一次编译，其余合并等待', async () => {
    harness = await makeRuntime();
    const identity = makeIdentity({ tenantId: 'tenant-conc', functionId: 'fn-burst', version: 'v1' });
    const results = await Promise.all(Array.from({ length: 12 }, () => harness.runtime.invoke(identity)));
    assert.equal(harness.runtime.metrics.compileStarted, 1);
    assert.equal(harness.runtime.metrics.duplicateCompileMerged, 11);
    const fingerprints = new Set(results.map((result) => result.codeFingerprint));
    assert.equal(fingerprints.size, 1);
    const levels = results.map((result) => result.level);
    assert.ok(levels.includes('MISS'));
    assert.ok(levels.every((level) => ['MISS', 'SINGLE_FLIGHT'].includes(level)));
  });

  test('并发预热跨租户互不串用：每租户各自编译一次', async () => {
    harness = await makeRuntime();
    const identities = ['t1', 't2', 't3', 't4'].map((tenantId) =>
      makeIdentity({ tenantId, functionId: 'shared-fn', version: 'v1' })
    );
    const bursts = identities.flatMap((identity) =>
      Array.from({ length: 5 }, () => harness.runtime.invoke(identity))
    );
    const results = await Promise.all(bursts);
    assert.equal(harness.runtime.metrics.compileStarted, 4);
    const byTenant = new Map();
    for (const result of results) {
      const existing = byTenant.get(result.identity.tenantId);
      if (existing) assert.equal(existing, result.codeFingerprint);
      else byTenant.set(result.identity.tenantId, result.codeFingerprint);
    }
    assert.equal(new Set(byTenant.values()).size, 4);
    assert.deepEqual(harness.runtime.metrics.crossDimensionHitViolations(), []);
  });

  test('写入中断后并发重试：只有一个重新编译，成功后所有请求读到同一份完整产物', async () => {
    const { FaultController } = await import('../src/index.mjs');
    let attempts = 0;
    const fault = new FaultController();
    fault.maybe = (phase) => {
      if (phase === 'throwAfterTmp' && attempts === 0) {
        attempts++;
        const error = new Error('注入故障：首次写入中断');
        error.code = 'INJECTED_WRITE_FAULT';
        throw error;
      }
    };
    harness = await makeRuntime({ fault });
    const identity = makeIdentity({ tenantId: 'tenant-retry', version: 'v1' });
    await assert.rejects(() => harness.runtime.invoke(identity));

    const retried = await Promise.allSettled(Array.from({ length: 8 }, () => harness.runtime.invoke(identity)));
    assert.ok(retried.every((entry) => entry.status === 'fulfilled'));
    const fingerprints = new Set(retried.map((entry) => entry.value.codeFingerprint));
    assert.equal(fingerprints.size, 1);
    assert.equal(harness.runtime.usableKeys().length, 1);
  });
});
