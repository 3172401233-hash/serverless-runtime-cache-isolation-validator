import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const acceptanceMatrix = [
  ['跨租户/跨版本/ABI 误命中为零', 'test/01 + test/08 + test/09 的 crossDimensionViolations 与身份伪造拒绝断言'],
  ['半写缓存不进入可用集合', 'test/02-half-written.test.mjs（tmp/损坏/坏索引）+ test/07-sigkill-crash.test.mjs（SIGKILL 两阶段）'],
  ['并发预热 single-flight', 'test/03-concurrency.test.mjs：12 并发仅 1 次编译'],
  ['多进程并发预热共享目录', 'test/10-multi-process-stress.test.mjs：两轮 8 个不同租户进程 + 8 个同身份进程；npm run stress:mp 可重复 10 轮'],
  ['版本回滚命中保留条目', 'test/05-restart-rollback.test.mjs：v1->v2->v1 零重编译'],
  ['缓存内存固定上限', 'test/04-memory-cap.test.mjs：usedBytes 恒 ≤ maxBytes，LRU 淘汰'],
  ['更新/淘汰不清空全量缓存', 'test/04 + test/05 + test/08：磁盘条目持续增长，旁观者指纹不变'],
  ['进程重启恢复', 'test/05 + test/07 + test/08：重启后 L2 命中、tmp 清扫、身份复核'],
  ['预热耗时 ≤ 冷启动 20%', 'test/06-performance.test.mjs：L1/L2 中位数对比冷启动中位数']
];

const child = spawn(process.execPath, ['--test', '--test-reporter=spec', 'test/**/*.test.mjs'], {
  cwd: root,
  stdio: 'inherit',
  shell: true
});

child.on('exit', (code) => {
  console.log('\n================ 验收需求 -> 校验证据 ================');
  for (const [requirement, evidence] of acceptanceMatrix) {
    console.log(`• ${requirement}\n    └─ ${evidence}`);
  }
  console.log('======================================================');
  console.log(code === 0 ? '✅ 全部验收断言通过' : `❌ 存在失败用例，退出码 ${code}`);
  process.exit(code ?? 1);
});
