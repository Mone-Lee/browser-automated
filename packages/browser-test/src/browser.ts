/**
 * browser-test 的浏览器适配层：管理托管会话、登录态与浏览器配置回退，采集页面观测并执行已校验的原子动作。
 * 执行器通过 BrowserPort 重新观测切换后的页面；业务门禁与用例判定仍由执行器负责。
 */
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { authStateDirectory, isLoginLikeSnapshot, loadAuthState, resolveBrowserAuthState, saveAuthenticatedHandoffState, saveAuthState } from '#browser-core/auth-state';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline/promises';
import { createBrowserAgent, type BrowserAgent, type BrowserAgentFactory } from '#browser-core/agent';
import { createManagedBrowserSessions } from '#browser-core/managed-session';
import type { AtomicAction, Observation, ObservationTarget, TableView } from './types.js';

export interface BrowserPort {
  /** 采集一次观测；shotPath 给出时同时截图。 */
  observe(id: string, shotPath?: string, visual?: boolean): Observation;
  /** 只读检查页面加载标识，不采集快照或截图；未识别到标识不代表业务条件成立。 */
  isLoading?(): boolean;
  /** 执行一个已通过门禁的动作，返回命令输出摘要。 */
  act(action: AtomicAction, observation: Observation): string;
  /** 暂停自动执行等待人工操作；返回 false 表示无法接管（无头模式或已取消）。 */
  handoff(message: string): Promise<boolean>;
  /** 在打开已确认入口前选择并加载登录态；按站点隔离运行会话。 */
  prepareEntry?(url: string, trace: (line: string) => void): void;
  /** 场景首次入口先销毁旧页面文档，再访问入口；沿用已准备的登录会话。 */
  resetEntry?(url: string): string;
  /** 自动登录态失效时最多切换一次浏览器配置并重开入口；切换后必须重新观测。 */
  retryAuthStateFallback?(url: string): boolean;
  /** 根据本轮是否发现已有登录态，区分首次登录与登录态失效提示。 */
  loginHandoffReason?(): '需要登录' | '检测到登录态失效';
  close(): void;
}

export interface BrowserPortOptions {
  /** 无头模式下无法人工接管。 */
  headless: boolean;
  /** 单条命令的超时（毫秒）。 */
  timeoutMs: number;
  /** 保留之前登记的托管窗口；后续默认运行仍会统一清理。 */
  keepPreviousBrowser?: boolean;
  /** 显式指定的已有登录态；与禁用登录态选项互斥。 */
  statePath?: string;
  /** 导入及回退使用的浏览器配置名称或路径，默认使用 Default。 */
  profile?: string;
  /** 禁用本次登录态的加载、保存与浏览器配置导入。 */
  noState?: boolean;
}

interface ProbeResult {
  text: string;
  rows: Array<{ header: boolean; cells: string[] }>;
  tabs: Array<{ name: string; selected: boolean }>;
  textTruncated: boolean;
  rowsTruncated: boolean;
  tables?: TableView[];
  /** 表单值、单选标签及表格行操作的实际定位信息。 */
  controls?: Array<Omit<ObservationTarget, 'id'>>;
  /** 记录滚动容器的位置，区分正常滚动和对静止页面的重复动作。 */
  scrolls?: Array<{ index: number; top: number; left: number }>;
  /** 文本节点是否完整落在视口及所有裁剪容器内，仅用于排除截图未覆盖目标的情况。 */
  visualText?: Array<{ text: string; visible: boolean }>;
}

const TEXT_LIMIT = 20_000;
const ROW_LIMIT = 200;

