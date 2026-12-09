import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  expectedKeyForWorker,
  runVerifier,
  runWorkerWave
} from './multi-process-harness.mjs';

describe('跨进程并发预热与共享目录恢复', () => {
  const roots = [];

  after(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  });

  test('两轮八进程不同租户与八进程同一身份并发后，索引完整且零误命中', async () => {
    for (const round of [1, 2]) {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'fr-mp-stress-'));
      roots.push(cacheRoot);

      const uniqueWave = await runWorkerWave(cacheRoot, 8, 'unique');
      for (const [workerId, worker] of uniqueWave.entries()) {
        assert.equal(worker.code, 0, `round ${round} unique worker ${workerId} 退出失败：${worker.stderr}`);
        assert.ok(worker.report?.ok, `round ${round} unique worker ${workerId} 报告失败`);
        assert.equal(worker.report.key, expectedKeyForWorker(workerId, 'unique'));
      }
      assert.equal(new Set(uniqueWave.map((worker) => worker.report.fingerprint)).size, 8);

      const sharedWave = await runWorkerWave(cacheRoot, 8, 'shared');
      for (const [workerId, worker] of sharedWave.entries()) {
        assert.equal(worker.code, 0, `round ${round} shared worker ${workerId} 退出失败：${worker.stderr}`);
        assert.ok(worker.report?.ok, `round ${round} shared worker ${workerId} 报告失败`);
        assert.equal(worker.report.key, expectedKeyForWorker(0, 'shared'));
      }
      assert.equal(new Set(sharedWave.map((worker) => worker.report.fingerprint)).size, 1);

      const verification = await runVerifier(cacheRoot, 8);
      assert.equal(verification.code, 0, `round ${round} verifier 退出失败：${verification.stderr}`);
      assert.ok(verification.report?.ok, `round ${round} verifier 报告失败：${verification.stdout}`);

      const report = verification.report;
      assert.equal(report.indexedEntries, 9, `round ${round} 索引条目数错误`);
      assert.deepEqual(
        report.unique.map((entry) => entry.level),
        Array.from({ length: 8 }, () => 'L2')
      );
      report.unique.forEach((entry, workerId) => {
        assert.equal(entry.fingerprint, uniqueWave[workerId].report.fingerprint);
        assert.equal(entry.key, expectedKeyForWorker(workerId, 'unique'));
      });
      assert.equal(report.shared.level, 'L2');
      assert.equal(report.shared.fingerprint, sharedWave[0].report.fingerprint);
      assert.equal(report.violations, 0);
      assert.equal(report.temporaryCount, 0);
      assert.equal(report.lockPresent, false);

      const blobNames = await readdir(path.join(cacheRoot, 'blobs'));
      assert.equal(blobNames.filter((name) => name.endsWith('.blob')).length, 9);
      assert.equal(blobNames.filter((name) => name.includes('.tmp.')).length, 0);
    }
  });
});
