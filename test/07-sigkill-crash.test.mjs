import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const writer = path.join(here, 'crash-writer.mjs');
const reader = path.join(here, 'crash-reader.mjs');

function runNode(script, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('exit', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

describe('SIGKILL 真实进程崩溃下的缓存安全', () => {
  for (const phase of ['crashBeforeTmp', 'crashAfterTmp']) {
    test(`${phase}：杀死写进程后无可用半成品，恢复进程冷编译后自洽`, async () => {
      const cacheRoot = await mkdtemp(path.join(tmpdir(), 'fr-kill-'));
      const killed = await runNode(writer, [cacheRoot, phase]);
      assert.equal(killed.signal, 'SIGKILL', `写进程应被 SIGKILL，实际 code=${killed.code} signal=${killed.signal}`);

      const onDisk = await readdir(path.join(cacheRoot, 'blobs'));
      if (phase === 'crashBeforeTmp') {
        assert.equal(onDisk.length, 0);
      } else {
        assert.ok(onDisk.some((name) => name.includes('.tmp.')), '应留下未 rename 的 tmp 文件');
        assert.ok(!onDisk.some((name) => name.endsWith('.blob')), 'rename 前崩溃不得产生 blob');
      }

      const recovered = await runNode(reader, [cacheRoot]);
      assert.equal(recovered.code, 0, recovered.stderr);
      const report = JSON.parse(recovered.stdout);
      assert.deepEqual(report.before.usableKeys, [], '半成品不得进入可用集合');
      assert.equal(report.firstLevel, 'MISS', '恢复后首个请求必须冷编译');
      assert.equal(report.secondLevel, 'L1');
      assert.equal(report.fingerprintsMatch, true);
      assert.equal(report.usableKeysAfter.length, 1);
      if (phase === 'crashAfterTmp') assert.ok(report.before.recoveredTmp >= 1);

      const secondReader = await runNode(reader, [cacheRoot]);
      const steady = JSON.parse(secondReader.stdout);
      assert.equal(steady.before.usableKeys.length, 1, '再次重启后已提交条目保持可用');
      assert.equal(steady.firstLevel, 'L2');
      assert.equal(steady.secondLevel, 'L1');
      assert.equal(steady.fingerprintsMatch, true);
    });
  }
});
