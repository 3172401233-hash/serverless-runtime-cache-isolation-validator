import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  runVerifier,
  runWorkerWave
} from '../test/multi-process-harness.mjs';

const rounds = Number(process.env.MP_ROUNDS ?? 3);
const workers = Number(process.env.MP_WORKERS ?? 8);
const startedAt = performance.now();
const results = [];

for (let round = 1; round <= rounds; round += 1) {
  const cacheRoot = await mkdtemp(path.join(tmpdir(), 'fr-mp-cli-'));
  const roundStartedAt = performance.now();
  const uniqueWave = await runWorkerWave(cacheRoot, workers, 'unique');
  const sharedWave = await runWorkerWave(cacheRoot, workers, 'shared');
  const verification = await runVerifier(cacheRoot, workers);
  const report = verification.report;
  const ok =
    uniqueWave.every((worker) => worker.code === 0 && worker.report?.ok) &&
    sharedWave.every((worker) => worker.code === 0 && worker.report?.ok) &&
    verification.code === 0 &&
    report?.ok === true &&
    report.indexedEntries === workers + 1 &&
    report.unique.every((entry) => entry.level === 'L2') &&
    report.shared.level === 'L2' &&
    report.violations === 0 &&
    report.temporaryCount === 0 &&
    report.lockPresent === false;

  const result = {
    round,
    cacheRoot,
    elapsedMs: Number((performance.now() - roundStartedAt).toFixed(2)),
    uniqueWorkers: uniqueWave.length,
    sharedWorkers: sharedWave.length,
    uniqueFailed: uniqueWave.filter((worker) => worker.code !== 0 || !worker.report?.ok).length,
    sharedFailed: sharedWave.filter((worker) => worker.code !== 0 || !worker.report?.ok).length,
    indexedEntries: report?.indexedEntries ?? null,
    crossDimensionViolations: report?.violations ?? null,
    temporaryFiles: report?.temporaryCount ?? null,
    lockLeft: report?.lockPresent ?? null,
    ok
  };
  results.push(result);
  console.log(JSON.stringify(result));
  await rm(cacheRoot, { recursive: true, force: true });
}

const totalMs = Number((performance.now() - startedAt).toFixed(2));
if (results.every((result) => result.ok)) {
  console.log(`MULTI_PROCESS_STRESS_OK rounds=${rounds} workers=${workers} totalMs=${totalMs}`);
  process.exit(0);
}
console.error(`MULTI_PROCESS_STRESS_FAILED rounds=${rounds} totalMs=${totalMs}`);
process.exit(1);