/**
 * 固定的只读页面探针，供 observe 在浏览器上下文中执行。
 *
 * 脚本不接收模型提供的代码，也不触发点击、输入、滚动等副作用；仅将页面当前状态规整为可序列化快照。
 * 快照包含以下互补信息：全文及通用行用于理解页面语义；结构化表格保留列、单元格、可见性和操作控件；
 * 标签页与滚动位置用于判断当前视图状态；开启 visual 时额外标记文本是否实际位于视口内。
 *
 * 采集存在明确边界：全文和通用行分别受 TEXT_LIMIT、ROW_LIMIT 限制；结构化表格仅接受一个无合并单元格的表头，
 * 每张表最多保留 20 行数据。静态文本、复杂布局和超出视口或裁剪容器的内容不能仅凭快照完整还原，需结合截图判断。
 */
const PROBE_SCRIPT = `(() => {
  // 统一文本中的空白，避免 DOM 排版差异影响快照比较和动作定位。
  const clean = (value) => (value || '').trim().replace(/\\s+/g, ' ');
  const fullText = document.body ? document.body.innerText : '';
  const text = fullText.slice(0, ${TEXT_LIMIT});

  // 通用行采集不假设其属于表格，用于保留 role=row 等非标准表格中的基础文本。
  const allRows = Array.from(document.querySelectorAll('tr, [role="row"]'));
  const rows = allRows.slice(0, ${ROW_LIMIT}).map((row) => {
    const cells = Array.from(row.querySelectorAll('th, td, [role="cell"], [role="gridcell"], [role="columnheader"]'));
    const header = cells.length > 0 && cells.every((cell) => cell.tagName === 'TH' || cell.getAttribute('role') === 'columnheader');
    return { header, cells: cells.map((cell) => clean(cell.innerText)) };
  });

  // 结构化表格只保留可见、列数稳定且恰有一行表头的简单表格，避免合并单元格导致列语义错位。
  const tableElements = Array.from(document.querySelectorAll('table, [role="table"], [role="grid"]'));
  const tables = tableElements.flatMap((table, index) => {
    if (!table.getClientRects().length) return [];
    const rows = Array.from(table.querySelectorAll('tr, [role="row"]')).filter(row => row.closest('table, [role="table"], [role="grid"]') === table);
    const cellsOf = row => Array.from(row.children).filter(cell => cell.matches('th, td, [role="cell"], [role="gridcell"], [role="columnheader"]'));
    const headerRows = rows.filter(row => { const cells = cellsOf(row); return cells.length && cells.every(cell => cell.matches('th, [role="columnheader"]')); });
    if (headerRows.length !== 1) return [];
    const headers = cellsOf(headerRows[0]);
    if (headers.some(cell => Number(cell.getAttribute('colspan') || 1) !== 1 || Number(cell.getAttribute('rowspan') || 1) !== 1)) return [];
    // 同时检查元素自身、视口和各级裁剪容器，防止将滚出容器或被隐藏的目标误标为可操作。
    const visible = element => {
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height || rect.left < 0 || rect.top < 0 || rect.right > innerWidth || rect.bottom > innerHeight) return false;
      for (let parent = element; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent), bounds = parent.getBoundingClientRect();
        if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0) return false;
        if (/(hidden|clip|scroll|auto)/.test(style.overflowX) && (rect.left < bounds.left || rect.right > bounds.right)) return false;
        if (/(hidden|clip|scroll|auto)/.test(style.overflowY) && (rect.top < bounds.top || rect.bottom > bounds.bottom)) return false;
      }
      return true;
    };
    // 表头以外只收集列数一致且含有文本的行，并附带单元格内按钮、链接的语义与可见性。
    const data = rows.flatMap((row, rowIndex) => {
      const cells = cellsOf(row);
      if (row === headerRows[0] || cells.length !== headers.length || cells.some(cell => Number(cell.getAttribute('colspan') || 1) !== 1 || Number(cell.getAttribute('rowspan') || 1) !== 1)) return [];
      if (!cells.some(cell => clean(cell.innerText))) return [];
      return [{ index: rowIndex, cells: cells.map(cell => ({ text: clean(cell.innerText), visible: visible(cell), controls: Array.from(cell.querySelectorAll('button, a, [role="button"], [role="link"]')).map(control => ({ role: control.getAttribute('role') || (control.tagName === 'A' ? 'link' : 'button'), name: clean(control.getAttribute('aria-label') || control.innerText), visible: visible(control) })) })) }];
    });
    return data.length ? [{ index, headers: headers.map(cell => clean(cell.innerText)), rows: data.slice(0, 20) }] : [];
  });

  // 只读生成唯一结构路径；执行前重新采集并核对，避免复用已变化页面的路径。
  const selectorOf = element => {
    const parts = [];
    for (let current = element; current && current !== document.documentElement; current = current.parentElement) {
      parts.unshift(current.tagName.toLowerCase() + ':nth-child(' + (Array.from(current.parentElement.children).indexOf(current) + 1) + ')');
    }
    return 'html > ' + parts.join(' > ');
  };
  const displayed = element => {
    if (!element || !element.getClientRects().length) return false;
    for (let current = element; current; current = current.parentElement) {
      const style = getComputedStyle(current);
      if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0) return false;
    }
    return true;
  };
  // 原生单选框可能透明隐藏；只采集实际关联且可见的 label，不把任意祖先当作点击目标。
  const controls = Array.from(document.querySelectorAll('input, textarea, select, [role="radio"], tr button, tr a, [role="row"] [role="button"], a[href]')).flatMap(element => {
    const type = (element.getAttribute('type') || '').toLowerCase();
    if (['hidden', 'password', 'file'].includes(type)) return [];
    const role = element.getAttribute('role') || (element.matches('a') ? 'link' : element.matches('button') ? 'button' : element.matches('select') ? 'combobox' : type === 'radio' || type === 'checkbox' ? type : type === 'number' ? 'spinbutton' : type === 'search' ? 'searchbox' : 'textbox');
    const labels = Array.from(element.labels || []);
    const clickElement = ['radio', 'checkbox'].includes(role) && !displayed(element) ? labels.find(displayed) : element;
    const row = element.closest('tr, [role="row"]');
    const cell = element.closest('td, [role="cell"], [role="gridcell"]');
    const table = row && row.closest('table, [role="table"], [role="grid"]');
    const cells = row ? Array.from(row.children).filter(item => item.matches('th, td, [role="cell"], [role="gridcell"]')) : [];
    // 固定表头可能与表体分属两个 table；仅采用最近共同容器中列数一致且名称无冲突的表头。
    let headers = [];
    for (let scope = table; scope && !headers.length; scope = scope.parentElement) {
      const matches = Array.from(scope.querySelectorAll('tr, [role="row"]')).map(header => Array.from(header.children).filter(item => item.matches('th, [role="columnheader"]'))).filter(header => header.length && header.length === cells.length);
      if (!matches.length) continue;
      if (new Set(matches.map(header => JSON.stringify(header.map(item => clean(item.innerText))))).size === 1) headers = matches[0];
      break;
    }
    const column = cell && headers.length === cells.length ? clean(headers[cells.indexOf(cell)]?.innerText) : '';
    const context = row ? clean(row.innerText) : '';
    const label = clean(element.getAttribute('aria-label') || labels.map(item => item.innerText).join(' ') || (['button', 'link', 'radio'].includes(role) ? element.innerText : '') || column || element.getAttribute('placeholder') || '');
    const identity = headers.flatMap((header, index) => /编号|编码|\\bID\\b/iu.test(clean(header.innerText)) && cells[index] ? [clean(cells[index].innerText)] : []).join(' ');
    const name = context ? label + '（' + (identity || context) + '）' : label;
    const selector = selectorOf(element);
    return [{ ref: selectorOf(clickElement || element), role, name, visible: displayed(clickElement), control: { selector, label, context }, context,
      ...(['textbox', 'searchbox', 'spinbutton', 'combobox'].includes(role) && 'value' in element ? { value: String(element.value) } : {}),
      ...(['radio', 'checkbox'].includes(role) ? { checked: element.getAttribute('aria-checked') === 'true' || element.checked === true } : {}),
      ...(element.matches('a[href]') ? { href: element.href } : {}) }];
  });

  // 页签与单选分段控件共用选择状态证据；单选名称来自关联标签，不能只看正文中是否出现名称。
  const tabs = Array.from(document.querySelectorAll('[role="tab"]')).map((tab) => ({
    name: clean(tab.innerText || tab.getAttribute('aria-label')),
    selected: tab.getAttribute('aria-selected') === 'true',
  })).concat(controls.filter(item => item.role === 'radio' && item.visible).map(item => ({ name: item.name, selected: item.checked })));
  const scrolls = Array.from(document.querySelectorAll('*')).flatMap((element, index) =>
    element.scrollTop || element.scrollLeft ? [{ index, top: element.scrollTop, left: element.scrollLeft }] : []);

  // visual 模式逐个检查短文本节点是否完整落在视口与祖先裁剪范围内，专门补足截图覆盖范围的判断。
  const visualText = [];
  if (document.body && __VISUAL__) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const label = clean(node.textContent);
      if (!label || label.length > 100 || !node.parentElement) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rects = Array.from(range.getClientRects());
      let visible = rects.length > 0 && rects.every(rect => rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight);
      for (let parent = node.parentElement; visible && parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (style.visibility !== 'visible' || style.display === 'none' || Number(style.opacity) === 0) { visible = false; break; }
        const bounds = parent.getBoundingClientRect();
        if (/(hidden|clip|scroll|auto)/.test(style.overflowX) && rects.some(rect => rect.left < bounds.left || rect.right > bounds.right)) visible = false;
        if (/(hidden|clip|scroll|auto)/.test(style.overflowY) && rects.some(rect => rect.top < bounds.top || rect.bottom > bounds.bottom)) visible = false;
      }
      visualText.push({ text: label, visible });
    }
  }
  // 显式返回截断标记，调用方据此避免把受限采样误认为完整页面内容。
  return JSON.stringify({ text, rows, tabs, tables, controls, scrolls, visualText, textTruncated: fullText.length > text.length, rowsTruncated: allRows.length > rows.length });
})()`;

