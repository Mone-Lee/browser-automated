/**
 * run 入口：串联场景隔离、入口前提检查、逐步执行、结果汇总与报告落盘。
 * 单个场景失败或阻塞后，其余步骤记为未执行；每个场景重新进入已确认入口并清空观测引用，不继承上个场景的结论。
 */
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserPort } from './browser.js';
import { declaredEntries, validAddress } from './feature-address.js';
import { executeStep, originOf, prepareStepIntents, type ExecutionContext, type SemanticStep } from './executor.js';
import type { ParsedFeature } from './feature.js';
import type { ModelClient } from './model.js';
import type { JudgeClient } from './typesafe-judge.js';
import { JudgeUnavailableError } from './judge-errors.js';
import { createRunDirectory, writeReport } from './report.js';
import type { EntryEnvironment, EvidenceRecord, FeatureResult, Observation, ScenarioResult, StepIntent, StepResult, Verdict } from './types.js';

export interface RunOptions {
  /** 延迟创建驱动，入口校验失败时不启动会话。 */
  port: BrowserPort | (() => BrowserPort);
  entry?: string;
  /** 仅接受同一文件版本和场景范围的已确认报告。 */
  reuseEntry?: FeatureResult;
  confirmEntry?: boolean;
  /** 由调用方注入当前 AI；CLI 使用本地请求文件交回发起任务的 Agent。 */
  model?: ModelClient;
  /** 可选的 TypeSafe 判定客户端；缺失或调用失败时由 model 中的当前 Agent 兜底。 */
  judge?: JudgeClient;
  /** feature 文件内容摘要，写入结果便于核对运行的是哪一版。 */
  digest: string;
  /** 运行目录的父目录，CLI 默认使用调用目录下的 .browser-test/artifacts。 */
  runsDirectory: string;
  /** 复现命令中展示的 feature 路径。 */
  featureArgument: string;
  /** 仅在入口与前提成立时允许继续执行独立步骤。 */
  continueOnFailure?: boolean;
  /** 每步限制；默认 10 次动作、60 秒、20 轮决策。 */
  limits?: { maxActions?: number; stepMs?: number; maxRounds?: number };
  log?: (line: string) => void;
}

const EVIDENCE_TEXT_LIMIT = 2000;
const EVIDENCE_ROWS_LIMIT = 50;

/** And 继承最近一个 Given/When/Then 的语义；开头的 And 无法确定所属阶段，返回 undefined。 */
function withSemantics(steps: ParsedFeature['scenarios'][number]['steps']): SemanticStep[] | undefined {
  const result: SemanticStep[] = [];
  let current: SemanticStep['semantic'] | undefined;
  for (const step of steps) {
    if (step.keyword !== 'And') current = step.keyword;
    if (!current) return undefined;
    result.push({ ...step, semantic: current });
  }
  return result;
}

/**
 * 场景入口预检
 * 只解析已选范围，按原始行号绑定历史选择。所有冲突在首个动作前集中展示。
 */
