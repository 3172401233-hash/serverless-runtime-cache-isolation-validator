import { createHash, pbkdf2Sync } from 'node:crypto';
import { currentAbi } from './native.mjs';

/**
 * 模拟真实的函数构建管线：依赖解析 -> 编译 -> 依赖缓存装配 -> 原生模块编译。
 *
 * 每一步都是 CPU 工作（PBKDF2 派生），让冷启动与缓存预热存在真实可测的
 * 耗时差，而不是简单 setTimeout。产物为自描述信封：
 * - 携带完整缓存身份，读取侧复核“谁的产物”；
 * - 每个 blob 带 sha256 校验和，半成品/损坏文件必然校验失败；
 * - 原生模块内嵌 ABI 标记，加载侧强校验。
 */
const DEFAULT_COST = {
  resolveIterations: 8000,
  compileIterations: 30000,
  assembleIterations: 4000,
  nativeIterations: 8000
};

function derive(label, identity, iterations) {
  const material = `${label}|${JSON.stringify(identity)}|${identity.sourceHash ?? ''}`;
  return createHash('sha256')
    .update(createHash('sha512').update(material).digest())
    .update(createHash('sha256').update(`${iterations}`).digest())
    .digest('hex');
}

function pbkdf(label, iterations) {
  return pbkdf2Sync(label, label, iterations, 32, 'sha512').toString('hex');
}

function checksum(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export async function compileFunction(identity, sourceSpec, options = {}) {
  const cost = { ...DEFAULT_COST, ...(options.compileCost ?? {}) };
  const work = [
    pbkdf(`resolve:${identity.tenantId}/${identity.functionId}`, cost.resolveIterations),
    pbkdf(`compile:${identity.version}`, cost.compileIterations),
    pbkdf(`assemble:${identity.toolchainName}`, cost.assembleIterations)
  ];
  if (sourceSpec.usesNativeModule) {
    work.push(pbkdf(`native:${identity.abi}`, cost.nativeIterations));
  }
  await Promise.all(work);

  const codeBlob = {
    kind: 'compiled-code',
    code: derive('code', identity, cost.compileIterations),
    entrypoint: sourceSpec.entrypoint ?? 'handler'
  };
  const dependencyBlob = {
    kind: 'dependency-cache',
    lockfileHash: sourceSpec.lockfileHash ?? derive('lockfile', identity, 1),
    packages: (sourceSpec.dependencies ?? []).map((name) => `${name}@${identity.toolchainVersion}`)
  };
  let nativeBlob = null;
  if (sourceSpec.usesNativeModule) {
    nativeBlob = {
      kind: 'native-module',
      abi: identity.abi,
      symbol: derive('native-symbol', identity, cost.nativeIterations)
    };
  }

  const payload = { codeBlob, dependencyBlob, nativeBlob };
  return {
    schemaVersion: 1,
    identity: { ...identity },
    sourceHash: sourceSpec.sourceHash ?? derive('source', identity, 1),
    builtAt: Date.now(),
    builtWithAbi: currentAbi(),
    blobs: {
      code: { data: codeBlob, sha256: checksum(codeBlob) },
      dependencies: { data: dependencyBlob, sha256: checksum(dependencyBlob) },
      native: nativeBlob ? { data: nativeBlob, sha256: checksum(nativeBlob) } : null
    },
    envelopeSha256: null
  };
}

export function sealEnvelope(envelope) {
  const body = {
    schemaVersion: envelope.schemaVersion,
    identity: envelope.identity,
    sourceHash: envelope.sourceHash,
    builtAt: envelope.builtAt,
    builtWithAbi: envelope.builtWithAbi,
    blobs: envelope.blobs
  };
  return { ...body, envelopeSha256: checksum(body) };
}
