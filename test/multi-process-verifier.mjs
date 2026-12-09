import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { FunctionRuntime } from '../src/index.mjs';
import { identityForWorker, MULTI_PROCESS_COMPILE_COST } from './multi-process-harness.mjs';

const [cacheRoot, countRaw = '8'] = process.argv.slice(2);
const count = Number(countRaw);

try {
  const runtime = new FunctionRuntime({
    cacheRoot,
    compileCost: MULTI_PROCESS_COMPILE_COST
  });
  await runtime.start();

  const unique = [];
  for (let workerId = 0; workerId < count; workerId += 1) {
    const result = await runtime.invoke(identityForWorker(workerId, 'unique'));
    unique.push({ level: result.level, fingerprint: result.codeFingerprint, key: result.key });
  }

  const shared = await runtime.invoke(identityForWorker(0, 'shared'));
  const blobNames = await readdir(path.join(cacheRoot, 'blobs'));
  const rootNames = await readdir(cacheRoot);
  const temporaryCount =
    blobNames.filter((name) => name.includes('.tmp.')).length +
    rootNames.filter((name) => name.startsWith('index.json.tmp.')).length;

  console.log(JSON.stringify({
    ok: true,
    indexedEntries: runtime.usableKeys().length,
    unique,
    shared: {
      level: shared.level,
      fingerprint: shared.codeFingerprint,
      key: shared.key
    },
    violations: runtime.metrics.crossDimensionHitViolations().length,
    temporaryCount,
    lockPresent: rootNames.includes('cache.lock')
  }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: error.message, stack: error.stack }));
  process.exitCode = 1;
}