function resolveEntries(feature: ParsedFeature, options: RunOptions) {
  const previous = options.reuseEntry;
  const lines = feature.scenarios.map(item => item.line);
  const previousLines = previous?.scenarios?.map(item => item?.line);
  const sameScope = JSON.stringify(previousLines) === JSON.stringify(lines);
  const stale = !sameScope || previous?.featureDigest !== options.digest;
  return feature.scenarios.map((scenario, index) => {
    const steps = withSemantics(scenario.steps);
    const environment: EntryEnvironment = { source: 'missing' };
    try {
      if (!steps) throw new Error('步骤以 And 开头，无法确定所属阶段');
      const urls = steps.flatMap(step => step.semantic === 'Given' ? declaredEntries(step.text) : []);
      const candidates = new Map(urls.map(url => [new URL(url).href, url]));
      const declared = urls[0];
      environment.declaredUrl = declared;
      if (new Set(urls.map(originOf)).size > 1) throw new Error('同一场景出现多个应用入口，暂不支持跨应用');
      if (previous && stale) throw new Error('历史报告的文件摘要或场景范围已变化，请重新选择入口');
      const saved = previous?.scenarios[index]?.environment;
      if (previous && !saved?.selectedUrl) throw new Error('历史报告缺少已选择的入口，请重新选择');
      if (saved && !validAddress(saved.selectedUrl)) throw new Error('历史报告的入口地址无效');
      if (saved && originOf(saved.actualUrl ?? '') !== originOf(saved.selectedUrl!)) throw new Error('历史入口缺少同源落点，请重新选择');
      const selected = options.entry ?? saved?.selectedUrl ?? declared;
      if (selected === undefined) throw new Error('场景缺少已确认的入口地址，请使用 --entry');
      if (!validAddress(selected)) throw new Error('运行入口地址无效，请提供完整 HTTP(S) 地址');
      environment.selectedUrl = selected;
      environment.source = options.entry !== undefined ? 'explicit' : saved ? 'confirmed' : 'feature';
      const changed = saved?.selectedUrl && new URL(saved.selectedUrl).href !== new URL(selected).href;
      const conflict = declared && !candidates.has(new URL(selected).href);
      /**
       * 以下任一情况需要本次明确确认：
       * 1. 文件给出多个候选
       * 2. 本次入口与文件声明不同
       * 3. 本次入口与历史环境不同
       */
      if (candidates.size > 1 || conflict || changed) {
        if (!options.entry || !options.confirmEntry) {
          throw new Error(`入口冲突：文件 ${urls.join('、') || '无'}，历史 ${saved?.selectedUrl ?? '无'}，本次 ${selected}。请核对写入范围并通过 --entry 和 --confirm-entry 明确选择`);
        }
      }
      return { steps, environment };
    } catch (error) {
      return { steps, environment, reason: error instanceof Error ? error.message : String(error) };
    }
  });
}

/** 证据只保留判定所需的内容，避免整页文本撑大 result.json。 */
function compactEvidence(observation: Observation, evidenceId: string): EvidenceRecord | undefined {
  const item = observation.evidence.find(entry => entry.id === evidenceId);
  if (!item) return undefined;
  let actual = item.actual;
  if (typeof actual === 'string' && actual.length > EVIDENCE_TEXT_LIMIT) actual = `${actual.slice(0, EVIDENCE_TEXT_LIMIT)}…（已截断）`;
  if (Array.isArray(actual) && actual.length > EVIDENCE_ROWS_LIMIT) actual = actual.slice(0, EVIDENCE_ROWS_LIMIT);
  return { id: item.id, observationId: observation.id, source: item.source, actual, shot: observation.shot };
}

/** 按 FAIL > BLOCKED > PASS 汇总。 */
function overall(statuses: Verdict[]): Verdict {
  return statuses.includes('FAIL') ? 'FAIL' : statuses.includes('BLOCKED') ? 'BLOCKED' : 'PASS';
}

/** 输出当前阶段并每隔十五秒提示等待状态；完成或异常时清理计时器，避免上一阶段继续报进度。 */
async function trackProgress<T>(label: string, log: (line: string) => void, task: (progress: (message: string) => void) => Promise<T>): Promise<T> {
  const started = Date.now();
  let phase = '开始执行';
  let updated = started;
  const progress = (message: string) => {
    phase = message;
    updated = Date.now();
    log(`${label} ${message}`);
  };
  progress(phase);
  const timer = setInterval(() => {
    if (Date.now() - updated >= 15_000) log(`${label} 仍在${phase}（已耗时 ${Math.floor((Date.now() - started) / 1000)} 秒；尚未返回结果）`);
  }, 15_000);
  timer.unref();
  try { return await task(progress); } finally { clearInterval(timer); }
}

