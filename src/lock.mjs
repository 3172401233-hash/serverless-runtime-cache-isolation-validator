import { promises as fs } from 'node:fs';
import path from 'node:path';

export class CacheLockError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CacheLockError';
    this.code = 'CACHE_LOCK_TIMEOUT';
  }
}

const LOCK_FILENAME = 'cache.lock';
const POLL_INTERVAL_MS = 25;
const ACQUIRE_TIMEOUT_MS = 20_000;
const STALE_LOCK_MS = 60_000;

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function pidIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function readOwner(lockPath) {
  try {
    return JSON.parse(await fs.readFile(lockPath, 'utf8'));
  } catch {
    return null;
  }
}

async function removeLock(lockPath) {
  await fs.unlink(lockPath).catch(() => {});
}

export async function acquireCacheLock(rootDir, options = {}) {
  const lockPath = path.join(rootDir, LOCK_FILENAME);
  const timeoutMs = options.timeoutMs ?? ACQUIRE_TIMEOUT_MS;
  const staleAfterMs = options.staleAfterMs ?? STALE_LOCK_MS;
  const deadline = Date.now() + timeoutMs;
  let polls = 0;

  while (true) {
    let handle;
    try {
      handle = await fs.open(lockPath, 'wx');
      const owner = {
        pid: process.pid,
        token: `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
        createdAt: Date.now()
      };
      await handle.writeFile(`${JSON.stringify(owner)}\n`);
      await handle.sync();
      return {
        lockPath,
        token: owner.token,
        async release() {
          await handle.close().catch(() => {});
          const currentOwner = await readOwner(lockPath);
          if (currentOwner?.token === owner.token) await removeLock(lockPath);
        }
      };
    } catch (error) {
      await handle?.close().catch(() => {});
      if (error.code !== 'EEXIST') throw error;
    }

    const owner = await readOwner(lockPath);
    let ageMs = Number.POSITIVE_INFINITY;
    try {
      const stat = await fs.stat(lockPath);
      ageMs = Date.now() - stat.mtimeMs;
    } catch {
      ageMs = 0;
    }

    if ((owner && !pidIsAlive(owner.pid)) || ageMs > staleAfterMs) {
      await removeLock(lockPath);
      continue;
    }

    if (Date.now() >= deadline) {
      throw new CacheLockError(`获取缓存目录锁超时：${lockPath}`);
    }
    await sleep(Math.min(POLL_INTERVAL_MS * (1 + Math.floor(polls / 20)), 250));
    polls += 1;
  }
}

export async function withCacheLock(rootDir, task, options) {
  const lock = await acquireCacheLock(rootDir, options);
  try {
    return await task();
  } finally {
    await lock.release();
  }
}
