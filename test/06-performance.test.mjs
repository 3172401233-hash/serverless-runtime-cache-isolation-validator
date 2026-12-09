import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeRuntime, makeIdentity } from './helpers.mjs';
import { FunctionRuntime } from '../src/index.mjs';

const COMPILE_COST = {
  resolveIterations: 10000,
  compileIterations: 40000,
  assembleIterations: 5000,
  nativeIterations: 10000
};

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

describe('缓存命中预热耗时 ≤ 冷启动路径 20%', () => {
  let harness;
  after(async () => harness?.cleanup());

  test('L1/L2 预热中位数均低于冷启动中位数的 20%', async () => {
    harness = await makeRuntime({ compileCost: COMPILE_COST });
    const identity = makeIdentity({ tenantId: 'tenant-perf', functionId: 'fn-perf', version: 'v1' });

    const coldTimings = [];
    let startedAt = performance.now();
    const cold = await harness.runtime.invoke(identity);
    coldTimings.push(performance.now() - startedAt);
    assert.equal(cold.level, 'MISS');

    const l1Timings = [];
    for (let round = 0; round < 9; round++) {
      startedAt = performance.now();
      const result = await harness.runtime.invoke(identity);
      l1Timings.push(performance.now() - startedAt);
      assert.equal(result.level, 'L1');
    }

    const l2Timings = [];
    for (let round = 0; round < 9; round++) {
      const restarted = new FunctionRuntime({ cacheRoot: harness.cacheRoot, compileCost: COMPILE_COST });
      await restarted.start();
      startedAt = performance.now();
      const result = await restarted.invoke(identity);
      l2Timings.push(performance.now() - startedAt);
      assert.equal(result.level, 'L2');
    }

    const coldMs = median(coldTimings);
    const l1Ms = median(l1Timings);
    const l2Ms = median(l2Timings);
    const budget = coldMs * 0.2;

    assert.ok(coldMs > 20, `冷启动耗时应体现真实编译成本，实际 ${coldMs}ms`);
    assert.ok(l1Ms <= budget, `L1 预热 ${l1Ms.toFixed(2)}ms 超过预算 ${budget.toFixed(2)}ms（冷启动 ${coldMs.toFixed(2)}ms）`);
    assert.ok(l2Ms <= budget, `L2 预热 ${l2Ms.toFixed(2)}ms 超过预算 ${budget.toFixed(2)}ms（冷启动 ${coldMs.toFixed(2)}ms）`);

    console.log(`  耗时指标: 冷启动=${coldMs.toFixed(2)}ms L1=${l1Ms.toFixed(2)}ms L2=${l2Ms.toFixed(2)}ms 20%预算=${budget.toFixed(2)}ms`);
  });
});
