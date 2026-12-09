import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeRuntime, makeIdentity } from './helpers.mjs';
import { FunctionRuntime, FaultController } from '../src/index.mjs';

describe('半写缓存不得进入可用集合（进程内故障注入）', () => {
  const cleanups = [];
  after(async () => {
    for (const cleanup of cleanups) await cleanup();
  });

  test('tmp 写入后抛错：无 blob、无索引条目，下一次请求重新冷编译', async () => {
    const fault = new FaultController({ throwAfterTmp: 'throw' });
    const harness = await makeRuntime({ fault });
    cleanups.push(harness.cleanup);
    const identity = makeIdentity({ tenantId: `tenant-hw-${Math.random()}`, version: 'v1' });
    await assert.rejects(() => harness.runtime.invoke(identity), /注入故障/);

    assert.deepEqual(harness.runtime.usableKeys(), []);
    const blobDir = path.join(harness.cacheRoot, 'blobs');
    const leftovers = (await readdir(blobDir)).filter((name) => name.includes('.tmp.'));
    assert.equal(leftovers.length, 1);

    const retry = await harness.runtime.invoke(identity);
    assert.equal(retry.level, 'MISS');
    assert.equal(harness.runtime.usableKeys().length, 1);

    const warm = await harness.runtime.invoke(identity);
    assert.equal(warm.level, 'L1');
    assert.equal(warm.codeFingerprint, retry.codeFingerprint);
  });

  test('重启恢复清扫残留 tmp，且不会把 tmp 当作可用条目', async () => {
    const cacheRoot = await mkdtemp(path.join(tmpdir(), 'fr-restart-'));
    const fault = new FaultController({ throwAfterTmp: 'throw' });
    const first = new FunctionRuntime({ cacheRoot, fault });
    await first.start();
    await assert.rejects(() => first.invoke(makeIdentity({ tenantId: 'tenant-restart', version: 'v1' })));

    const second = new FunctionRuntime({ cacheRoot });
    await second.start();
    assert.deepEqual(second.usableKeys(), []);
    const leftovers = (await readdir(path.join(cacheRoot, 'blobs'))).filter((name) => name.includes('.tmp.'));
    assert.equal(leftovers.length, 0);

    const cold = await second.invoke(makeIdentity({ tenantId: 'tenant-restart', version: 'v1' }));
    assert.equal(cold.level, 'MISS');
    const warm = await second.invoke(makeIdentity({ tenantId: 'tenant-restart', version: 'v1' }));
    assert.equal(warm.level, 'L1');
  });

  test('已提交 blob 被静默损坏：读取校验拒绝并从可用集合剔除，随后冷编译恢复', async () => {
    const harness = await makeRuntime();
    cleanups.push(harness.cleanup);
    const identity = makeIdentity({ tenantId: `tenant-corrupt-${Math.random()}`, version: 'v1' });
    const good = await harness.runtime.invoke(identity);
    assert.equal(good.level, 'MISS');

    const blobPath = path.join(harness.cacheRoot, 'blobs', `${good.key}.blob`);
    await fsAppend(blobPath, '\n{"half":true');
    harness.runtime.l1.clear();

    await harness.runtime.store.sweepRejected();
    assert.ok(!harness.runtime.store.has(good.key));
    assert.equal(harness.runtime.metrics.rejectedCorrupt, 1);

    const recovered = await harness.runtime.invoke(identity);
    assert.equal(recovered.level, 'MISS');

    harness.runtime.l1.clear();
    const warm = await harness.runtime.invoke(identity);
    assert.equal(warm.level, 'L2');
    assert.equal(warm.codeFingerprint, recovered.codeFingerprint);
  });

  test('索引文件损坏时以空索引启动并通过重编译自愈', async () => {
    const cacheRoot = await mkdtemp(path.join(tmpdir(), 'fr-badindex-'));
    const first = new FunctionRuntime({ cacheRoot });
    await first.start();
    await first.invoke(makeIdentity({ tenantId: 'tenant-idx', version: 'v1' }));
    await readFile(path.join(cacheRoot, 'index.json'), 'utf8');

    const { writeFile } = await import('node:fs/promises');
    await writeFile(path.join(cacheRoot, 'index.json'), '{broken json');
    const second = new FunctionRuntime({ cacheRoot });
    await second.start();
    assert.deepEqual(second.usableKeys(), []);
    const cold = await second.invoke(makeIdentity({ tenantId: 'tenant-idx', version: 'v1' }));
    assert.equal(cold.level, 'MISS');
  });
});

async function fsAppend(target, text) {
  const { appendFile } = await import('node:fs/promises');
  await appendFile(target, text);
}
