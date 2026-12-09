import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCacheKey, currentAbi } from '../src/index.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

export const workerScript = path.join(here, 'multi-process-worker.mjs');
export const verifierScript = path.join(here, 'multi-process-verifier.mjs');

export const MULTI_PROCESS_COMPILE_COST = {
  resolveIterations: 250,
  compileIterations: 900,
  assembleIterations: 150,
  nativeIterations: 250
};

export function identityForWorker(workerId, scenario) {
  const base = {
    functionId: 'shared-fn',
    version: 'v1',
    toolchainName: 'node',
    toolchainVersion: '20.10.0',
    toolchainTarget: 'linux-x64',
    abi: currentAbi()
  };
  if (scenario === 'shared') return { ...base, tenantId: 'mp-shared-tenant' };
  return { ...base, tenantId: `mp-tenant-${workerId}` };
}

export function expectedKeyForWorker(workerId, scenario) {
  return buildCacheKey(identityForWorker(workerId, scenario));
}

export function runNodeScript(script, args = [], { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);

    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: 1, signal: null, stdout, stderr: `${stderr}\n${error.message}` });
    });
  });
}

function parseLastJson(output) {
  const lastLine = output.trim().split(/\r?\n/).at(-1) ?? '';
  try {
    return JSON.parse(lastLine);
  } catch {
    return null;
  }
}

export async function runWorker(cacheRoot, workerId, scenario) {
  const result = await runNodeScript(workerScript, [cacheRoot, String(workerId), scenario]);
  return { ...result, report: parseLastJson(result.stdout) };
}

export function runWorkerWave(cacheRoot, count, scenario) {
  return Promise.all(Array.from({ length: count }, (_, workerId) => runWorker(cacheRoot, workerId, scenario)));
}

export async function runVerifier(cacheRoot, count) {
  const result = await runNodeScript(verifierScript, [cacheRoot, String(count)]);
  return { ...result, report: parseLastJson(result.stdout) };
}