// 仅识别可见的加载指示器；空列表文本本身不能用于判断加载状态。
const LOADING_SCRIPT = `(() => {
  if (document.readyState === 'loading') return true;
  return Array.from(document.querySelectorAll('[aria-busy="true"], [role="progressbar"], .ant-spin-spinning, .el-loading-mask, .el-loading-spinner')).some(element => {
    if (!element.getClientRects().length) return false;
    for (let parent = element; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    }
    return true;
  });
})()`;

const ALLOWED_KEYS = new Set(['Enter', 'Escape', 'Tab', 'ArrowDown', 'ArrowUp']);

/** 解析 agent-browser eval 的输出：脚本返回 JSON 字符串，命令输出会再包一层 JSON。 */
function parseProbeOutput(output: string): ProbeResult {
  let value: unknown = JSON.parse(output.trim());
  if (typeof value === 'string') value = JSON.parse(value);
  const probe = value as Partial<ProbeResult>;
  return { text: probe.text ?? '', rows: probe.rows ?? [], tabs: probe.tabs ?? [], tables: probe.tables ?? [], controls: probe.controls ?? [], scrolls: probe.scrolls ?? [], visualText: probe.visualText, textTruncated: probe.textTruncated === true, rowsTruncated: probe.rowsTruncated === true };
}

