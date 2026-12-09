/**
 * 运行时指标与跨维度命中审计。
 *
 * 每次请求记录解析出的完整身份与命中层级，报告阶段直接统计
 * “命中条目的身份维度是否与请求一致”，作为跨租户/跨版本/ABI
 * 零误命中的独立证据，而不只依赖调用方自觉。
 */
export class Metrics {
  constructor() {
    this.requests = [];
    this.compileStarted = 0;
    this.compileErrors = 0;
    this.hitsL1 = 0;
    this.hitsL2 = 0;
    this.misses = 0;
    this.rejectedHalfWritten = 0;
    this.rejectedCorrupt = 0;
    this.recoveredTmp = 0;
    this.abiRejected = 0;
    this.evictionsL1 = 0;
    this.duplicateCompileMerged = 0;
    this.coldDurations = [];
    this.warmDurations = [];
  }

  recordRequest(record) {
    this.requests.push(record);
    if (record.level === 'L1') this.hitsL1++;
    else if (record.level === 'L2') this.hitsL2++;
    else if (record.level === 'MISS') this.misses++;
    if (record.reason === 'HALF_WRITTEN') this.rejectedHalfWritten++;
    if (record.reason === 'CORRUPT') this.rejectedCorrupt++;
    if (record.reason === 'ABI_REJECTED') this.abiRejected++;
    if (record.durationMs !== undefined) {
      if (record.level === 'MISS') this.coldDurations.push(record.durationMs);
      else this.warmDurations.push(record.durationMs);
    }
  }

  /**
   * 审计每一次命中：返回命中身份与请求身份在任一隔离维度上不一致的记录。
   * 健康系统必须返回空数组。
   */
  crossDimensionHitViolations() {
    const violations = [];
    for (const record of this.requests) {
      if (!record.identity || !record.entryIdentity || record.level === 'MISS') continue;
      const requested = record.identity;
      const served = record.entryIdentity;
      for (const field of ['tenantId', 'functionId', 'version', 'toolchainName', 'toolchainVersion', 'toolchainTarget', 'abi']) {
        if (requested[field] !== served[field]) {
          violations.push({ requested, served, field, level: record.level });
          break;
        }
      }
    }
    return violations;
  }

  summary() {
    const median = (values) => {
      if (values.length === 0) return 0;
      const sorted = [...values].sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)];
    };
    return {
      totalRequests: this.requests.length,
      hitsL1: this.hitsL1,
      hitsL2: this.hitsL2,
      misses: this.misses,
      compileStarted: this.compileStarted,
      compileErrors: this.compileErrors,
      duplicateCompileMerged: this.duplicateCompileMerged,
      rejectedHalfWritten: this.rejectedHalfWritten,
      rejectedCorrupt: this.rejectedCorrupt,
      recoveredTmp: this.recoveredTmp,
      abiRejected: this.abiRejected,
      evictionsL1: this.evictionsL1,
      crossDimensionViolations: this.crossDimensionHitViolations().length,
      coldMedianMs: median(this.coldDurations),
      warmMedianMs: median(this.warmDurations)
    };
  }
}
