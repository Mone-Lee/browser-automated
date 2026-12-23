/** 小程序步骤循环。仅用当前页证据解释前提，每个操作最多发出一次，再独立观测响应。 */
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ExecutionContext, SemanticStep } from './executor.js';
import { miniRule } from './step-rules.js';
import { miniCandidates } from './control-actions.js';
import { judgeMini } from './verdict.js';
import { JudgeUnavailableError } from './judge-errors.js';
import type { ActionRecord, AtomicAction, CheckResult, Verdict } from './types.js';

export async function executeMiniStep(step: SemanticStep, ctx: ExecutionContext) {
  const mini = ctx.port.mini!;
  const start = Date.now();
  const original = step.keyword + ' ' + step.text;
  const actions: ActionRecord[] = [];
  const checks: CheckResult[] = [];
  const source = { file: ctx.file, line: step.line, scenario: ctx.scenario, original };
  const finish = (status: Verdict, reason?: string) => ({
    execution: 'executed' as const, status, source, reason, actions, checks, durationMs: Date.now() - start,
  });
  const observe = () => {
    ctx.progress?.('读取模拟器页面');
    const page = ctx.port.observe('o' + ++ctx.counters.observation);
    ctx.observations.set(page.id, page);
    return page;
  };
  const remaining = () => {
    const budget = ctx.limits.stepMs - (Date.now() - start);
    if (budget <= 0) throw new Error('步骤超时');
    return budget;
  };
  try {
    const rule = miniRule(step.semantic, step.text);
    if (!rule || !ctx.judge) return finish('BLOCKED', '缺少小程序规则或判定服务');
    const { kind, values } = rule;
    const saved = new Map(mini.facts);
    let page = observe();
    const before = mini.snapshot!;
    const { text, nodes, visible, read } = before;
    if (mini.pageId !== undefined && mini.pageId !== before.page.pageId) throw new Error('步骤之间页面已切换');
    mini.pageId = before.page.pageId;
    const facts: Record<string, unknown> = { route: page.url, layer: !!before.layer };
    let visual = false;
    let matches = true;
    let condition = step.text;
    if (/登录已失效|请先登录|请重新登录/u.test(text.join('\n'))) throw new Error('业务登录失效');
    if (text.some(line => /^(加载中|正在加载|请稍候)/u.test(line))) throw new Error('页面尚在加载');
    if (step.text.includes('购买弹层') && !before.layer) throw new Error('当前未观测到活动弹层');
    switch (kind) {
      case 'login': {
        const business = text.filter(line => /^(订单编号|售后详情|我的订单|确认订单|收货地址|退出登录|我的账户)$/u.test(line));
        const address = nodes.find(node => /address-text/u.test(node.attribs.class) && visible(node));
        const cartBadge = nodes.find(node => /badge-count/u.test(node.attribs.class) && visible(node));
        const hasOrder = page.page?.stack.some(path => /order.*detail/iu.test(path));
        // 只记录是否存在个性化信息，地址及账号原文不进入判定或报告。
        if (address && cartBadge) {
          const personalized = read(address).some(line => line.length > 10 && /省|市|区|县/u.test(line));
          const populated = read(cartBadge).some(line => /^[1-9]\d*\+?$/u.test(line));
          /**
           * 以下条件同时满足时记录个性化页面证据：
           * 1. 页面栈含订单详情
           * 2. 页面显示具体配送地址
           * 3. 购物车显示非零件数
           */
          if (hasOrder && personalized && populated) business.push('从订单详情进入，已显示个人配送地址与购物车非零件数');
        }
        if (!business.length) throw new Error('缺少受保护的业务登录证据');
        facts.protectedContent = business;
        facts.loginPrompt = false;
        facts.testEnvironment = mini.info.environment;
        if (step.text.includes('测试环境') && !mini.info.environment) throw new Error('未确认测试项目');
        break;
      }
      case 'page':
      case 'text': {
        const items = text.filter(item => item.includes(values[0]));
        if (!items.length && kind === 'text') {
          if (before.layer) throw new Error('当前范围缺少目标文本');
          const shot = join(ctx.shotsDir, page.id + '.png');
          await mini.capture('title', shot);
          page.shot = shot;
          visual = true;
          facts.area = '原生导航栏标题';
          condition = '导航栏标题包含“' + values[0] + '”';
          break;
        }
        if (!items.length) throw new Error('入口页面特征不匹配');
        facts.text = items.map(() => values[0]);
        if (kind === 'page') ctx.entryUrl = values[0];
        break;
      }
      case 'tap': {
        if (/付款|支付|提交|下单|删除|保存|取消订单|申请退款/u.test(rule.target!)) throw new Error('该动作没有受控写入授权');
        if (rule.target === '确认' && !before.layer) throw new Error('关闭操作必须在活动弹层中执行');
        const targets = miniCandidates(page, rule, before);
        const target = targets[0];
        ctx.progress?.('等待 TypeSafe 选择控件');
        let selected;
        try {
          selected = await ctx.judge.selectMini?.(mini.redact(original), { ...page, targets }, remaining());
        } catch (error) { throw new JudgeUnavailableError(error instanceof Error ? error.message : '目标选择失败'); }
        if (selected !== target.id) throw new Error('未选出唯一控件');
        const action: AtomicAction = { type: 'click', targetId: selected };
        const box = before.boxes.get(before.targets.get(target.id)!.attribs.id)!;
        if (/^(?:button|image)$/u.test(before.targets.get(target.id)!.name)) {
          const path = join(ctx.shotsDir, page.id + '.png');
          await mini.capture(box, path);
          page.shot = path;
        }
        const record: ActionRecord = { decision: { kind: 'act', observationId: page.id, reason: original, action },
          target: { id: target.id, name: target.name, ref: target.ref }, afterObservationId: '', outcome: '结果未知，禁止重发' };
        actions.push(record);
        remaining();
        await ctx.port.act(action, page);
        await delay(500);
        // 点击触发跳转时，旧页可能先关闭弹层。只丢弃过渡帧，绝不重发动作。
        try {
          page = observe();
        } catch (error) {
          if (!(error instanceof Error) || error.message !== '观测期间页面切换') throw error;
          remaining();
          page = observe();
        }
        record.afterObservationId = page.id;
        const after = mini.snapshot!;
        mini.pageId = after.page.pageId;
        const changed = before.page.pageId !== after.page.pageId || text.join('\n') !== after.text.join('\n');
        if (!changed) throw new Error('未取得动作引起的页面变化');
        facts.pageChanged = changed;
        facts.afterRoute = page.url;
        facts.afterLayer = !!after.layer;
        facts.target = target.name;
        facts.scope = rule.scope;
        record.outcome = '已执行一次并重新观测';
        condition = '已操作指定目标且页面有响应';
        break;
      }
      default: throw new Error('缺少可核验的控件状态');
    }
    const actual = JSON.parse(mini.redact(JSON.stringify(facts)));
    page.evidence.push({ id: page.id + '-step', kind: 'page', source: visual ? 'screenshot' : 'miniprogram-step', actual });
    ctx.progress?.('等待 TypeSafe 判定');
    const check = await judgeMini(ctx.judge, mini.redact(original), page, mini.redact(condition), matches, remaining());
    if (!check) return finish('BLOCKED', '判定证据不足');
    /**
     * 同时满足以下条件时，标题截图不足以否定整页文本：
     * 1. 本次使用截图
     * 2. 预期范围是页面文本
     * 3. 局部画面未匹配
     */
    if (visual && kind === 'text' && check.status === 'FAIL') return finish('BLOCKED', '标题未匹配，局部截图不足以证明全页缺失');
    checks.push(check);
    if (check.status === 'PASS') mini.facts = saved;
    return finish(check.status === 'FAIL' && step.semantic === 'Given' ? 'BLOCKED' : check.status);
  } catch (error) {
    if (error instanceof JudgeUnavailableError) throw error;
    return finish('BLOCKED', error instanceof Error ? error.message : '模拟器操作受阻');
  }
}