/** 完整保留快照引用，避免单元格较多时裁掉页签；可达不等于处于视口内，点击时仍由浏览器核验。 */
function parseTargets(snapshot: { data: unknown }): { targets: ObservationTarget[]; truncated: boolean } {
  const refs = (snapshot.data as { data?: { refs?: Record<string, { name?: string; role?: string }> } } | null)?.data?.refs ?? {};
  const entries = Object.entries(refs);
  const targets = entries.map(([ref, info], index) => ({
    id: `t${index + 1}`, ref, role: info.role, name: info.name ?? '', visible: true,
  }));
  return { targets, truncated: false };
}

/** 用同一套登录页识别规则核验入口、回退与接管后的观测，避免各处判定不一致。 */
export function isLoginObservation(observation: Observation): boolean {
  const bodyText = observation.evidence.find(item => item.source === 'body-text')?.actual;
  const text = typeof bodyText === 'string'
    ? bodyText
    : observation.targets.map(target => target.name).join('\n');
  return isLoginLikeSnapshot({ url: observation.url, text });
}

/** 创建浏览器端口；清理上一轮托管会话，并记录站点切换及配置回退会话，注入实例不参与跨运行清理。 */
export function createBrowserPort(
  options: BrowserPortOptions,
  initialAgent?: BrowserAgent,
  agentFactory: BrowserAgentFactory = createBrowserAgent,
): BrowserPort {
  if (options.statePath && options.noState) throw new Error('--state 与 --no-state 不能同时使用');
  if (options.profile !== undefined && !options.profile.trim()) throw new Error('--profile 不能为空');
  if (options.profile && options.noState) throw new Error('--profile 与 --no-state 不能同时使用');
  if (options.statePath && (!existsSync(options.statePath) || !statSync(options.statePath).isFile())) throw new Error('--state 必须指定已存在的登录态文件');
  const sessions = !initialAgent && agentFactory === createBrowserAgent
    ? createManagedBrowserSessions({
      namespace: 'browser-test', stateDirectory: authStateDirectory('browser-test'), keepPrevious: options.keepPreviousBrowser,
    })
    : undefined;
  const createAgent = (profile?: string) => agentFactory({
    headed: !options.headless, headless: options.headless, openLiveDashboard: false, timeout: options.timeoutMs, profile,
    namespace: 'browser-test', sessionId: sessions?.createSessionId(),
  });
  let agent = initialAgent ?? createAgent();
  let origin: string | undefined;
  let savePath: string | undefined;
  let fallbackProfile: string | undefined;
  let profileOpening = false;
  let pendingProfileSave = false;
  let hadStoredState = false;
  let trace: (line: string) => void = () => undefined;

  // 配置导入只尝试一次；之后的自动化与人工接管固定使用替换后的实例。
  const useProfile = (profile: string, closeCurrent: boolean) => {
    fallbackProfile = undefined;
    if (closeCurrent) agent.close();
    agent = createAgent(profile);
    profileOpening = true;
    pendingProfileSave = true;
    trace(`auth-state-source: profile ${profile}`);
  };

  // 配置不可用时改开干净窗口供人工登录，不重复尝试失败的配置导入。
  const open = (url: string): string => {
    try {
      const output = agent.open(url);
      profileOpening = false;
      return output.trim();
    } catch (error) {
      // load 事件可能被非关键资源拖住；已到入口时交给执行器继续等待页面就绪，避免误判或切换登录会话。
      const message = error instanceof Error ? error.message : String(error);
      if (/Timed out.*waiting for load state ['"]load['"]/iu.test(message) && /^https?:\/\//u.test(url)) {
        const expected = new URL(url);
        const actual = new URL(agent.getUrl());
        if (actual.origin === expected.origin && actual.pathname === expected.pathname && actual.hash === expected.hash) {
          profileOpening = false;
          trace('entry-load-timeout: 导航已到目标地址，继续等待页面就绪后采集证据');
          return '导航已到目标地址，load 事件超时，等待页面就绪核验';
        }
      }
      if (!profileOpening) throw error;
      trace('auth-state-profile-failed: 配置导入失败，改用干净窗口并按需人工接管。');
      agent.close();
      agent = createAgent();
      profileOpening = false;
      pendingProfileSave = false;
      return agent.open(url).trim();
    }
  };

  // 接管恢复后复核当前实例，保存失败只记录，不改变本次用例结果。
  const resume = () => {
    agent.resume();
    if (!savePath) return;
    const logs: string[] = [];
    try {
      const capture = () => {
        const url = agent.getUrl();
        return { url, text: !url || url === 'about:blank' ? '' : agent.snapshot() };
      };
      saveAuthenticatedHandoffState(agent, savePath, logs, capture(), capture);
    } catch { logs.push('auth-state-save-failed: 无法核验接管后的页面。'); }
    if (logs.some(line => line.startsWith('auth-state-save:'))) {
      pendingProfileSave = false;
      trace('auth-state-source: HANDOFF');
    }
    logs.forEach(line => trace(line));
  };
  return {
    prepareEntry(url, log) {
      trace = log;
      const nextOrigin = new URL(url).origin;
      if (origin === nextOrigin) return;
      // 站点变化后更换会话，避免把前一站点的自动化上下文带入新场景。
      if (origin) {
        agent.close();
        agent = createAgent();
      }
      origin = nextOrigin;
      fallbackProfile = undefined;
      pendingProfileSave = false;
      profileOpening = false;
      if (options.noState) {
        savePath = undefined;
        trace('auth-state-source: none (--no-state)');
        return;
      }
      const entry = new URL(nextOrigin);
      const host = entry.hostname.replace(/[^a-z0-9.-]/gi, '-');
      const profile = options.profile?.trim() ?? 'Default';
      // 默认配置兼容已有站点文件；其他配置将身份纳入摘要，避免命中默认账号的缓存。
      const identity = profile === 'Default' ? nextOrigin : JSON.stringify([nextOrigin, profile]);
      const hash = createHash('sha256').update(identity).digest('hex').slice(0, 16);
      const defaultPath = join(authStateDirectory('browser-test'), `browser-test-${host}-${entry.port || (entry.protocol === 'https:' ? '443' : '80')}-${hash}.json`);
      const state = resolveBrowserAuthState(options.statePath ? resolve(options.statePath) : undefined, defaultPath, profile);
      hadStoredState = Boolean(state.statePath);
      savePath = state.authStateSavePath;
      fallbackProfile = state.fallbackProfile;
      trace(`auth-state-source: ${options.statePath ? 'explicit' : state.statePath ? 'automatic' : 'none'}${state.statePath ? ` ${state.statePath}` : ''}`);
      if (state.profile) useProfile(state.profile, false);
      else if (state.statePath && !loadAuthState(agent, state.statePath, trace) && fallbackProfile) {
        trace('auth-state-fallback: 自动登录态加载失败，尝试浏览器配置。');
        useProfile(fallbackProfile, true);
      }
    },
    resetEntry(url) {
      // 空白页只用于销毁旧文档，不参与站点切换和登录态选择。
      open('about:blank');
      return open(url);
    },
    retryAuthStateFallback(url) {
      if (!fallbackProfile || new URL(url).origin !== origin) return false;
      trace('auth-state-fallback: 自动登录态失效，尝试浏览器配置并重新核验入口。');
      useProfile(fallbackProfile, true);
      open(url);
      return true;
    },
    loginHandoffReason() {
      return hadStoredState ? '检测到登录态失效' : '需要登录';
    },
    isLoading() {
      return JSON.parse(agent.evaluate(LOADING_SCRIPT).trim()) === true;
    },
    observe(id, shotPath, visual = false) {
      const snapshot = agent.snapshotJson();
      const url = agent.getUrl();
      if (shotPath) agent.screenshot(shotPath);
      const parsedTargets = parseTargets(snapshot);
      let probe: ProbeResult = { text: '', rows: [], tabs: [], textTruncated: false, rowsTruncated: false };
      let probeError: string | undefined;
      try { probe = parseProbeOutput(agent.evaluate(PROBE_SCRIPT.replace('__VISUAL__', String(visual)))); } catch (error) {
        probeError = error instanceof Error ? error.message : String(error);
      }
      // 表单和表格行操作采用探针的实际控件信息，去除不带上下文的重复快照目标。
      const controls = probe.controls ?? [];
      const targets = parsedTargets.targets.filter(target => !controls.some(control => control.role === target.role
        && (control.control?.label === target.name.trim() || control.name === target.name.trim())));
      for (const control of controls) targets.push({ ...control, id: `t${parsedTargets.targets.length + targets.length + 1}` });
      const targetsTruncated = parsedTargets.truncated;
      const observation: Observation = {
        id,
        capturedAt: new Date().toISOString(),
        url,
        shot: shotPath,
        targets,
        capture: { probeFailed: probeError !== undefined, textTruncated: probe.textTruncated, targetsTruncated, rowsTruncated: probe.rowsTruncated },
        evidence: [
          { id: `${id}-targets`, kind: 'page', source: 'snapshot-targets', actual: targets.map(({ role, name, ref, value, checked, context, href, visible }) => ({ role, name, ref, value, checked, context, href, visible })) },
          { id: `${id}-url`, kind: 'page', source: 'url', actual: url },
          { id: `${id}-text`, kind: 'page', source: 'body-text', actual: probe.text },
          { id: `${id}-rows`, kind: 'page', source: 'table-rows', actual: probe.rows },
          { id: `${id}-tables`, kind: 'page', source: 'table-structure', actual: probe.tables ?? [] },
          { id: `${id}-tabs`, kind: 'page', source: 'tab-states', actual: probe.tabs },
          { id: `${id}-scrolls`, kind: 'page', source: 'scroll-positions', actual: probe.scrolls ?? [] },
          ...(probe.visualText ? [{ id: `${id}-visual-text`, kind: 'page' as const, source: 'visual-text', actual: probe.visualText }] : []),
          ...(shotPath ? [{ id: `${id}-shot`, kind: 'page' as const, source: 'screenshot', actual: shotPath }] : []),
          ...(probeError ? [{ id: `${id}-probe-error`, kind: 'page' as const, source: 'probe-error', actual: probeError }] : []),
        ],
      };
      if (pendingProfileSave && savePath && !probeError && (targets.length || probe.text.trim())
        && !isLoginObservation(observation) && new URL(url).origin === origin) {
        pendingProfileSave = false;
        const logs: string[] = [];
        saveAuthState(agent, savePath, logs);
        logs.forEach(line => trace(line));
      }
      return observation;
    },

    act(action, observation) {
      const target = (targetId: string): ObservationTarget => {
        const found = observation.targets.find(item => item.id === targetId);
        if (!found) throw new Error(`目标 ${targetId} 不在观测 ${observation.id} 中`);
        if (found.control) {
          const current = parseProbeOutput(agent.evaluate(PROBE_SCRIPT.replace('__VISUAL__', 'false'))).controls
            ?.filter(item => item.control?.selector === found.control!.selector);
          if (current?.length !== 1 || current[0].role !== found.role || current[0].name !== found.name
            || current[0].ref !== found.ref || current[0].value !== found.value || current[0].checked !== found.checked) {
            throw new Error('控件或所属记录已变化，需重新观测');
          }
          if (!current[0].visible) throw new Error('控件当前不可见，不能操作');
        }
        return found;
      };
      switch (action.type) {
        case 'open': return open(action.url);
        case 'click': return agent.click(target(action.targetId).ref).trim();
        case 'fill': {
          const found = target(action.targetId);
          if (found.control && found.role === 'spinbutton') {
            // 整段选中后直接替换，不先写入空值；任一命令失败都交回执行器停止，不自动重发。
            agent.scrollIntoView(found.control.selector);
            target(action.targetId);
            agent.focus(found.control.selector);
            const focused = agent.evaluate(`document.activeElement === document.querySelector(${JSON.stringify(found.control.selector)})`).trim();
            if (JSON.parse(focused) !== true) throw new Error('输入框未获得焦点，停止填写');
            agent.press('Home');
            agent.press('Shift+End');
            return agent.insertText(action.value).trim();
          }
          return agent.fill(found.control?.selector ?? found.ref, action.value).trim();
        }
        case 'press':
          if (!ALLOWED_KEYS.has(action.key)) throw new Error(`不支持的按键：${action.key}`);
          return agent.press(action.key).trim();
        case 'scroll': {
          if ('targetId' in action) return agent.scrollIntoView(target(action.targetId).ref).trim();
          if ('direction' in action) return agent.scroll(action.direction).trim();
          const tables = observation.evidence.find(item => item.source === 'table-structure')?.actual as TableView[] | undefined;
          const table = tables?.find(item => item.index === action.table);
          const row = table?.rows.find(item => item.index === action.row);
          if (!table || !row || !row.cells[action.column]) throw new Error('表格目标不在最新观测中');
          // 固定脚本重新核对表头和行内容，避免异步刷新后滚动到不同记录。
          const input = JSON.stringify({ ...action, headers: table.headers, cells: row.cells.map(cell => cell.text) });
          const script = `(() => {
            const data = ${input};
            const clean = value => (value || '').trim().replace(/\\s+/g, ' ');
            const table = document.querySelectorAll('table, [role="table"], [role="grid"]')[data.table];
            if (!table) throw new Error('表格已变化');
            const rows = Array.from(table.querySelectorAll('tr, [role="row"]')).filter(row => row.closest('table, [role="table"], [role="grid"]') === table);
            const cellsOf = row => Array.from(row.children).filter(cell => cell.matches('th, td, [role="cell"], [role="gridcell"], [role="columnheader"]'));
            const headers = rows.filter(row => { const cells = cellsOf(row); return cells.length && cells.every(cell => cell.matches('th, [role="columnheader"]')); });
            const row = rows[data.row];
            if (headers.length !== 1 || !row || JSON.stringify(cellsOf(headers[0]).map(cell => clean(cell.innerText))) !== JSON.stringify(data.headers) || JSON.stringify(cellsOf(row).map(cell => clean(cell.innerText))) !== JSON.stringify(data.cells)) throw new Error('表格内容已变化，需重新定位');
            cellsOf(row)[data.column].scrollIntoView({block:'nearest', inline:'nearest'});
            return '已滚动表格单元格';
          })()`;
          return agent.evaluate(script).trim();
        }
        case 'wait': return agent.waitMs(action.milliseconds).trim();
      }
    },

    async handoff(message) {
      if (options.headless) return false;
      agent.handoff(message);
      // 后台调用沿用文件信号恢复机制，每次接管使用独立目录，避免旧信号恢复新任务。
      if (!process.stdin.isTTY) {
        const directory = await mkdtemp(join(tmpdir(), 'browser-test-handoff-'));
        const signalFile = join(directory, 'resume');
        try {
          console.log(JSON.stringify({ type: 'handoff-required', message, signalFile, resume: 'done', cancel: 'q' }));
          while (true) {
            let answer = '';
            try { answer = (await readFile(signalFile, 'utf8')).trim().toLowerCase(); } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }
            if (answer === 'q') return false;
            if (['done', 'ok', '继续', '完成'].includes(answer)) {
              resume();
              return true;
            }
            await delay(250);
          }
        } finally { await rm(directory, { recursive: true, force: true }); }
      }
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const answer = await rl.question(`需要人工操作：${message}\n完成后按 Enter 继续，输入 q 取消：`);
        if (answer.trim().toLowerCase() === 'q') return false;
        resume();
        return true;
      } finally { rl.close(); }
    },

    close() { agent.close(); },
  };
}
