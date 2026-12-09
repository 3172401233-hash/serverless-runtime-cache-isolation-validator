# serverless-runtime-cache-isolation-validator

多租户函数运行时缓存隔离与崩溃安全校验器。针对“共享编译产物 / 依赖缓存 / 原生模块
但缓存未按租户、工具链、ABI 完整区分”导致的两类事故：

- 版本切换后新版本仍加载旧产物（同一版本偶发执行旧代码）；
- 缓存写入中断后，后一次请求读到半成品（含原生模块 ABI 不匹配崩溃）。

零第三方依赖，仅使用 Node.js 内置模块（`node:test`、`node:crypto`、`node:fs`）。

## 根因修复设计

### 1. 缓存键强制覆盖全部隔离维度（`src/key.mjs`）

键 = `sha256(规范化 JSON{租户, 函数, 版本, 工具链名称/版本/目标, 原生 ABI})`。
任一维度缺失即抛 `CacheKeyError`，绝不回退默认值；查找只接受完整身份，
不存在“按租户前缀找最近版本”之类的宽松路径。

### 2. 原子提交、跨进程互斥，半成品永不进入可用集合（`src/store.mjs`、`src/lock.mjs`）

L2 磁盘缓存的提交协议：

1. 写 `<key>.tmp.<pid>.<rand>` 并 `fsync`；
2. `rename` 为 `<key>.blob` 并 `fsync` 目录（rename 原子，要么旧要么新）；
3. 索引 `index.json` 同样走 tmp + fsync + rename，索引永远是完整文件。

`cache.lock` 使用 `O_EXCL` 锁文件协调多个运行时进程；启动恢复、索引提交和淘汰清扫
都在锁内重新读取并合并最新索引，避免多个进程互相覆盖 `index.json`。锁带属主 PID、
随机 token 和陈旧接管条件，SIGKILL 留下的死进程锁会在恢复时被清除。

启动恢复会清扫所有残留 tmp，逐条复核 blob 的信封校验和、每个 blob 的 sha256、
原生模块 ABI 与键身份，任何一项不符即剔除，绝不放进可用集合。

### 3. 原生模块 ABI 强校验（`src/native.mjs`、`src/compiler.mjs`）

原生模块描述符内嵌编译时 ABI，`loadNativeModule` 是唯一加载入口，
ABI 不符直接抛 `AbiMismatchError`，不依赖运行时 try/catch 兜底崩溃。

### 4. 并发预热 single-flight 与跨进程压测（`src/runtime.mjs`）

同进程内同键并发请求合并为一次编译，其余请求等待同一份产物；不同租户/版本/ABI 键不同，
互不合并、互不串用。跨进程场景由 `test/10-multi-process-stress.test.mjs` 和
`scripts/multi-process-stress.mjs` 实际启动多个 Node 进程验证共享目录。

### 5. 固定内存上限的 L1 LRU（`src/lru.mjs`）

L1 按字节记账，`usedBytes` 恒不超过 `maxBytes`，超限按最近最少使用淘汰；
被淘汰条目异步落盘（spill）到 L2，而不是丢弃或清空全量缓存。
超大条目直接拒绝，无法突破上限。

### 6. 指标与跨维度命中审计（`src/metrics.mjs`）

每次请求记录请求身份与实际命中条目的身份，报告阶段独立统计
`crossDimensionHitViolations`——健康系统必须为 0。

## 目录结构

```
src/
  key.mjs        全维度缓存键与身份校验
  lock.mjs       跨进程排他锁、陈旧锁接管
  native.mjs     ABI 标记的原生模块加载器
  lru.mjs        固定字节上限 LRU
  store.mjs      崩溃安全磁盘存储（tmp+rename+fsync、恢复与校验）
  compiler.mjs   模拟构建管线（PBKDF2 真实 CPU 成本、自描述校验信封）
  fault.mjs      故障注入（抛错 / SIGKILL / 静默损坏，一次性触发）
  metrics.mjs    指标与跨维度命中审计
  runtime.mjs    运行时编排：L1 -> L2 -> 编译，single-flight
test/
  01-isolation.test.mjs         租户/版本/工具链/ABI 零误命中
  02-half-written.test.mjs      半写、损坏、坏索引防护
  03-concurrency.test.mjs       并发预热 single-flight
  04-memory-cap.test.mjs        内存硬上限与 LRU
  05-restart-rollback.test.mjs  重启持久化、回滚、频繁更新
  06-performance.test.mjs       预热耗时 ≤ 冷启动 20%
  07-sigkill-crash.test.mjs     真实 SIGKILL 进程崩溃恢复（子进程）
  08-end-to-end.test.mjs        四场景端到端验收
  09-adversarial.test.mjs       身份伪造、悬空索引等对抗输入
  10-multi-process-stress.test.mjs     多进程并发预热与共享索引恢复
  multi-process-harness.mjs           多进程编排与身份辅助
  multi-process-worker.mjs            多进程压测工作器
  multi-process-verifier.mjs          多进程后只读/重启验证器
  crash-writer.mjs / crash-reader.mjs  SIGKILL 复现脚本
scripts/run-validation.mjs            验收需求 -> 证据矩阵
scripts/multi-process-stress.mjs      可重复多进程压力 CLI
```

## 运行

```bash
npm test             # 32 个用例的完整测试套件
npm run validate     # 测试 + 验收需求对照矩阵
npm run stress:mp    # 3 轮、每轮 8 个不同租户进程 + 8 个同身份进程
MP_ROUNDS=10 npm run stress:mp
```

## 验收标准与对应证据

| 验收要求 | 校验位置 |
| --- | --- |
| 跨租户/跨版本/ABI 误命中为零 | `01`、`08` 的 `crossDimensionViolations === 0` |
| 半写缓存不进入可用集合 | `02`（tmp/损坏/坏索引）、`07`（SIGKILL 两阶段） |
| 并发预热只编译一次 | `03`：12 并发 `compileStarted === 1` |
| 多进程共享缓存不丢索引、不串租户 | `10` 与 `stress:mp`：每轮 16 个进程，恢复后 9 个条目全部 L2 |
| 回滚命中保留条目、零重编译 | `05`：v1→v2→v1 指纹不变 |
| 内存固定上限 | `04`：`usedBytes ≤ maxBytes` 恒成立，LRU 淘汰 |
| 不靠清空全量缓存/关缓存规避 | `04`、`05`、`08`：磁盘条目持续保留，旁观者指纹不变 |
| 进程重启可恢复 | `05`、`07`、`08`：重启后 L2 命中、tmp 清扫、身份复核 |
| 预热耗时 ≤ 冷启动 20% | `06`：最终验收实测冷启动中位数 62.96ms，L1 0.07ms、L2 1.16ms，20% 预算 12.59ms |

## 模拟与真实系统的对应关系

环境无 C++ 工具链，因此原生模块以“内嵌 ABI 标记 + 加载器强校验”的纯数据对象建模，
其安全契约（ABI 不符即拒绝加载）与真实 `.node` 扩展的 `dlopen` 行为一致；
构建成本用 PBKDF2 派生产生真实的冷/热耗时差，而非 `setTimeout` 伪造。
