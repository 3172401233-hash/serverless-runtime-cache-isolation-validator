import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { makeRuntime, makeIdentity } from './helpers.mjs';
import { buildCacheKey } from '../src/index.mjs';

describe('对抗性输入：身份伪造与索引篡改', () => {
  test('blob 内身份与键不一致时拒绝加载并触发冷编译', async () => {
    const { runtime, cacheRoot, cleanup } = await makeRuntime();
    const identity = makeIdentity({ tenantId: 'tenant-spoof', version: 'v1' });
    const good = await runtime.invoke(identity);

    const blobPath = path.join(cacheRoot, 'blobs', `${good.key}.blob`);
    const envelope = JSON.parse(await readFile(blobPath, 'utf8'));
    envelope.identity.tenantId = 'tenant-evil';
    await writeFile(blobPath, JSON.stringify(envelope));
    runtime.l1.clear();

    const reloaded = await runtime.invoke(identity);
    assert.equal(reloaded.level, 'MISS', '身份伪造条目必须被拒绝');
    assert.equal(reloaded.identity.tenantId, 'tenant-spoof');
    await cleanup();
  });

  test('索引指向不存在的 blob 时，恢复阶段剔除悬空条目', async () => {
    const { runtime, cacheRoot, cleanup } = await makeRuntime();
    const identity = makeIdentity({ tenantId: 'tenant-dangling', version: 'v1' });
    const result = await runtime.invoke(identity);

    const { unlink } = await import('node:fs/promises');
    await unlink(path.join(cacheRoot, 'blobs', `${result.key}.blob`));

    const { FunctionRuntime } = await import('../src/index.mjs');
    const restarted = new FunctionRuntime({ cacheRoot });
    await restarted.start();
    assert.deepEqual(restarted.usableKeys(), []);
    const cold = await restarted.invoke(identity);
    assert.equal(cold.level, 'MISS');
    assert.equal(restarted.metrics.rejectedHalfWritten, 1);
    await cleanup();
  });

  test('不同身份不可能产生相同缓存键', async () => {
    const ids = [
      makeIdentity({ tenantId: 'a', version: 'v1' }),
      makeIdentity({ tenantId: 'b', version: 'v1' }),
      makeIdentity({ tenantId: 'a', version: 'v2' }),
      makeIdentity({ tenantId: 'a', version: 'v1', abi: 'node-v1-linux-x64' }),
      makeIdentity({ tenantId: 'a', version: 'v1', toolchainTarget: 'linux-arm64' })
    ];
    const keys = new Set(ids.map(buildCacheKey));
    assert.equal(keys.size, ids.length);
  });
});
