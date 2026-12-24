/** 把开发者工具的页面结构、真实布局和元素读数合并为单次观测，定位器只留在本地。 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { basename, join } from 'node:path';
import { parseDocument, DomUtils } from 'htmlparser2';
import { type BrowserPort } from './browser.js';
import type { SemanticStep } from './executor.js';
import type { Observation, ObservationTarget } from './types.js';
import { connectDevtools, type MiniPage } from './wechatide.js';

type Node = ReturnType<typeof DomUtils.getElementsByTagName>[number];
interface Box {
  id: string;
  top: number; left: number; right: number; bottom: number;
  display: string; visibility: string; opacity: string; position: string;
  'pointer-events': string;
  'z-index': string;
  disabled?: boolean; checked?: boolean; value?: string;
}

/** 本次运行共用项目连接，每个场景重新采集选择状态。 */
export interface MiniSession {
  info: Record<string, string>;
  begin(steps: SemanticStep[]): string | undefined;
  redact(text: string): string;
  snapshot?: MiniSnapshot;
  choices: string[];
  pageId?: number;

  reveal(node: Node): void;
  capture(box: Box | 'title', path: string, panel?: boolean): Promise<void>;
  facts: Map<string, { value: string; evidence: string; line: number }>;
}

/** 未脱敏原文只在当前观测内使用，不能整体写入报告或发给判定服务。 */
export interface MiniSnapshot {
  page: MiniPage;
  nodes: Node[];
  boxes: Map<string, Box>;
  text: string[];
  layer?: Node;
  targets: Map<string, Node>;
  read(node: Node): string[];
  visible(node: Node): boolean;
}

const overlays = '.popup,.mask,.dialog,.van-popup,.t-popup,.overlay,.modal,.drawer,.action-sheet,.van-overlay,.loading-mask';
const split = (value: string | number) => String(value).split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
const elements = (xml: string) => DomUtils.getElementsByTagName('*', parseDocument(xml, { xmlMode: true }).children);
const label = (node: Node) => DomUtils.textContent(node).trim();
function selectorOf(node: Node) {
  const id = node.attribs.id;
  if (!id || !/^[\w-]+$/u.test(id)) throw new Error('节点缺少稳定编号');
  return '[id="' + id + '"]';
}

export function ancestors(node: Node) {
  const result: Node[] = [];
  for (let parent = node.parent; parent && DomUtils.isTag(parent); parent = parent.parent) result.push(parent);
  return result;
}
const within = (node: Node, parent: Node) => node === parent || ancestors(node).includes(parent);

