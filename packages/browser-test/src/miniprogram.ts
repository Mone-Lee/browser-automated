/** 把开发者工具的页面结构、真实布局和元素读数合并为单次观测，定位器只留在本地。 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { basename, join } from 'node:path';
import { parseDocument, DomUtils } from 'htmlparser2';
import { waitForHandoff, type BrowserPort } from './browser.js';
import type { SemanticStep } from './executor.js';
import type { Observation, ObservationTarget } from './types.js';
import { connectDevtools, type MiniPage } from './wechatide.js';

type Node = ReturnType<typeof DomUtils.getElementsByTagName>[number];
/** 控件边界相对于页面可用窗口，截图时再换算为整屏像素。 */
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
  scrollHeight(node: Node): number;
  /** 默认保存完整视口，指定区域仅用于生成临时判定图片。 */
  capture(path: string, region?: Box | 'title'): Promise<void>;
  facts: Map<string, { value: string; evidence: string; line: number }>;
}

/** 未脱敏原文只在当前观测内使用，不能整体写入报告或发给判定服务。 */
export interface MiniSnapshot {
  page: MiniPage;
  /** 整屏截图需同时检查弹层和底层页面。 */
  allowScreenshot: boolean;
  nodes: Node[];
  boxes: Map<string, Box>;
  text: string[];
  layer?: Node;
  /** 目标编号只在本次观测内有效，跨观测复核需使用节点自身的编号。 */
  targets: Map<string, Node>;
  read(node: Node): string[];
  /** 只返回同一可见容器中从左到右紧邻的文本片段，不跨行拼接。 */
  inlineText(expected: string): string[] | undefined;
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
    scrollHeight(node) {
      const selector = selectorOf(node);
      if (count(selector) !== 1) throw new Error('滚动区域不唯一');
      return Number(element(selector, 'scrollHeight'));
    },
    /**
     * 模拟器可视区域截图
     * 本地报告保留当前整屏画面。视觉判定只截取标题或弹层，优先复用同一次观测的截图。
     */
    async capture(path, region) {
      const snapshot = mini.snapshot;
      if (!snapshot || !latest) throw new Error('截图缺少当前观测');
      if (!region && !snapshot.allowScreenshot) throw new Error('当前页面不允许保存整屏截图');
      const dir = await mkdtemp(join(tmpdir(), 'mini-shot-'));
      try {
        const file = latest.shot ?? join(dir, 'window.jpg');
        if (!latest.shot) {
          ide.call('simulator_screenshot', '--path', file);
          if (JSON.stringify(ide.current()) !== JSON.stringify(snapshot.page)) throw new Error('观测期间页面切换');
        }
        const image = sharp(file);
        if (!region) {
          await image.png().toFile(path);
          return;
        }
        const { width: imageWidth, height: imageHeight } = await image.metadata();
        const x = imageWidth / system.windowWidth;
        const y = imageHeight / system.screenHeight;
        if (region === 'title') {
          const top = Math.floor((system.statusBarHeight || 0) * y);
          const width = Math.floor(imageWidth * 0.52);
          await image.extract({ left: Math.floor((imageWidth - width) / 2), top, width, height: Math.ceil(44 * y) }).png().toFile(path);
          return;
        }
        const box = region;
        const width = Math.floor((box.right - box.left) * x);
        const height = Math.floor((box.bottom - box.top) * y);
        const left = Math.ceil(box.left * x);
        // 用屏幕与可用窗口的高度差估算页面顶部在整屏图中的偏移。
        const top = Math.ceil((box.top + system.screenHeight - system.windowHeight) * y);
        await image.extract({ left, top, width: Math.min(width, imageWidth - left), height: Math.min(height, imageHeight - top) }).png().toFile(path);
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
      if (!given.some(step => /本次小程序页面为|位于|详情页|弹层|页面包含/u.test(step.text))) return '缺少小程序入口路由或页面特征';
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

  /**
   * 页面观测
   * 结合页面结构、控件位置和可见性，识别当前弹层，生成页面快照和候选操作目标。
   * 有活动弹层时，只在弹层内查找目标，避免选中被遮挡的底层控件。
   */
  async function observe(id: string): Promise<Observation> {
    const page = ide.current();
    // 同一页面的独立读数并行获取，观测结束后仍复核页面身份。
    const [history, xml, content, dimensions] = await Promise.all([
      ide.read<{pageStack: MiniPage[]}>('automation_runtime_info', '--action', 'pageStack'),
      ide.read<string>('automation_element_action', '--selector', 'page', '--action', 'outerWxml'),
      ide.read<string>('automation_element_action', '--selector', 'page', '--action', 'text'),
      ide.read<{systemInfo: {result: typeof system}}>('automation_runtime_info', '--action', 'systemInfo'),
    ]);
    system = dimensions.systemInfo.result;
    const stack = history.pageStack.map(item => item.path);
    let nodes = elements(xml);
    let boxes = layout(nodes);
    const pageText = split(content);
    // 弹层可能只遮住部分页面，切换节点范围前先检查底层内容。
    const sensitive = /地址|收货人|电话|二维码|凭证|密码|验证码|\d{7,}/u;
    /**
     * 满足任一条件时，节点视为不可见：
     * 1. 节点不参与布局
     * 2. 节点被设为隐藏
     * 3. 节点完全透明
     * 4. 右边缘位于窗口左边界或更左侧
     * 5. 下边缘位于窗口上边界或更上方
     * 6. 上边缘位于窗口下边界或更下方
     * 7. 左边缘位于窗口右边界或更右侧
     * 8. 宽度小于或等于零
     * 9. 高度小于或等于零
     */
    const displayed = (box: Box) => ![box.display === 'none', box.visibility === 'hidden', Number(box.opacity) === 0, box.right <= 0,
      box.bottom <= 0, box.top >= system.windowHeight, box.left >= system.windowWidth, box.right <= box.left, box.bottom <= box.top].some(Boolean);
    const visible = (node: Node) => {
      const box = boxes.get(node.attribs.id);
      return !!box && displayed(box);
    };
    /**
     * 截图敏感内容检查
     * 仅排除已确认不可见的媒体节点。布局缺失时仍禁止截图，密码控件和敏感字段始终检查。
     */
    const unsafeContent = () => {
      const opaque = nodes.some(node => {
        if (node.attribs.password !== undefined) return true;
        // 自定义组件名称可能包含媒体类型，实际媒体节点由组件内部的原生标签判断。
        if (!/^(?:canvas|video|web-view)$/u.test(node.name)) return false;
        const box = boxes.get(node.attribs.id);
        return !box || displayed(box);
      });
      return opaque || [...boxes.values()].some(box => sensitive.test(box.value ?? ''));
    };
    const unsafePage = unsafeContent() || sensitive.test(pageText.join(' '));
    const outside = [...boxes.values()].filter(box => displayed(box) && !nodes.some(node => node.attribs.id === box.id));
    if (outside.length) {
      // 只在层级明确时操作最上层。遮罩和内容须属于同一根节点。
      const ranked = outside.filter(box => Number.isFinite(Number(box['z-index'])))
        .sort((a, b) => Number(b['z-index']) - Number(a['z-index']));
      const top = ranked[0] ?? outside[0];
      if (ranked.length > 1 && ranked[1]['z-index'] === top['z-index']) throw new Error('多个弹层的层级相同');
      const root = top.id;
      if (!/^[\w-]+$/u.test(root)) throw new Error('全局弹层缺少有效编号');
      const [roots, tree] = await Promise.all([
        ide.read<{elements: unknown[]}>('automation_page_action', '--action', 'querySelectorAll', '--selector', '#' + root),
        ide.read<string>('automation_element_action', '--selector', '#' + root, '--action', 'outerWxml'),
      ]);
      if (roots.elements.length !== 1) throw new Error('全局弹层无法唯一定位');
      nodes = elements(tree);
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
    if (layer) {
      const selector = selectorOf(layer);
      const [matches, content] = await Promise.all([
        ide.read<{elements: unknown[]}>('automation_page_action', '--action', 'querySelectorAll', '--selector', selector),
        ide.read<string>('automation_element_action', '--selector', selector, '--action', 'text'),
      ]);
      if (matches.elements.length !== 1) throw new Error('弹层无法唯一回读');
      cache.set(layer, split(content));
    }
    const text = layer ? read(layer) : pageText;
    /**
     * 行内文本复核
     * 模拟器可能将同行的文字拆成多行。先从当前范围筛选连续片段，再核对布局与容器回读。
     * 仅在完整容器逐段匹配时返回原始证据，避免跨容器或跨弹层拼接。
     */
    function inlineText(expected: string) {
      const amount = /^[¥￥]\d+(?:\.\d+)?$/u.test(expected);
      const normalize = (value: string) => amount ? value.replace(/^￥/u, '¥') : value;
      const target = normalize(expected);
      const candidates: string[][] = [];
      for (let i = 0; i < text.length; i++) {
        let joined = normalize(text[i]);
        for (let j = i + 1; j < text.length && target.startsWith(joined); j++) {
          joined += text[j];
          if (joined === target) candidates.push(text.slice(i, j + 1));
        }
      }
      if (!candidates.length) return;
      for (const node of nodes) {
        if (!visible(node)) continue;
        const tags = node.children.filter(DomUtils.isTag);
        if (tags.length !== node.children.length) continue;
        // 金额容器可能带空占位，保留布局未知的节点以免误拼。
        const children = amount ? tags.filter(child => !boxes.has(child.attribs.id) || visible(child)) : tags;
        if (!candidates.some(parts => parts.length === children.length)) continue;
        const allowed = amount ? ['text', 'view'] : ['text'];
        if (!children.every(child => allowed.includes(child.name) && visible(child))) continue;
        const rects = children.map(child => boxes.get(child.attribs.id)!);
        const sameLine = Math.max(...rects.map(box => box.top)) < Math.min(...rects.map(box => box.bottom));
        if (!sameLine) continue;
        // 容许字间的小间距和亚像素舍入，不合并分栏或重叠的文字。
        const adjacent = rects.slice(1).every((box, i) => {
          const gap = box.left - rects[i].right;
          return gap >= -1 && gap <= 4;
        });
        if (!adjacent) continue;
        const lines = read(node);
        const matched = candidates.find(parts => parts.length === lines.length && parts.every((part, i) => part === lines[i]));
        if (!matched) continue;
        // 外层容器的文本可能全部来自同一个子节点，逐项确认金额与位置对应。
        if (amount && !children.every((child, i) => {
          const parts = read(child);
          return parts.length === 1 && parts[0] === matched[i];
        })) continue;
        if (JSON.stringify(ide.current()) !== JSON.stringify(page)) throw new Error('观测期间页面切换');
        return matched;
      }
    }
    const unsafeLayer = layer ? unsafeContent() || sensitive.test(text.join(' ')) : false;
    const allowScreenshot = !unsafePage && !unsafeLayer;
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
      // 按钮优先保留按钮本身，普通容器优先保留同名的可见子节点。
      if (node.name !== 'button' && ancestors(node).some(parent => parent.name === 'button')) continue;
      if (!input && node.name !== 'button') {
        const children = node.children.filter(DomUtils.isTag);
        if (children.some(child => label(child) === name && visible(child))) continue;
      }
      /**
       * 满足任一条件时，将控件标记为禁用：
       * 1. 控件的禁用属性为真
       * 2. 无障碍属性标明禁用
       * 3. 控件不接收指针事件
       * 4. 样式类名包含禁用标记
       */
      const disabled = [box.disabled, node.attribs['aria-disabled'] === 'true', box['pointer-events'] === 'none', /disabled/u.test(node.attribs.class)].some(Boolean);
      const targetId = id + '-t' + list.length;
      targets.set(targetId, node);
      list.push({ id: targetId, name, ref: targetId, role: input ? 'textbox' : node.name, visible: true, disabled, checked: box.checked,
        value: input ? box.value : undefined });
    }
    if (JSON.stringify(ide.current()) !== JSON.stringify(page)) throw new Error('观测期间页面切换');
    const pageInfo = { path: page.path, pageId: page.pageId, stack };
    const facts = { ...pageInfo, layer: !!layer, matches: text.filter(value => words.includes(value)), controls: list.map(item => item.name) };
    mini.snapshot = { page, allowScreenshot, nodes, boxes, text, layer, targets, read, visible, inlineText };
    latest = { id, url: page.path, page: pageInfo, capturedAt: new Date().toISOString(), targets: list,
      capture: { probeFailed: false, rowsTruncated: true, targetsTruncated: false, textTruncated: true },
      evidence: [{ id: id + '-page', kind: 'page', source: 'miniprogram', actual: facts }] };
    return latest;
  }

  return {
    mini, observe, handoff: waitForHandoff,
    close() { latest = undefined; mini.snapshot = undefined; mini.facts.clear(); },
    /**
     * 操作前复核
     * 点击、填写或勾选前重新观测页面，核对页面内容、目标位置、状态和唯一性。
     * 复核通过后只执行一次操作。
     */
    async act(action, observation) {
      if (observation !== latest || !mini.snapshot) throw new Error('观测已失效');
      if (!['fill', 'click', 'set-checked'].includes(action.type) || !('targetId' in action)) throw new Error('不支持此小程序动作');
      const before = mini.snapshot;
      const node = before.targets.get(action.targetId);
      if (!node) throw new Error('目标不属于当前观测');
      const selector = selectorOf(node);
      // 在执行点击前，会重新调用一次 observe()，确保页面内容、目标位置和状态未变化，防止自动化误点击。
      const fresh = await observe(observation.id + '-check');
      const current = mini.snapshot;
      let target = fresh.targets.find(item => current.targets.get(item.id)?.attribs.id === node.attribs.id);
      if (action.type === 'set-checked') {
        // 列表行的勾选图标可能没有文字名称，需直接核对节点、图标来源和样式类名。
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
      /**
       * 观测时允许部分可见，操作前若满足任一条件则中止：
       * 1. 上边缘越过窗口顶部
       * 2. 左边缘越过窗口左侧
       * 3. 右边缘越过窗口右侧
       * 4. 下边缘越过窗口底部
       */
      if ([box.top < 0, box.left < 0, box.right > system.windowWidth, box.bottom > system.windowHeight].some(Boolean)) throw new Error('目标超出可操作范围');
      if (JSON.stringify(box) !== JSON.stringify(before.boxes.get(node.attribs.id)) || count(selector) !== 1) throw new Error('控件状态变化或定位不唯一');
      if (JSON.stringify(ide.current()) !== JSON.stringify(before.page)) throw new Error('当前页已切换');
      if (/付款|支付|提交|下单/u.test(target.name)) throw new Error('未授权提交');
      // 发送前使观测失效，即使调用抛错也不能复用这次观测。
      latest = undefined;
      if (action.type === 'fill') element(selector, 'input', '--value', action.value);
      else element(selector, 'tap');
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
