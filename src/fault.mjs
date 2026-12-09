/**
 * 故障注入控制器。
 *
 * 用于复现“缓存写入中断”：
 * - throwAfterTmp：写完临时文件、尚未 rename 时进程内抛错，模拟写盘失败；
 * - crashAfterTmp / crashBeforeTmp：子进程模式下 SIGKILL 自杀，模拟真实崩溃，
 *   断电/被 OOM 杀死时 rename 与 fsync 都可能只完成一半；
 * - corruptBlob：落盘后再破坏 blob，模拟静默损坏，校验读取路径必须拒绝。
 */
export class FaultController {
  constructor(config = {}) {
    this.config = { ...config };
    this.fired = [];
  }

  maybe(phase, context = {}) {
    const action = this.config[phase];
    if (!action) return;
    this.fired.push({ phase, at: Date.now(), ...context });
    delete this.config[phase];
    if (action === 'throw') {
      const error = new Error(`注入故障：${phase} 阶段写入中断`);
      error.code = 'INJECTED_WRITE_FAULT';
      throw error;
    }
    if (action === 'crash') {
      process.kill(process.pid, 'SIGKILL');
    }
  }

  shouldCorruptBlob() {
    return this.config.corruptBlob === true;
  }
}