export function createMiniPort(project?: string): BrowserPort {
  const ide = connectDevtools(project);
  const runtime = <T>(action: string) => ide.call<T>('automation_runtime_info', '--action', action);
  const systemInfo = () => runtime<{systemInfo: {result: {windowWidth: number; windowHeight: number; statusBarHeight: number; screenHeight: number; SDKVersion: string}}}>('systemInfo').systemInfo.result;
  let system = systemInfo();
  const element = (selector: string, action: string, ...args: string[]) => ide.call<string>('automation_element_action', '--selector', selector, '--action', action, ...args);
  const count = (selector: string) => ide.call<{ elements: unknown[] }>('automation_page_action', '--action', 'querySelectorAll', '--selector', selector).elements.length;
  let words: string[] = [];
  let latest: Observation | undefined;
  const mini: MiniSession = {
    info: { project: basename(ide.path), skill: ide.skillVersion, versionRelation: ide.versionRelation, sdk: system.SDKVersion, build: 'unavailable', ide: 'unavailable', login: '已登录', permission: 'unavailable' },
    reveal(node) {
      const scroll = ancestors(node).find(parent => parent.name === 'scroll-view');
      const snapshot = mini.snapshot!;
      const box = snapshot.boxes.get(node.attribs.id);
      if (!scroll || !box) throw new Error('无法确认滚动区域');
      const selector = selectorOf(scroll);
      if (count(selector) !== 1 || ide.current().pageId !== snapshot.page.pageId) throw new Error('滚动目标已变化');
      latest = undefined;
      element(selector, 'scrollTo', '--x', '0', '--y', String(Math.max(0, Math.round(box.top - system.windowHeight / 2))));
    },
    async capture(box, path, panel) {
      const dir = await mkdtemp(join(tmpdir(), 'mini-shot-'));
      try {
        const file = join(dir, 'window.jpg');
        const { imageWidth, imageHeight } = ide.call<{ imageWidth: number; imageHeight: number }>('simulator_screenshot', '--path', file);
        const x = imageWidth / system.windowWidth;
        const y = imageHeight / system.screenHeight;
        if (box === 'title') {
          const top = Math.floor((system.statusBarHeight || 0) * y);
          const width = Math.floor(imageWidth * 0.52);
          await sharp(file).extract({ left: Math.floor((imageWidth - width) / 2), top, width, height: Math.ceil(44 * y) }).png().toFile(path);
          return;
        }
        const width = Math.floor((box.right - box.left) * x);
        const height = Math.floor((box.bottom - box.top) * y);
        const oversized = width > 400 || height > 110;
        if (!panel && oversized) throw new Error('截图超出控件范围');
        const left = Math.ceil(box.left * x);
        const top = Math.ceil((box.top + system.screenHeight - system.windowHeight) * y);
        await sharp(file).extract({ left, top, width: Math.min(width, imageWidth - left), height: Math.min(height, imageHeight - top) }).png().toFile(path);
      } finally { await rm(dir, { recursive: true, force: true }); }
    },
    choices: [], facts: new Map(),
    redact: text => text.replace(/[A-Za-z]*\d{8,}/gu, value => '***' + value.slice(-4)),
    begin(steps) {
      latest = undefined;
      mini.snapshot = undefined;
      mini.choices = steps.flatMap(step => /^勾选“/u.test(step.text) ? [step.text.slice(3, -1)] : []);
      mini.pageId = undefined;
      mini.facts.clear();
      words = [...new Set(steps.flatMap(step => Array.from(step.text.matchAll(/[“"]([^”"]+)[”"]/gu), match => match[1])))];
      const given = steps.filter(step => step.semantic === 'Given');
      if (!given.some(step => /位于|详情页|弹层|页面包含/u.test(step.text))) return '缺少小程序入口页面特征';
      if (steps[0].semantic !== 'Given') return '必须先核验入口';
    },
  };

  if (process.env.BROWSER_TEST_MINIPROGRAM_TEST_PROJECT === ide.path) mini.info.environment = '已确认测试项目';

  /** 只传经过字符集约束的节点编号，查询全局弹层以覆盖页面树外的挂载点。 */
  function layout(nodes: Node[]) {
    const ids = nodes.map(node => node.attribs.id).filter(Boolean);
    if (ids.length > 3000) throw new Error('页面节点超出单次观测范围');
    // 组件内部的布局编号不含渲染前缀，元素操作仍使用完整编号。重复短编号不参与映射。
    const aliases = new Map<string, string>();
    const selectors = [overlays];
    for (const node of nodes) {
      const id = node.attribs.id;
      if (!id || !/^[\w-]+$/u.test(id)) continue;
      const inner = id.split('--').at(-1)!;
      if (inner === id) {
        selectors.push('#' + id);
        continue;
      }
      const host = ancestors(node).find(item => item.attribs.is && item.attribs.id);
      if (!host || !/^[\w-]+$/u.test(host.attribs.id)) continue;
      if (aliases.has(inner) || ids.includes(inner)) throw new Error('组件内部编号不唯一');
      aliases.set(inner, id);
      selectors.push('#' + host.attribs.id + ' >>> #' + inner);
    }
    const selector = selectors.join(',');
    const source = `function(){return new Promise(resolve=>wx.createSelectorQuery().selectAll(${JSON.stringify(selector)}).fields({
      id:true,rect:true,size:true,properties:["disabled","checked","value"],
      computedStyle:["display","visibility","position","opacity","pointer-events","z-index"]
    }).exec(a=>resolve(JSON.stringify(a[0])))) }`;
    const raw = ide.call<{result: {result: string}}>('automation_evaluate', '--fn-source', source).result.result;
    const boxes = JSON.parse(raw) as Box[];
    for (const box of boxes) box.id = aliases.get(box.id) ?? box.id;
    return new Map(boxes.map(box => [box.id, box]));
  }

  function observe(id: string): Observation {
    const page = ide.current();
    if (latest?.page?.pageId !== page.pageId) system = systemInfo();
    const stack = runtime<{pageStack: MiniPage[]}>('pageStack').pageStack.map(item => item.path);
    let nodes = elements(element('page', 'outerWxml'));
    let boxes = layout(nodes);
    const displayed = (box: Box) => ![box.display === 'none', box.visibility === 'hidden', Number(box.opacity) === 0, box.right <= 0,
      box.bottom <= 0, box.top >= system.windowHeight, box.left >= system.windowWidth, box.right <= box.left, box.bottom <= box.top].some(Boolean);
    const visible = (node: Node) => {
      const box = boxes.get(node.attribs.id);
      return !!box && displayed(box);
    };
    const outside = [...boxes.values()].filter(box => displayed(box) && !nodes.some(node => node.attribs.id === box.id));
    if (outside.length) {
      // 只在层级明确时操作最上层。遮罩和内容须属于同一根节点。
      const ranked = outside.filter(box => Number.isFinite(Number(box['z-index'])))
        .sort((a, b) => Number(b['z-index']) - Number(a['z-index']));
      const top = ranked[0] ?? outside[0];
      if (ranked.length > 1 && ranked[1]['z-index'] === top['z-index']) throw new Error('多个弹层的层级相同');
      const root = top.id;
      if (!/^[\w-]+$/u.test(root) || count('#' + root) !== 1) throw new Error('全局弹层无法唯一定位');
      nodes = elements(element('#' + root, 'outerWxml'));
      const unbound = outside.filter(box => !nodes.some(node => node.attribs.id === box.id));
      if (unbound.length) {
        const lower = ranked.slice(1);
        if (!lower.length || lower.some(box => box.position !== 'fixed')) throw new Error('无法确认底层遮挡范围');
        const covered = new Set<string>();
        for (const box of lower) {
          if (!/^[\w-]+$/u.test(box.id)) throw new Error('遮罩缺少有效编号');
          for (const item of elements(element('#' + box.id, 'outerWxml'))) covered.add(item.attribs.id);
        }
        if (unbound.some(box => !covered.has(box.id))) throw new Error('存在无法归属的遮罩');
      }
      boxes = layout(nodes);
    }
    const layers = nodes.filter(node => /(?:^|[- ])(?:popup|dialog|modal|drawer|action-sheet)(?: |$)/u.test(node.attribs.class) && visible(node));
    const layer = layers.at(-1) ?? (outside.length ? nodes[0] : undefined);
    if (layer && layers.some(other => !within(layer, other))) throw new Error('活动弹层不唯一');
    if (layer) nodes = nodes.filter(node => within(node, layer));
    const cache = new Map<Node, string[]>();
    const read = (node: Node) => {
      const cached = cache.get(node);
      if (cached) return cached;
      const selector = selectorOf(node);
      if (count(selector) !== 1) throw new Error('节点无法唯一回读');
      const lines = split(element(selector, 'text'));
      cache.set(node, lines);
      return lines;
    };
    const text = layer ? read(layer) : split(element('page', 'text'));
    const targets = new Map<string, Node>();
    const list: ObservationTarget[] = [];
    for (const node of nodes.filter(visible)) {
      const box = boxes.get(node.attribs.id)!;
      const input = ['input', 'textarea'].includes(node.name);
      let name = input ? node.attribs.placeholder ?? '' : label(node);
      // 部分组件的文字节点不包含正文，按可点击容器回读首行标签。
      if (!name && /(?:^|[-_])entry(?: |$)/iu.test(node.attribs.class)) {
        const rows = node.children.filter(DomUtils.isTag).filter(child => /(?:^|[-_])row(?: |$)/iu.test(child.attribs.class));
        if (rows.length) continue;
        name = read(node)[0] ?? '';
      }
      if (!name && /(?:^|[-_])row(?: |$)/iu.test(node.attribs.class)) {
        const parent = DomUtils.getParent(node);
        if (parent && DomUtils.isTag(parent)) {
          if (/(?:^|[-_])entry(?: |$)/iu.test(parent.attribs.class)) name = read(node)[0] ?? '';
        }
      }
      if (!input && !words.includes(name)) continue;
      if (node.name !== 'button' && ancestors(node).some(parent => parent.name === 'button')) continue;
      if (!input && node.name !== 'button') {
        const children = node.children.filter(DomUtils.isTag);
        if (children.some(child => label(child) === name && visible(child))) continue;
      }
      const disabled = [box.disabled, node.attribs['aria-disabled'] === 'true', box['pointer-events'] === 'none', /disabled/u.test(node.attribs.class)].some(Boolean);
      const targetId = id + '-t' + list.length;
      targets.set(targetId, node);
      list.push({ id: targetId, name, ref: targetId, role: input ? 'textbox' : node.name, visible: true, disabled, checked: box.checked,
        value: input ? box.value : undefined });
    }
    if (JSON.stringify(ide.current()) !== JSON.stringify(page)) throw new Error('观测期间页面切换');
    const pageInfo = { path: page.path, pageId: page.pageId, stack };
    const facts = { ...pageInfo, layer: !!layer, matches: text.filter(value => words.includes(value)), controls: list.map(item => item.name) };
    mini.snapshot = { page, nodes, boxes, text, layer, targets, read, visible };
    latest = { id, url: page.path, page: pageInfo, capturedAt: new Date().toISOString(), targets: list,
      capture: { probeFailed: false, rowsTruncated: true, targetsTruncated: false, textTruncated: true },
      evidence: [{ id: id + '-page', kind: 'page', source: 'miniprogram', actual: facts }] };
    return latest;
  }

  return {
    mini, observe, async handoff() { return false; },
    close() { latest = undefined; mini.snapshot = undefined; mini.facts.clear(); },
    act(action, observation) {
      if (observation !== latest || !mini.snapshot) throw new Error('观测已失效');
      if (!['click', 'set-checked'].includes(action.type) || !('targetId' in action)) throw new Error('不支持此小程序动作');
      const before = mini.snapshot;
      const node = before.targets.get(action.targetId);
      if (!node) throw new Error('目标不属于当前观测');
      const selector = selectorOf(node);
      const fresh = observe(observation.id + '-check');
      const current = mini.snapshot;
      let target = fresh.targets.find(item => current.targets.get(item.id)?.attribs.id === node.attribs.id);
      if (action.type === 'set-checked') {
        const control = current.nodes.find(item => item.attribs.id === node.attribs.id);
        if (!control || control.attribs.src !== node.attribs.src) throw new Error('勾选控件已变化');
        if (!current.visible(control) || control.attribs.class !== node.attribs.class) throw new Error('勾选控件已不可用');
        target = observation.targets.find(item => item.id === action.targetId);
      }
      if (!target || target.disabled) throw new Error('控件已替换或禁用');
      if (action.type !== 'set-checked' && fresh.targets.filter(item => item.name === target.name).length !== 1) throw new Error('目标不再唯一');
      // 轮播页码变化不影响目标，其余文本变化仍中止操作。
      const stable = (snapshot: MiniSnapshot) => snapshot.text.filter(line => !/^\d+\/\d+$/u.test(line)).join('\n');
      if (JSON.stringify(current.page) !== JSON.stringify(before.page) || stable(current) !== stable(before)) throw new Error('页面内容变化，停止操作');
      const box = current.boxes.get(node.attribs.id)!;
      if ([box.top < 0, box.left < 0, box.right > system.windowWidth, box.bottom > system.windowHeight].some(Boolean)) throw new Error('目标超出可操作范围');
      if (JSON.stringify(box) !== JSON.stringify(before.boxes.get(node.attribs.id)) || count(selector) !== 1) throw new Error('控件状态变化或定位不唯一');
      if (JSON.stringify(ide.current()) !== JSON.stringify(before.page)) throw new Error('当前页已切换');
      if (/付款|支付|提交|下单/u.test(target.name)) throw new Error('未授权提交');
      latest = undefined;
      element(selector, 'tap');
      return '已发送一次操作';
    },
  };
}

/** 从重复行容器读取字段；无法证明列表完整时，不对集合或缺失项下结论。 */
export function miniRows(snapshot: MiniSnapshot, labels: string[] = []) {
  const { nodes, visible, read, boxes } = snapshot;
  const rows = nodes.filter(node => /(?:goods|product|sku|item|list)[-_\w]*(?:item|row|card|box)(?:$| )/iu.test(node.attribs.class));
  const choiceRows = nodes.filter(node => /(?:^|[-_])row(?: |$)/iu.test(node.attribs.class) &&
    nodes.some(child => within(child, node) && /checkbox|radio|check-icon/iu.test(child.attribs.class ?? child.name)));
  const roots = choiceRows.length ? choiceRows : rows.filter(node => !ancestors(node).some(parent => rows.includes(parent)));
  if (!roots.length || roots.some(node => !visible(node))) throw new Error('列表行未完整显示');
  if (nodes.some(node => /virtual|load-more/iu.test(node.attribs.class))) throw new Error('未确认列表完整范围');
  return roots.map(node => {
    const lines = read(node);
    const descendants = nodes.filter(child => within(child, node));
    const control = descendants.find(child => /^(checkbox|radio)$/u.test(child.name) || /(?:checkbox|radio|check-icon)/iu.test(child.attribs.class));
    const box = control && boxes.get(control.attribs.id);
    const state = control?.attribs['aria-checked'];
    const icon = control?.attribs.src?.split('?')[0].split('/').at(-1) ?? '';
    let checked = box?.checked ?? (state === 'true' ? true : state === 'false' ? false : undefined);
    if (/[-_](?:default|unchecked|unselected)\./iu.test(icon)) checked = false;
    if (/[-_](?:checked|selected|active|chosen)\./iu.test(icon)) checked = true;
    const disabled = control ? box?.disabled || /disabled/iu.test([control.attribs.class, icon, node.attribs.class].join(' ')) : undefined;
    const price = lines.join('').match(/[￥¥]\s*\d+(?:\.\d+)?/u)?.[0];
    const quantity = lines.join(' ').match(/[xX×]\s*(\d+)/u)?.[1];
    const title = descendants.find(child => /(?:goods|product)[-_](?:name|title)/iu.test(child.attribs.class));
    const matched = labels.filter(value => lines.includes(value));
    if (matched.length > 1) throw new Error('同一行出现多个候选名称');
    const titleText = title ? label(title) : '';
    return { node, lines, name: matched[0] ?? (titleText || lines[0]), checked, disabled, price, quantity, control };
  });
}
