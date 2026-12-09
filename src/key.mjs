import { createHash } from 'node:crypto';

/**
 * 缓存身份键。
 *
 * 隔离的根因修复点：键的输入域强制包含租户、函数、版本、工具链三元组
 * （名称/版本/目标）与原生 ABI，缺任何一维都直接抛错而不是回退到默认值，
 * 从源头杜绝“同名函数跨租户/跨版本命中旧产物”。
 */
export class CacheKeyError extends TypeError {}

const REQUIRED_STRING = ['tenantId', 'functionId', 'version', 'toolchainName', 'toolchainVersion', 'toolchainTarget', 'abi'];

export function buildCacheKey(identity) {
  for (const field of REQUIRED_STRING) {
    const value = identity[field];
    if (typeof value !== 'string' || value.length === 0) {
      throw new CacheKeyError(`缓存身份字段 ${field} 必须是非空字符串`);
    }
  }
  const canonical = JSON.stringify({
    tenant: identity.tenantId,
    fn: identity.functionId,
    ver: identity.version,
    toolchain: {
      name: identity.toolchainName,
      version: identity.toolchainVersion,
      target: identity.toolchainTarget
    },
    abi: identity.abi
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function identityKey(identity) {
  return `${identity.tenantId}/${identity.functionId}@${identity.version}`;
}

export function describeIdentity(identity) {
  return `${identityKey(identity)} tc=${identity.toolchainName}-${identity.toolchainVersion}/${identity.toolchainTarget} abi=${identity.abi}`;
}
