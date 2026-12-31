/**
 * 运行产物：把一次 run 的结果落盘为 result.json（机器可读，含动作链与证据）和 report.md（人读，汇总用例状态并列出步骤）。
 * trace.log 与 shots/ 由执行过程直接写入，这里只负责结果文件，保证每个证据编号都能在报告中找到实际观测。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FeatureResult, StepResult } from './types.js';

/** 目录名使用本地时间 YYYYMMDD-HHmm；同一分钟重复运行追加序号，避免覆盖上一次产物。 */
export async function createRunDirectory(base: string, now = new Date()): Promise<string> {
  const pad = (value: number) => String(value).padStart(2, '0');
  const name = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  await mkdir(base, { recursive: true });
  for (let index = 0; ; index += 1) {
    const directory = join(base, index ? `${name}-${index + 1}` : name);
    try {
      await mkdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    await mkdir(join(directory, 'shots'));
    return directory;
  }
}

/** 单行步骤摘要：状态、原文行号与原文。 */
function stepLine(step: StepResult): string {
  if (step.execution === 'not-run') return `- ⏭ 未执行 · 第 ${step.source.line} 行 \`${step.source.original}\`：${step.reason}`;
  return `- ${step.status === 'PASS' ? '✅' : step.status === 'FAIL' ? '❌' : '⛔'} ${step.status} · 第 ${step.source.line} 行 \`${step.source.original}\`${step.reason ? `：${step.reason}` : ''}`;
}

/** 渲染报告：按场景统计三种结果状态，再列出各场景步骤（含未执行步骤）。 */
function renderReport(result: FeatureResult): string {
  const counts = { PASS: 0, FAIL: 0, BLOCKED: 0 };
  for (const scenario of result.scenarios) counts[scenario.status] += 1;
  const lines = [`# ${result.feature}`, '', `结果：**${result.status}**（用例：PASS ${counts.PASS}，FAIL ${counts.FAIL}，BLOCKED ${counts.BLOCKED}）　平台：${result.platform}　数据模式：${result.dataMode}（仅页面验证）`, ''];
  lines.push(`文件摘要：\`${result.featureDigest}\``, '');
  for (const scenario of result.scenarios) {
    const env = scenario.environment ?? result.environment;
    lines.push(`## ${scenario.title}（${scenario.status}）`, '',
      `第 ${scenario.line} 行，声明 ${env.declaredUrl ?? '无'}，选择 ${env.selectedUrl ?? '无'}（${env.source}），实际 ${env.actualUrl ?? '未知'}`, '',
      ...scenario.steps.map(stepLine), '');
  }
  lines.push(`环境：入口 ${result.environment.declaredUrl ?? '未声明'}，实际 ${result.environment.actualUrl ?? '未知'}`, `复现：\`${result.rerun}\``, '');
  return lines.join('\n');
}

/** 写入 result.json 与 report.md。 */
export async function writeReport(directory: string, result: FeatureResult): Promise<void> {
  await writeFile(join(directory, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
  await writeFile(join(directory, 'report.md'), renderReport(result));
}
