import path from 'node:path';
import { FunctionRuntime, FaultController, currentAbi } from '../src/index.mjs';

/**
 * 被 SIGKILL 的写缓存进程。
 * 用法: node crash-writer.mjs <cacheRoot> <phase>
 * phase = crashBeforeTmp | crashAfterTmp
 */
const [cacheRoot, phase] = process.argv.slice(2);
const fault = new FaultController({ [phase]: 'crash' });
const runtime = new FunctionRuntime({ cacheRoot, fault });
await runtime.start();

try {
  await runtime.invoke({
    tenantId: 'tenant-crash',
    functionId: 'fn-crash',
    version: 'v1',
    toolchainName: 'node',
    toolchainVersion: '20.10.0',
    toolchainTarget: 'linux-x64',
    abi: currentAbi()
  });
  console.log(JSON.stringify({ ok: true, unexpected: 'writer 未被杀死' }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: error.message }));
}
