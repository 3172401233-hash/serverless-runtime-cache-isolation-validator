/**
 * 原生模块抽象。
 *
 * 真实运行时里 .node 扩展与进程 ABI（process.versions.modules）、libc、
 * 架构强绑定，ABI 不匹配时 dlopen 直接崩溃。这里用带 ABI 标记的模块对象
 * 忠实建模该契约：loadNativeModule 是唯一加载入口，ABI 不符即拒绝，
 * 运行时绝不依赖 try/catch 兜底“崩溃”。
 */
export class AbiMismatchError extends Error {
  constructor(expected, actual) {
    super(`原生模块 ABI 不匹配：模块按 ${expected} 编译，当前运行时为 ${actual}`);
    this.name = 'AbiMismatchError';
    this.code = 'ABI_MISMATCH';
    this.expected = expected;
    this.actual = actual;
  }
}

export function currentAbi() {
  return `node-v${process.versions.modules}-${process.platform}-${process.arch}`;
}

export function loadNativeModule(nativeModule, runtimeAbi) {
  if (!nativeModule || nativeModule.kind !== 'native-module') {
    throw new TypeError('非法原生模块描述符');
  }
  if (nativeModule.abi !== runtimeAbi) {
    throw new AbiMismatchError(nativeModule.abi, runtimeAbi);
  }
  return {
    ...nativeModule,
    loadedAt: Date.now(),
    invoke(input) {
      return `native[${nativeModule.abi}][${nativeModule.symbol?.slice(0, 8) ?? 'unknown'}](${input})`;
    }
  };
}