/** 运行一个已解析的 feature，写出 result.json、report.md、trace.log 与 shots/，返回结果与运行目录。 */
export async function runFeature(feature: ParsedFeature, options: RunOptions): Promise<{ result: FeatureResult; directory: string }> {
  const directory = await createRunDirectory(options.runsDirectory);
  const tracePath = join(directory, 'trace.log');
  const authState: string[] = [];
  const trace = (line: string) => {
    if (line.startsWith('auth-state-')) authState.push(line);
    appendFileSync(tracePath, `${new Date().toISOString()} ${line}\n`);
  };
  const log = (line: string) => {
    trace(`progress ${line}`);
    options.log?.(line);
  };
  // 请求文件用完即删；把每次回复与请求摘要留在运行目录，事后能还原 Agent 当时返回了什么。
  const exchangesPath = join(directory, 'agent-exchanges.jsonl');
  const model: ModelClient | undefined = options.model && {
    async json(system, input, timeoutMs) {
      const data = (input ?? {}) as { step?: unknown; scenario?: unknown; steps?: unknown[]; observation?: { observationId?: unknown } };
      const request = { step: data.step, scenario: data.scenario, steps: data.steps?.length, observationId: data.observation?.observationId };
      try {
        const reply = await options.model!.json(system, input, timeoutMs);
        appendFileSync(exchangesPath, `${JSON.stringify({ at: new Date().toISOString(), request, reply })}\n`, { mode: 0o600 });
        return reply;
      } catch (error) {
        appendFileSync(exchangesPath, `${JSON.stringify({ at: new Date().toISOString(), request, error: error instanceof Error ? error.message : String(error) })}\n`, { mode: 0o600 });
        throw error;
      }
    },
  };
  log(`开始执行流程：共 ${feature.scenarios.length} 个场景`);
  const observations = new Map<string, Observation>();
  const counters = { observation: 0 };
  const intentCache = new Map<string, Pick<StepIntent, 'kind' | 'scope' | 'conditions'>>();
  const limits = { maxActions: options.limits?.maxActions ?? 10, stepMs: options.limits?.stepMs ?? 60_000, maxRounds: options.limits?.maxRounds ?? 20 };
  const scenarios: ScenarioResult[] = [];
  const plans = resolveEntries(feature, options);
  const confirmedEntryUrls = [...new Set(plans.flatMap(plan => plan.environment.selectedUrl ?? []))];
  const conflicts = plans.some(plan => plan.reason);
  for (const [index, plan] of plans.entries()) {
    const item = feature.scenarios[index];
    log(`第 ${item.line} 行「${item.title}」：${plan.reason ?? plan.environment.selectedUrl}（${plan.environment.source}）`);
  }
  let port: BrowserPort | undefined;
  let intentsPrepared = false;
  // 判定服务不可用后不再继续：后续步骤与场景都记为未执行，避免部分结果混入不同判定方式。
  let abortReason: string | undefined;

  for (const [scenarioIndex, scenario] of feature.scenarios.entries()) {
    const label = `[场景 ${scenarioIndex + 1}/${feature.scenarios.length}「${scenario.title}」]`;
    const { steps, environment, reason } = plans[scenarioIndex];
    const identity = { title: scenario.title, line: scenario.line, environment };
    if (abortReason) {
      const skipped = scenario.steps.map((item): StepResult => ({ source: { file: feature.file, scenario: scenario.title, line: item.line, original: `${item.keyword} ${item.text}` }, execution: 'not-run', reason: abortReason! }));
      scenarios.push({ ...identity, status: 'BLOCKED', steps: skipped });
      log(`${label} 未执行：${abortReason}`);
      continue;
    }
    log(`${label} 开始，共 ${scenario.steps.length} 个步骤`);
    trace(`scenario ${scenario.title} (line ${scenario.line})`);
    const notRun = (step: { keyword: string; text: string; line: number }, reason: string): StepResult => ({
      source: { file: feature.file, scenario: scenario.title, line: step.line, original: `${step.keyword} ${step.text}` }, execution: 'not-run', reason,
    });
    const blockReason = reason ?? (conflicts ? '所选范围内有入口未确认，未启动执行' : undefined);
    if (blockReason) {
      const first = scenario.steps[0];
      const blocked: StepResult = { source: { file: feature.file, scenario: scenario.title, line: first.line, original: `${first.keyword} ${first.text}` }, execution: 'executed', status: 'BLOCKED', durationMs: 0, reason: blockReason, actions: [], checks: [] };
      log(`${label} 执行受阻 BLOCKED：${blockReason}；其余 ${scenario.steps.length - 1} 个步骤未执行`);
      scenarios.push({ ...identity, status: 'BLOCKED', steps: [blocked, ...scenario.steps.slice(1).map(step => notRun(step, blockReason))] });
      continue;
    }

    // 同一 feature 的步骤意图只在首个可执行场景前批量预热一次，避免各场景重复请求模型。
    // 预检通过后复用同一批场景，不再次从步骤推断地址。
    if (!intentsPrepared && model) {
      intentsPrepared = true;
      const items = plans.flatMap((plan, index) => plan.steps!.map(step => ({ step, scenario: feature.scenarios[index].title })));
      await trackProgress(`${label} [准备步骤]`, log, async progress => {
        progress('等待当前 Agent 批量解释步骤');
        await prepareStepIntents(items, model!, intentCache, limits.stepMs, trace);
      });
      log(`${label} 步骤准备完成，开始逐步执行`);
    }
    port ??= typeof options.port === 'function' ? options.port() : options.port;
    const context: ExecutionContext = {
      port, environment, model, judge: options.judge, file: feature.file, scenario: scenario.title,
      shotsDir: join(directory, 'shots'), trace, observations, counters, limits, intentCache,
      confirmedEntryUrls,
    };
    const results: StepResult[] = [];
    let stopped: string | undefined;
    for (const [stepIndex, step] of steps!.entries()) {
      const stepLabel = `${label} [步骤 ${stepIndex + 1}/${steps!.length}，第 ${step.line} 行] ${step.keyword} ${step.text}`;
      if (stopped) {
        results.push(notRun(step, stopped));
        log(`${stepLabel} 未执行：${stopped}`);
        continue;
      }
      const started = Date.now();
      let result: StepResult;
      try {
        result = await trackProgress(stepLabel, log, progress => {
          context.progress = progress;
          context.model = model && {
            async json(system, input, timeoutMs) {
              progress('等待当前 Agent 解释或判定');
              const reply = await model!.json(system, input, timeoutMs);
              progress('处理当前 Agent 返回的结果');
              return reply;
            },
          };
          return executeStep(step, context);
        });
      } catch (error) {
        if (!(error instanceof JudgeUnavailableError)) throw error;
        abortReason = `TypeSafe 判定服务不可用，已中止本次运行：${error.message}`;
        result = { source: { file: feature.file, scenario: scenario.title, line: step.line, original: `${step.keyword} ${step.text}` }, execution: 'executed', status: 'BLOCKED', durationMs: Date.now() - started, reason: abortReason, actions: [], checks: [] };
      }
      results.push(result);
      if (result.execution === 'executed') {
        log(`${stepLabel} ${result.status === 'PASS' ? '执行成功' : result.status === 'FAIL' ? '执行失败' : '执行受阻'} ${result.status}（${(result.durationMs / 1000).toFixed(1)} 秒）${result.reason ? `：${result.reason}` : ''}`);
        if (abortReason) stopped = abortReason;
        else if (result.status !== 'PASS') {
          /**
           * 满足任一条件时停止后续步骤：
           * 1. 未要求继续
           * 2. 业务前提不成立
           * 3. 入口尚未核验
           */
          if (!options.continueOnFailure || step.semantic === 'Given' || !context.entryReady) {
            stopped = `同场景第 ${step.line} 行${result.status === 'FAIL' ? '断言失败' : '被阻塞'}`;
          }
        }
      }
    }
    const status = overall(results.flatMap(item => item.execution === 'executed' ? [item.status] : []));
    scenarios.push({ ...identity, status, steps: results });
    log(`${label} 场景结束 ${status}；通过 ${results.filter(item => item.execution === 'executed' && item.status === 'PASS').length}/${results.length}，未执行 ${results.filter(item => item.execution === 'not-run').length}`);
  }

  // 除检查引用的证据外，动作执行后的观测也要保留 URL，便于还原多动作步骤的中间状态。
  const referenced = new Set(scenarios.flatMap(item => item.steps.flatMap(step => step.execution === 'executed'
    ? [...step.checks.flatMap(check => check.evidenceIds), ...step.actions.map(action => `${action.afterObservationId}-url`)]
    : [])));
  const evidence = [...observations.values()].flatMap(observation => [...referenced].filter(id => id.startsWith(`${observation.id}-`)).flatMap(id => compactEvidence(observation, id) ?? []));
  const result: FeatureResult = {
    feature: feature.file,
    featureDigest: options.digest,
    environment: plans[0].environment,
    authState,
    platform: 'web',
    runtime: 'browser',
    dataMode: 'real',
    status: overall(scenarios.map(item => item.status)),
    scenarios,
    evidence,
    rerun: `browser-test run ${options.featureArgument}${options.entry ? ' --entry ' + JSON.stringify(options.entry) : ''}${options.reuseEntry ? ' --reuse-entry ' + JSON.stringify(join(directory, 'result.json')) : ''}${options.continueOnFailure ? ' --continue-on-failure' : ''}`,
  };
  await writeReport(directory, result);
  return { result, directory };
}
