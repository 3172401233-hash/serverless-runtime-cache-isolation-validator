import { FunctionRuntime } from '../src/index.mjs';
import { identityForWorker, MULTI_PROCESS_COMPILE_COST } from './multi-process-harness.mjs';

const [cacheRoot, workerIdRaw, scenario = 'unique'] = process.argv.slice(2);
const workerId = Number(workerIdRaw);
const identity = identityForWorker(workerId, scenario);

try {
  const runtime = new FunctionRuntime({
    cacheRoot,
    compileCost: MULTI_PROCESS_COMPILE_COST
  });
  await runtime.start();
  const result = await runtime.invoke(identity);
  console.log(JSON.stringify({
    ok: true,
    workerId,
    scenario,
    key: result.key,
    level: result.level,
    fingerprint: result.codeFingerprint,
    identity: result.identity,
    compileStarted: runtime.metrics.compileStarted
  }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, workerId, scenario, error: error.message, stack: error.stack }));
  process.exitCode = 1;
}
