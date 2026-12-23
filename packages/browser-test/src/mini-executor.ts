/** 小程序步骤循环。仅用当前页证据解释前提，每个操作最多发出一次，再独立观测响应。 */
import { DomUtils } from 'htmlparser2';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ExecutionContext, SemanticStep } from './executor.js';
import { miniRows, ancestors } from './miniprogram.js';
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
    if (kind === 'order') {
      const snapshot = mini.snapshot!;
      const row = snapshot.nodes.find(node => /info-row/u.test(node.attribs.class));
      if (row && !snapshot.visible(row)) {
        mini.reveal(row);
        await delay(400);
        page = observe();
      }
    }
    const before = mini.snapshot!;
    const { text, nodes, visible, read } = before;
    const has = (value: string) => text.includes(value);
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
      case 'order': {
        const row = nodes.find(node => /info-row/u.test(node.attribs.class) && visible(node));
        const fields = row && read(row);
        if (fields?.[0] !== '订单编号' || fields[1] !== values[0]) throw new Error('当前订单编号无法核实或不匹配');
        if (!has(values[1]) || !/detail/iu.test(page.url)) throw new Error('订单详情或指定商品不匹配');
        ctx.entryUrl = '指定编号的详情页';
        facts.order = fields[1];
        facts.product = values[1];
        break;
      }
      case 'page':
      case 'text': {
        const items = text.filter(item => item.includes(values[0]));
        if (!items.length && kind === 'text') {
          if (before.layer || step.text.endsWith('按钮')) throw new Error('当前范围缺少目标文本');
          const shot = join(ctx.shotsDir, page.id + '.png');
          await mini.capture('title', shot);
          page.shot = shot;
          visual = true;
          facts.area = '原生导航栏标题';
          condition = '导航栏标题包含“' + values[0] + '”';
          break;
        }
        if (!items.length) throw new Error('入口页面特征不匹配');
        if (step.text.endsWith('按钮') && !page.targets.some(item => item.name === values[0])) throw new Error('未确认目标按钮');
        facts.text = items.map(() => values[0]);
        if (kind === 'page') ctx.entryUrl = values[0];
        break;
      }
      case 'fixed': {
        const candidates = page.targets.filter(target => target.name === values[0]);
        if (candidates.length !== 1) throw new Error('未定位唯一底部入口');
        const node = before.targets.get(candidates[0].id)!;
        const chain = [node, ...ancestors(node)];
        if (chain.some(item => item.name === 'scroll-view')) throw new Error('入口位于内容滚动区内，缺少独立固定证据');
        const scroll = nodes.filter(item => item.name === 'scroll-view' && visible(item));
        const bottom = scroll.map(item => before.boxes.get(item.attribs.id)!.bottom);
        const anchor = chain.find(item => /^(fixed|sticky)$/u.test(before.boxes.get(item.attribs.id)?.position ?? ''));
        const panel = before.boxes.get(before.layer!.attribs.id);
        if (!anchor || !panel) throw new Error('缺少固定布局或滚动前后位置证据');
        const box = before.boxes.get(node.attribs.id)!;
        if (!scroll.length || bottom.some(value => value > box.top + 1)) throw new Error('缺少滚动区与底部入口的相对位置证据');
        facts.position = before.boxes.get(anchor.attribs.id)?.position;
        facts.outsideScroll = true;
        facts.scrollBottom = bottom;
        facts.entryTop = box.top;
        facts.panelBottom = panel.bottom;
        const shot = join(ctx.shotsDir, page.id + '.png');
        await mini.capture(box, shot, true);
        page.shot = shot;
        facts.bottomGap = panel.bottom - box.bottom;
        facts.entry = values[0];
        matches = box.bottom <= panel.bottom && box.top >= panel.bottom - (panel.bottom - panel.top) / 3;
        break;
      }
      case 'spec': {
        const groups = nodes.filter(node => /(?:sku|spec|option)[-_]*(?:items|values|options)\b/iu.test(node.attribs.class));
        const options = groups.length === 1 ? groups[0].children.filter(DomUtils.isTag)
          : nodes.filter(node => /(?:sku|spec|option)[-_]*(?:item|value|option)\b/iu.test(node.attribs.class));
        if (options.length !== 1 || !has(values.at(-1)!)) throw new Error('规格分组或唯一性无法确认');
        const option = options[0];
        const group = ancestors(option).find(parent => /(?:sku|spec|option)[-_](?:list|group)/iu.test(parent.attribs.class));
        if (!visible(option) || !group) throw new Error('缺少可见规格分组');
        if (!read(group).includes(values.at(-1)!)) throw new Error('分组名称不匹配');
        if (!/active|selected|checked/iu.test(option.attribs.class) && option.attribs['aria-selected'] !== 'true') throw new Error('唯一规格未确认选中');
        const spec = read(option)[0];
        if (!spec) throw new Error('规格值为空');
        facts.group = values.at(-1);
        facts.selected = spec;
        facts.count = options.length;
        break;
      }
      case 'quantity': {
        const inputs = nodes.filter(node => node.name === 'input' && visible(node));
        if (inputs.length !== 1 || !has(values[0])) throw new Error('数量控件缺失或不唯一');
        const input = inputs[0];
        facts.quantity = before.boxes.get(input.attribs.id)?.value ?? input.attribs.value;
        if (facts.quantity == null) throw new Error('无法回读数量');
        matches = String(facts.quantity) === values[1];
        break;
      }
      case 'selection':
      case 'rows': {
        const labels = values.filter(value => !/^\d+$/u.test(value));
        const rows = miniRows(before, mini.choices.length ? mini.choices : labels);
        const names = rows.map(row => row.name);
        const selected = rows.filter(row => row.checked).map(row => row.name);
        facts.rows = rows.map(({ name, price, quantity, checked }) => ({ name, price, quantity, checked }));
        if (kind === 'selection') {
          if (rows.some(row => row.checked === undefined)) throw new Error('勾选状态不完整');
          matches = selected.includes(values[0]);
          if (step.text.includes('仅')) matches = matches && selected.length === 1;
          if (matches) saved.set('selection', { value: JSON.stringify(selected.sort()), evidence: page.id + '-step', line: step.line });
        } else if (step.text.includes('区域仅显示')) {
          const previous = mini.facts.get('selection');
          if (!previous || !has(values[0])) throw new Error('缺少选择结果或目标区域');
          const scope = ancestors(rows[0].node).find(node => /(?:goods|product|section)/iu.test(node.attribs.class) && read(node).includes(values[0]));
          if (!scope || !rows.every(row => ancestors(row.node).includes(scope))) throw new Error('无法关联区域与商品行');
          facts.region = values[0];
          facts.previous = previous;
          matches = names.length === 1 && names[0] === values[1];
          matches = matches && JSON.stringify(names) === previous.value;
        } else {
          if (!before.layer) throw new Error('未确认活动明细弹层');
          const panel = nodes.find(item => /(?:^|[-_])sheet(?: |$)/u.test(item.attribs.class) && visible(item));
          if (panel && !/地址|收货人|电话|二维码|凭证|\d{7,}/u.test(text.join(' '))) {
            const shot = join(ctx.shotsDir, page.id + '.png');
            await mini.capture(before.boxes.get(panel.attribs.id)!, shot, true);
            page.shot = shot;
          }
          const quantity = /^\d+$/u.test(values.at(-1)!) ? values.pop() : undefined;
          matches = JSON.stringify(names.sort()) === JSON.stringify(values.sort());
          if (quantity && rows.some(row => !row.quantity)) throw new Error('数量证据不足');
          if (quantity) matches = matches && rows.every(row => row.quantity === quantity);
        }
        break;
      }
      case 'tap':
      case 'check': {
        if (/付款|支付|提交|下单|删除|保存|取消订单|申请退款/u.test(rule.target!)) throw new Error('该动作没有受控写入授权');
        if (rule.target === '确认' && !before.layer) throw new Error('关闭操作必须在活动弹层中执行');
        if (kind === 'check') {
          const rows = miniRows(before, mini.choices.length ? mini.choices : values);
          for (const name of mini.choices) {
            const candidates = rows.filter(row => row.name === name);
            if (candidates.length !== 1 || candidates[0].disabled !== false) throw new Error('待选项不可用或无法确认可选状态');
          }
          const row = rows.find(item => item.name === rule.target)!;
          const control = row.control;
          if (!control || !visible(control)) throw new Error('未定位可见勾选控件');
          const id = page.id + '-check';
          before.targets.set(id, control);
          page.targets = [{ id, ref: id, name: row.name, role: 'checkbox', checked: row.checked, visible: true }];
          facts.before = rows.map(({ name, checked }) => ({ name, checked }));
        }
        const targets = miniCandidates(page, rule, before);
        const target = targets[0];
        if (kind === 'check' && target.checked !== false) throw new Error('勾选前状态不明确或已选中');
        ctx.progress?.('等待 TypeSafe 选择控件');
        let selected;
        try {
          selected = await ctx.judge.selectMini?.(mini.redact(original), { ...page, targets }, remaining());
        } catch (error) { throw new JudgeUnavailableError(error instanceof Error ? error.message : '目标选择失败'); }
        if (selected !== target.id) throw new Error('未选出唯一控件');
        const action: AtomicAction = kind === 'check' ? { type: 'set-checked', targetId: selected, checked: true } : { type: 'click', targetId: selected };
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
        if (!changed && kind !== 'check') throw new Error('未取得动作引起的页面变化');
        if (kind === 'check') {
          const rows = miniRows(after, mini.choices);
          if (!rows.find(row => row.name === rule.target)?.checked) throw new Error('未核实目标选中');
          facts.after = rows.map(({ name, checked }) => ({ name, checked }));
        }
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
