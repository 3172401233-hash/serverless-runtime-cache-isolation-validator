import { FunctionRuntime, currentAbi } from '../src/index.mjs';

/**
 * 崩溃后的读取/恢复进程：以同一 cacheRoot 启动，输出可用集合与请求级别。
 * 用法: node crash-reader.mjs <cacheRoot>
 */
const [cacheRoot] = process.argv.slice(2);
const runtime = new FunctionRuntime({ cacheRoot });
await runtime.start();

const identity = {
  tenantId: 'tenant-crash',
  functionId: 'fn-crash',
  version: 'v1',
  toolchainName: 'node',
  toolchainVersion: '20.10.0',
  toolchainTarget: 'linux-x64',
  abi: currentAbi()
};

const before = {
  usableKeys: runtime.usableKeys(),
  recoveredTmp: runtime.metrics.recoveredTmp,
  rejectedHalfWritten: runtime.metrics.rejectedHalfWritten
};
const first = await runtime.invoke(identity);
const second = await runtime.invoke(identity);
console.log(JSON.stringify({
  before,
  firstLevel: first.level,
  secondLevel: second.level,
  fingerprintsMatch: first.codeFingerprint === second.codeFingerprint,
  usableKeysAfter: runtime.usableKeys()
}));
