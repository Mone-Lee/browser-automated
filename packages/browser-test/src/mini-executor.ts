/** 小程序步骤循环。仅用当前页证据解释前提，每个操作最多发出一次，再独立观测响应。 */
import { DomUtils } from 'htmlparser2';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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
  /**
   * 步骤观测与截图
   * 按观测编号保存操作前后的可视区域。敏感页面只保留结构化证据。
   */
  const observe = async () => {
    ctx.progress?.('读取模拟器页面');
    const page = await ctx.port.observe('o' + ++ctx.counters.observation);
    ctx.observations.set(page.id, page);
    if (!mini.snapshot?.allowScreenshot) {
      ctx.trace(`observe ${page.id} 跳过敏感页面截图`);
      return page;
    }
    const path = join(ctx.shotsDir, page.id + '.png');
    try {
      await mini.capture(path);
      page.shot = path;
      ctx.trace(`observe ${page.id} shot=${path}`);
    } catch (error) {
      if (error instanceof Error && error.message === '观测期间页面切换') throw error;
      ctx.trace(`observe ${page.id} 可视区域截图失败`);
    }
    return page;
  };
  const remaining = () => {
    const budget = ctx.limits.stepMs - (Date.now() - start);
    if (budget <= 0) throw new Error('步骤超时');
    return budget;
  };
  let visualDir: string | undefined;
  try {
    const rule = miniRule(step.semantic, step.text);
    if (!rule) return finish('BLOCKED', '小程序执行器不支持该步骤句式');
    if (!ctx.judge) return finish('BLOCKED', '小程序判定服务不可用');
    const { kind, values } = rule;
    const saved = new Map(mini.facts);
    let page = await observe();
    if (kind === 'order') {
      const snapshot = mini.snapshot!;
      const row = snapshot.nodes.find(node => /info-row/u.test(node.attribs.class));
      if (row && !snapshot.visible(row)) {
        mini.reveal(row);
        await delay(400);
        page = await observe();
      }
    }
    const before = mini.snapshot!;
    const { text, nodes, visible, read } = before;
    const has = (value: string) => text.includes(value);
    if (mini.pageId !== undefined && mini.pageId !== before.page.pageId) throw new Error('步骤之间页面已切换');
    mini.pageId = before.page.pageId;
    const facts: Record<string, unknown> = { route: page.url, layer: !!before.layer };
    // 仅在本地证据能完整覆盖步骤时跳过模型判定。
    let local = false;
    let visual: Parameters<typeof mini.capture>[1];
    let matches = true;
    let condition = step.text;
    if (/登录已失效|请先登录|请重新登录/u.test(text.join('\n'))) throw new Error('业务登录失效');
    if (text.some(line => /^(加载中|正在加载|请稍候)/u.test(line))) throw new Error('页面尚在加载');
    if (step.text.includes('购买弹层') && !before.layer) throw new Error('当前未观测到活动弹层');
    switch (kind) {
      case 'route':
        if (step.semantic === 'Given') ctx.entryUrl = values[0];
        matches = page.url === values[0];
        local = true;
        break;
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
        const plain = /^页面(?:包含|显示)“[^”]+”$/u.test(step.text);
        const amount = plain && /^[¥￥]\d+(?:\.\d+)?$/u.test(values[0]);
        const amounts = amount ? text.flatMap(item => item.match(/[¥￥]\d+(?:\.\d+)?/gu) ?? []) : [];
        const items = amount
          ? amounts.filter(item => item.slice(1) === values[0].slice(1))
          : text.filter(item => item.includes(values[0]));
        if (plain && !items.length) {
          const parts = before.inlineText(values[0]);
          if (parts) {
            facts.text = [parts.join('')];
            facts.fragments = parts;
            local = true;
            break;
          }
          if (amount) throw new Error('当前范围未取得完整金额或同一可见容器内的同行金额片段');
        }
        if (!items.length && kind === 'text') {
          if (before.layer || step.text.endsWith('按钮')) throw new Error('当前范围缺少目标文本');
          visual = 'title';
          facts.area = '原生导航栏标题';
          condition = '导航栏标题包含“' + values[0] + '”';
          break;
        }
        if (!items.length) throw new Error('入口页面特征不匹配');
        if (step.text.endsWith('按钮') && !page.targets.some(item => item.name === values[0])) throw new Error('未确认目标按钮');
        facts.text = amount ? items : items.map(() => values[0]);
        local = amount || (plain && has(values[0]));
        if (kind === 'page') ctx.entryUrl = values[0];
        break;
      }
      case 'fixed': {
        const candidates = page.targets.filter(target => target.name === values[0]);
        if (!candidates.length && !has(values[0])) {
          const footer = nodes.filter(visible).find(node => /(?:^| )(?:bottom-|footer)/iu.test(node.attribs.class) && node.name !== 'button');
          if (!footer || !before.layer) throw new Error('未覆盖完整弹层底部');
          const panel = nodes.find(node => ancestors(node).includes(before.layer!) && node.children.includes(footer));
          if (!panel || !visible(panel)) throw new Error('未定位弹层主体');
          const area = before.boxes.get(panel.attribs.id)!;
          const heights = nodes.filter(node => node.name === 'scroll-view').map(node => {
            const box = before.boxes.get(node.attribs.id);
            const height = mini.scrollHeight(node);
            if (!box || !Number.isFinite(height)) throw new Error('无法证明内容完整');
            return { content: height, viewport: box.bottom - box.top };
          });
          if (heights.some(item => item.content > item.viewport + 1)) throw new Error('弹层仍有未覆盖的滚动内容');
          if (/地址|收货人|电话|二维码|凭证|\d{7,}/u.test(text.join(' '))) throw new Error('弹层含敏感信息，无法安全截图');
          if (nodes.some(node => /canvas|video|web-view/u.test(node.name))) throw new Error('弹层含不可读取的内容');
          visual = area;
          facts.heights = heights;
          facts.panel = { top: area.top, bottom: area.bottom };
          facts.entryTextFound = false;
          facts.footer = read(footer);
          condition = '完整弹层底部可见“' + values[0] + '”入口，缺少入口则条件不成立';
          matches = false;
          break;
        }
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
          const quantity = /^\d+$/u.test(values.at(-1)!) ? values.pop() : undefined;
          matches = JSON.stringify(names.sort()) === JSON.stringify(values.sort());
          if (quantity && rows.some(row => !row.quantity)) throw new Error('数量证据不足');
          if (quantity) matches = matches && rows.every(row => row.quantity === quantity);
        }
        break;
      }
      case 'tap':
      case 'check':
      case 'fill': {
        if (/付款|支付|提交|下单|删除|保存|取消订单|申请退款/u.test(rule.target!)) throw new Error('该动作没有受控写入授权');
        if (rule.target === '确认' && !before.layer) throw new Error('关闭操作必须在活动弹层中执行');
        if (kind === 'check') {
          const rows = miniRows(before, mini.choices.length ? mini.choices : values);
          for (const name of mini.choices) {
            const candidates = rows.filter(row => row.name === name);
            if (candidates.length !== 1 || candidates[0].disabled !== false) throw new Error('待选项不可用或无法确认可选状态');
          }
          const matching = rows.filter(item => item.name === rule.target);
          if (matching.length !== 1) throw new Error('未定位唯一待选项');
          const row = matching[0];
          if (row.disabled !== false) throw new Error('无法确认待选项可用');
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
        // 带位置或业务范围的点击、部分匹配的输入框仍需模型确认。
        if (kind === 'tap') local = /^点击“[^”]+”$/u.test(step.text);
        if (kind === 'fill') local = target.name === rule.target;
        if (kind === 'check') local = true;
        if (!local) {
          ctx.progress?.('等待 TypeSafe 选择控件');
          let selected;
          try {
            selected = await ctx.judge.selectMini?.(mini.redact(original), { ...page, shot: undefined, targets }, remaining());
          } catch (error) { throw new JudgeUnavailableError(error instanceof Error ? error.message : '目标选择失败'); }
          if (selected !== target.id) throw new Error('未选出唯一控件');
        }
        const action: AtomicAction = kind === 'fill' ? { type: 'fill', targetId: target.id, value: values[1] }
          : kind === 'check' ? { type: 'set-checked', targetId: target.id, checked: true } : { type: 'click', targetId: target.id };
        const record: ActionRecord = { decision: { kind: 'act', observationId: page.id, reason: original, action },
          target: { id: target.id, name: target.name, ref: target.ref }, afterObservationId: '', outcome: '结果未知，禁止重发' };
        actions.push(record);
        remaining();
        ctx.progress?.('复核控件并执行操作');
        await ctx.port.act(action, page);
        await delay(500);
        // 点击触发跳转时，旧页可能先关闭弹层。只丢弃过渡帧，绝不重发动作。
        try {
          page = await observe();
        } catch (error) {
          if (!(error instanceof Error) || error.message !== '观测期间页面切换') throw error;
          remaining();
          page = await observe();
        }
        record.afterObservationId = page.id;
        const after = mini.snapshot!;
        mini.pageId = after.page.pageId;
        if (kind === 'fill') {
          const input = miniCandidates(page, rule, after)[0];
          if (local && input.name !== target.name) throw new Error('输入框名称已变化');
          if (input.value !== values[1]) throw new Error('输入回读不匹配');
          facts.value = input.value;
        } else {
          const changed = before.page.pageId !== after.page.pageId || text.join('\n') !== after.text.join('\n');
          if (!changed && kind !== 'check') throw new Error('未取得动作引起的页面变化');
          if (kind === 'check') {
            const rows = miniRows(after, mini.choices);
            const matching = rows.filter(row => row.name === rule.target);
            if (matching.length !== 1 || !matching[0].checked) throw new Error('未核实目标选中');
            facts.after = rows.map(({ name, checked }) => ({ name, checked }));
          }
          facts.pageChanged = changed;
          facts.afterRoute = page.url;
          facts.afterLayer = !!after.layer;
        }
        facts.target = target.name;
        facts.scope = rule.scope;
        record.outcome = '已执行一次并重新观测';
        condition = kind === 'fill' ? '输入值与原文一致' : '已操作指定目标且页面有响应';
        break;
      }
      default: throw new Error('缺少可核验的控件状态');
    }
    const actual = JSON.parse(mini.redact(JSON.stringify(facts)));
    page.evidence.push({ id: page.id + '-step', kind: 'page', source: visual ? 'screenshot' : 'miniprogram-step', actual });
    let check: CheckResult | undefined;
    if (local && !visual) {
      remaining();
      check = { conditionId: 'c1', status: matches ? 'PASS' : 'FAIL', by: 'rule', actual, evidenceIds: [page.id + '-step'] };
    } else {
      ctx.progress?.('等待 TypeSafe 判定');
      // 本地排查用的整屏截图不随判定请求发送。
      let shot: string | undefined;
      if (visual) {
        visualDir = await mkdtemp(join(tmpdir(), 'mini-judge-'));
        shot = join(visualDir, 'region.png');
        await mini.capture(shot, visual);
      }
      check = await judgeMini(ctx.judge, mini.redact(original), { ...page, shot }, mini.redact(condition), matches, remaining());
    }
    if (!check) return finish('BLOCKED', '判定证据不足');
    /**
     * 同时满足以下条件时，标题判定不足以否定整页文本：
     * 1. 本次使用截图
     * 2. 预期范围是页面文本
     * 3. 局部画面未匹配
     */
    if (visual && kind === 'text' && check.status === 'FAIL') return finish('BLOCKED', '标题未匹配，仅核对导航栏不足以证明全页缺失');
    checks.push(check);
    if (check.status === 'PASS') mini.facts = saved;
    return finish(check.status === 'FAIL' && step.semantic === 'Given' ? 'BLOCKED' : check.status);
  } catch (error) {
    if (error instanceof JudgeUnavailableError) throw error;
    return finish('BLOCKED', error instanceof Error ? error.message : '模拟器操作受阻');
  } finally {
    if (visualDir) await rm(visualDir, { recursive: true, force: true });
  }
}
