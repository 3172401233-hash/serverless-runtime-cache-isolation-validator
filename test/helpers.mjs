import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { FunctionRuntime } from '../src/index.mjs';
import { currentAbi } from '../src/index.mjs';

export function makeIdentity(overrides = {}) {
  return {
    tenantId: overrides.tenantId ?? 'tenant-a',
    functionId: overrides.functionId ?? 'fn-hello',
    version: overrides.version ?? 'v1.0.0',
    toolchainName: overrides.toolchainName ?? 'node',
    toolchainVersion: overrides.toolchainVersion ?? '20.10.0',
    toolchainTarget: overrides.toolchainTarget ?? 'linux-x64',
    abi: overrides.abi ?? currentAbi()
  };
}

export async function makeRuntime(options = {}) {
  const cacheRoot = options.cacheRoot ?? await mkdtemp(path.join(tmpdir(), 'fr-iso-'));
  const runtime = new FunctionRuntime({
    cacheRoot,
    maxCacheBytes: options.maxCacheBytes ?? 256 * 1024,
    runtimeAbi: options.runtimeAbi,
    compileCost: options.compileCost ?? {
      resolveIterations: 1000,
      compileIterations: 4000,
      assembleIterations: 500,
      nativeIterations: 1000
    },
    ...options
  });
  await runtime.start();
  return { runtime, cacheRoot, cleanup: async () => rm(cacheRoot, { recursive: true, force: true }) };
}

export function withChangedAbi(identity, abiLabel) {
  return { ...identity, abi: abiLabel };
}
