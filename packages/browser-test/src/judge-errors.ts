/**
 * 判定服务不可用的专用错误：run 只依赖 TypeSafe 时，任何一次服务调用失败都不能静默降级或改由其他途径判定，
 * 执行器与 run 据此中止整次运行并说明原因，保证结果不会因为兜底路径不同而不一致。
 */
export class JudgeUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JudgeUnavailableError';
  }
}
