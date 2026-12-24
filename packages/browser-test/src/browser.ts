/**
 * browser-test 的浏览器适配层：管理托管会话、登录态与浏览器配置回退，采集页面观测并执行已校验的原子动作。
 * 执行器通过 BrowserPort 重新观测切换后的页面；业务门禁与用例判定仍由执行器负责。
 *
 * 与 browser-opt 的关系：会话、登录态、截图、人工接管复用 browser-core；
 * 页面观测（正文、表格行、目标、截断标记）为判定所需而独立采集，登录态目录也独立
 * （BROWSER_TEST_AUTH_STATE_DIR / .browser-test/states/），跨工具复用需显式 --state。
 */
import { createHash } from 'node:crypto';
import { existsSync, rmSync, statSync } from 'node:fs';
import { authStateDirectory, isLoginLikeSnapshot, loadAuthState, resolveBrowserAuthState, saveAuthenticatedHandoffState, saveAuthState } from '#browser-core/auth-state';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline/promises';
import { createBrowserAgent, type BrowserAgent, type BrowserAgentFactory } from '#browser-core/agent';
import { createManagedBrowserSessions } from '#browser-core/managed-session';
import type { AtomicAction, Observation, ObservationTarget, ObservedRow, RowClick, TableView } from './types.js';
import { normalizeDateInputValue } from '#browser-core/date-option';
import { withImageUploadFiles } from './image-upload.js';
import { EDIT_KEYS, PAGE_KEYS } from './step-rules.js';
import { canScrollContainer, findUploadTarget, uploadPreviewIdentities } from './control-actions.js';

export interface BrowserPort {
  /** 仅模拟器提供项目摘要和页面特征，网页端沿用原有生命周期。 */
  mini?: import('./miniprogram.js').MiniSession;
  /** 采集页面和可选截图。按业务行点击时，在裁剪前查找指定列的全部匹配行。 */
  observe(id: string, shotPath?: string, visual?: boolean, rowClick?: RowClick): Observation | Promise<Observation>;
  /** 只读检查页面加载标识，不采集快照或截图；未识别到标识不代表业务条件成立。 */
  isLoading?(): boolean;
  /** 加载遮罩存在时仍检查登录中断，让执行器转入登录态回退，不能据此判定业务页面就绪。 */
  isLoginRequired?(): boolean;
  /** 执行通过门禁的动作。业务行条件来自步骤原文，点击前须在浏览器中复核。 */
  act(action: AtomicAction, observation: Observation, timeoutMs?: number, rowClick?: RowClick): string | Promise<string>;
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

/** 一次页面探针的采集结果。通用行保留基础文本，结构化表格提供可复核的行列坐标。 */
interface ProbeResult {
  /** 按长度上限截取的页面正文。 */
  text: string;
  /** 独立采集可见弹窗，避免正文被背景长列表挤出。 */
  dialogs?: Array<{
    /** 单个弹窗的正文摘要。 */
    text: string;
    /** 该弹窗的正文是否超过摘要上限。 */
    truncated: boolean;
  }>;
  /** 按页面顺序采集的通用行，可包含未能归属到结构化表格的行。 */
  rows: ObservedRow[];
  /** 页签和可见单选分段控件共用的状态证据。 */
  tabs: Array<{
    /** 页签标题或单选控件的关联标签。 */
    name: string;
    /** 控件是否处于选中状态。 */
    selected: boolean;
  }>;
  /** 页面正文是否超过采集上限。 */
  textTruncated: boolean;
  /** 通用行超过上限或任一虚拟表体可能仅渲染局部时置为真，影响整页的完整性判断。 */
  rowsTruncated: boolean;
  /** 能按表头匹配数据列的表格快照，各表独立限制保留行数。 */
  tables?: TableView[];
  /** 由探针定位的控件，合并浏览器快照后再分配目标编号。 */
  controls?: Array<Omit<ObservationTarget, 'id'> & {
    /** 包含图标无障碍名称的按钮文本，仅用于识别同一按钮的快照副本。 */
    snapshotName?: string;
  }>;
  /** 仅记录滚动偏移非零的元素，用于判断滚动是否生效。 */
  scrolls?: Array<{
    /** 元素在本次页面全部元素中的顺序索引，从 0 开始。 */
    index: number;
    /** 纵向滚动偏移量，单位为像素。 */
    top: number;
    /** 横向滚动偏移量，单位为像素。 */
    left: number;
  }>;
  /** 视觉判定时采集的短文本及截图覆盖情况。 */
  visualText?: Array<{
    /** 文本节点的内容。 */
    text: string;
    /** 文本是否完整落在视口和各级裁剪容器内。 */
    visible: boolean;
  }>;
  /** 日期面板是否仍可见，区分输入临时值与已完成选择。 */
  datePanelOpen?: boolean;
  /** 步骤条的状态证据，标题出现本身不能证明步骤已激活。 */
  stepStates?: Array<{
    /** 步骤标题，缺失时取无障碍标签或步骤正文。 */
    name: string;
    /** 是否为当前步骤，未识别到状态时省略。 */
    current?: boolean;
    /** 步骤节点是否处于显示状态。 */
    visible: boolean;
  }>;
}

const TEXT_LIMIT = 20_000;
const ROW_LIMIT = 200;

// 采集与滚动共用一套行列索引。虚拟表头使用独立表格，表体可能由普通容器模拟行和单元格。
// 以虚拟组件根节点归并两者，避免内部表头单独占用表格编号。
const TABLE_DOM = `
  const rowSelector = 'tr, [role="row"], .ant-table-tbody-virtual-holder-inner .ant-table-row';
  const cellSelector = 'th, td, [role="cell"], [role="gridcell"], [role="columnheader"], .ant-table-row > .ant-table-cell';
  const ownerOf = row => row.closest('.ant-table-virtual') || row.closest('table, [role="table"], [role="grid"]');
  const tableElements = Array.from(document.querySelectorAll('table, [role="table"], [role="grid"], .ant-table-virtual')).filter(table => ownerOf(table) === table);
  const rowsOf = table => Array.from(table.querySelectorAll(rowSelector)).filter(row => ownerOf(row) === table);
  const cellsOf = row => Array.from(row.children).filter(cell => cell.matches(cellSelector));
`;

// 虚拟表头与表体独立滚动。仅在目标滚入视野后对齐水平偏移，保持观测阶段只读。
const SYNC_HEADER = `
  const virtual = element.closest('.ant-table-virtual');
  const body = element.closest('.ant-table-tbody-virtual-holder');
  const header = virtual?.querySelector('.ant-table-header');
  if (body && header) header.scrollLeft = body.scrollLeft;
`;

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
  ${TABLE_DOM}
  const allRows = Array.from(document.querySelectorAll(rowSelector));
  const tableIndexes = new Map(tableElements.map((table, index) => [table, index]));
  const rows = allRows.slice(0, ${ROW_LIMIT}).map((row) => {
    const cells = cellsOf(row);
    const header = cells.length > 0 && cells.every((cell) => cell.tagName === 'TH' || cell.getAttribute('role') === 'columnheader');
    return { table: tableIndexes.get(ownerOf(row)), header, cells: cells.map((cell) => clean(cell.innerText)) };
  });

  // 先为控件记录原始行坐标，再单独计算排除表头和占位行后的数据行次序。
  const rowInfo = new Map();
  const partialTables = new Set();
  for (const [index, table] of tableElements.entries()) {
    const rows = rowsOf(table);
    const data = rows.filter(row => !row.matches('.ant-table-measure-row, [aria-hidden="true"]') && row.getBoundingClientRect().height > 0
      && cellsOf(row).some(cell => !cell.matches('th, [role="columnheader"]')) && !row.querySelector('[colspan]:not([colspan="1"])'));
    const holder = table.querySelector('.ant-table-tbody-virtual-holder');
    // 只要表体能纵向滚动，就保守地视为可能缺行。即使当前在顶部，也不能据此推断总数。
    const partial = holder && (holder.scrollTop > 0 || holder.scrollHeight > holder.clientHeight);
    if (partial) partialTables.add(index);
    // 例如滚动后首个挂载的节点可能对应第 101 条记录，此时仅保留结构行索引。
    const atStart = !holder || holder.scrollTop === 0;
    const positions = new Map(data.map((row, i) => [row, i + 1]));
    rows.forEach((row, i) => rowInfo.set(row, { table: index, row: i, header: cellsOf(row).some(cell => cell.matches('th, [role="columnheader"]')),
      position: atStart ? positions.get(row) : undefined, total: partial ? undefined : data.length }));
  }
  // 结构化快照要求单行表头和稳定的列对应关系，过滤行后仍保留原始行索引。
  const rowClick = __ROW_CLICK__;
  const tables = tableElements.flatMap((table, index) => {
    if (!table.getClientRects().length) return [];
    const rows = rowsOf(table);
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
    let rowsTruncated = partialTables.has(index);
    const data = rows.flatMap((row, rowIndex) => {
      const cells = cellsOf(row);
      if (row === headerRows[0] || !cells.some(cell => clean(cell.innerText))) return [];
      if (cells.length !== headers.length || cells.some(cell => Number(cell.getAttribute('colspan') || 1) !== 1 || Number(cell.getAttribute('rowspan') || 1) !== 1)) {
        rowsTruncated = true;
        return [];
      }
      return [{ index: rowIndex, cells: cells.map(cell => ({ text: clean(cell.innerText), visible: visible(cell), controls: Array.from(cell.querySelectorAll('button, a, [role="button"], [role="link"]')).map(control => ({ role: control.getAttribute('role') || (control.tagName === 'A' ? 'link' : 'button'), name: clean(control.getAttribute('aria-label') || control.innerText), visible: visible(control) })) })) }];
    });
    const names = headers.map(cell => clean(cell.innerText));
    // 在裁剪前只保留指定列的命中行坐标，避免漏掉第 20 行以后的目标或重复值。
    const column = rowClick ? names.indexOf(rowClick.column) : -1;
    if (column >= 0 && (table.matches('[data-virtualized="true"]') || table.getAttribute('aria-rowcount') === '-1'
      || Number(table.getAttribute('aria-rowcount')) > data.length + headerRows.length)) rowsTruncated = true;
    const lookup = column < 0 ? undefined : { column, value: rowClick.value,
      rows: data.filter(row => row.cells[column].text === rowClick.value).map(row => row.index) };
    return data.length || lookup ? [{ index, headers: names, rowCount: data.length, rowsTruncated, lookup, rows: data.slice(0, 20) }] : [];
  });

  // 只读生成唯一结构路径；执行前重新采集并核对，避免复用已变化页面的路径。
  const selectorOf = element => {
    const parts = [];
    for (let current = element; current && current !== document.documentElement; current = current.parentElement) {
      parts.unshift(current.tagName.toLowerCase() + ':nth-child(' + (Array.from(current.parentElement.children).indexOf(current) + 1) + ')');
    }
    return 'html > ' + parts.join(' > ');
  };
  // 布局存在与可点击分开：离屏控件仍需保留，上传预览也不应因滚动而丢失。
  const laidOut = element => {
    if (!element || !element.getClientRects().length) return false;
    for (let current = element; current; current = current.parentElement) {
      const style = getComputedStyle(current);
      if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0) return false;
    }
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const displayed = element => {
    if (!element || !element.getClientRects().length) return false;
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    for (let current = element; current; current = current.parentElement) {
      const style = getComputedStyle(current);
      if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0) return false;
    }
    // 固定定位入口可以脱离祖先裁剪区域；浏览器命中结果优先证明实际可见，不能机械套用全部祖先边界。
    const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right);
    const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
    if (right > left && bottom > top) {
      const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
      if (hit && (hit === element || element.contains(hit))) return true;
    }
    for (let current = element; current; current = current.parentElement) {
      const style = getComputedStyle(current);
      // 无障碍辅助列表可有布局框，但被零尺寸容器完全裁掉，不能当作可点击选项。
      const bounds = current.getBoundingClientRect();
      if (/(hidden|clip|scroll|auto)/.test(style.overflowX) && (rect.right <= bounds.left || rect.left >= bounds.right || !bounds.width)) return false;
      if (/(hidden|clip|scroll|auto)/.test(style.overflowY) && (rect.bottom <= bounds.top || rect.top >= bounds.bottom || !bounds.height)) return false;
    }
    return true;
  };
  // 点击候选必须在视口内通过命中检查；固定栏、预览浮层遮挡时先滚动再重新观测。
  const actionable = element => {
    if (!displayed(element)) return false;
    const rect = element.getBoundingClientRect();
    const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right);
    const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
    if (left >= right || top >= bottom) return false;
    const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
    return !!hit && (hit === element || element.contains(hit));
  };
  // 自定义表单入口可能只是普通容器，既没有原生控件标签，也没有无障碍角色，标准快照会漏掉其点击能力。
  // 在表单字段及主内容区域补采短文本入口，覆盖未声明角色的分区导航：要求有布局、未被隐藏且包含文字，并排除字段标题，避免把页面上的普通容器都当作控件。
  // 手形光标只作为可点击线索；要求父元素不是手形光标，是为了过滤继承光标的内部文字和箭头，保留外层入口。
  // 已有按钮、输入框、下拉框和上传组件由标准采集负责，补采时排除这些组件及其后代，减少重复候选。
  // 这套规则不能覆盖所有自定义组件，也不能证明事件已绑定；实际点击及点击后的结果仍需浏览器执行和重新观测核验。
  // 示例：表单项标题为“商品类目”，内部结构为 <div style="cursor:pointer"><span>请选择</span><span>⌄</span></div>，
  // 若该容器可见且其父元素不是手形光标，则补采外层容器；两个内部元素继承手形光标，不再作为独立入口补采。
  const formEntries = Array.from(document.querySelectorAll('.ant-form-item *, .el-form-item *, fieldset *, main *, [role="main"] *, form *')).filter(element =>
    laidOut(element) && clean(element.innerText) && !element.matches('label, legend')
    && (element.closest('.ant-form-item, .el-form-item, fieldset') || (clean(element.innerText).length <= 80 && !element.querySelector('button, a, input, select, textarea, [role="button"], [role="tab"]')))
    && getComputedStyle(element).cursor === 'pointer' && getComputedStyle(element.parentElement).cursor !== 'pointer'
    && !element.closest('button, a, input, textarea, select, [role="button"], [role="combobox"], .ant-select, .el-select, .ant-upload, .el-upload'));
  // 原生单选框和文件输入可能隐藏；仅通过关联标签或上传区域确认可操作性。
  // 同时采集显式按钮、组合框角色及常见下拉入口包装层，覆盖入口本身不是原生输入框的情况。
  // 合并后按元素引用去重：同一个元素命中多个选择器只处理一次；不同的包装层和内部输入框仍是不同目标。
  // 示例：一个元素同时带有组合框角色和下拉入口类名，只保留一份；若包装层内另有输入框，仍分别保留。
  const controls = [...new Set([...document.querySelectorAll('input, textarea, select, [role="button"], [role="combobox"], .ant-select-selector, .el-select__wrapper, [role="radio"], [role="checkbox"], [role="switch"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="treeitem"], .ant-cascader-menu-item, .el-cascader-node, [role="option"], .ant-select-item-option, .el-select-dropdown__item, .ant-picker-cell[title], .ant-picker-ok button, [role="listbox"], .rc-virtual-list-holder, .el-select-dropdown__wrap, .ant-upload-select, .el-upload, button, tr a, .ant-table-row a, [role="row"] [role="button"], a[href]'), ...formEntries])].flatMap(element => {
    const type = (element.getAttribute('type') || '').toLowerCase();
    if (['hidden', 'password'].includes(type)) return [];
    const scrollable = element.matches('[role="listbox"], .rc-virtual-list-holder, .el-select-dropdown__wrap') && element.scrollHeight > element.clientHeight && element.clientHeight > 0;
    if (element.matches('[role="listbox"], .rc-virtual-list-holder, .el-select-dropdown__wrap') && !scrollable) return [];
    // 补采入口在观测中归为按钮，使其成为点击候选；这不会修改网页角色，也不会在采集阶段触发点击。
    const formEntry = formEntries.includes(element);
    const role = scrollable ? 'scroll-container' : type === 'file' ? 'file' : element.matches('.ant-picker-cell[title]') ? 'button' : element.matches('.ant-cascader-menu-item, .el-cascader-node') ? 'treeitem' : element.matches('.ant-select-item-option, .el-select-dropdown__item') ? 'option' : element.getAttribute('role') || (element.matches('a') ? 'link' : formEntry || element.matches('button, .ant-upload-select, .el-upload, .ant-select-selector, .el-select__wrapper') ? 'button' : element.matches('select') ? 'combobox' : type === 'radio' || type === 'checkbox' ? type : type === 'number' ? 'spinbutton' : type === 'search' ? 'searchbox' : 'textbox');
    const labels = Array.from(element.labels || []);
    const uploadArea = type === 'file' ? element.closest('.ant-upload, .el-upload, [data-upload], [role="button"]') || labels.find(displayed) || element.parentElement : null;
    let uploadScope = uploadArea && (uploadArea.closest('.ant-upload-wrapper, .ant-upload-picture-card-wrapper') || uploadArea.parentElement);
    // 组件库常将原生选择框设为透明，用外层标签或选择框包装层承接点击；离屏标签仍保留供滚动取证。
    let clickElement = type === 'file' ? uploadArea : ['radio', 'checkbox'].includes(role) && !laidOut(element)
      ? labels.find(laidOut) || element.closest('.ant-checkbox, .ant-radio, .el-checkbox, .el-radio') : element;
    const row = element.closest(rowSelector);
    const cell = element.closest(cellSelector);
    const table = row && ownerOf(row);
    // 固定表头表格的表体中可能存在隐藏的副本表头，不作为第二个可操作入口。
    if (cell?.matches('th, [role="columnheader"]') && !laidOut(cell)) return [];
    const cells = row ? cellsOf(row) : [];
    // 固定表头可能与表体分属两个 table；仅采用最近共同容器中列数一致且名称无冲突的表头。
    let headers = [];
    for (let scope = table; scope && !headers.length; scope = scope.parentElement) {
      const matches = Array.from(scope.querySelectorAll('tr, [role="row"]')).map(header => Array.from(header.children).filter(item => item.matches('th, [role="columnheader"]'))).filter(header => header.length && header.length === cells.length);
      if (!matches.length) continue;
      if (new Set(matches.map(header => JSON.stringify(header.map(item => clean(item.innerText))))).size === 1) headers = matches[0];
      break;
    }
    const formItem = element.closest('.ant-form-item, .el-form-item, fieldset');
    let field = clean(formItem?.querySelector('label, legend')?.innerText || labels[0]?.innerText);
    let group = cell || formItem;
    // 无标签开关只取最近的独立标题，遇到多个开关或其他表单控件就停止向外查找。
    if (role === 'switch' && !field) {
      for (let scope = element.parentElement; scope && scope !== document.body; scope = scope.parentElement) {
        if (scope.querySelectorAll('[role="switch"]').length !== 1 || scope.querySelector('input, select, textarea')) break;
        const title = scope.innerText.split(/\\n/u).map(clean).find(line => line && line !== clean(element.innerText));
        if (!title) continue;
        if (title.length <= 40) {
          field = title;
          group = scope;
        }
        break;
      }
    }
    // 自定义组件可能连同组件库包装层一起替换为预览；向外保留单槽位容器，不跨入其他上传槽位。
    if (group && uploadScope) {
      while (uploadScope.parentElement && uploadScope.parentElement !== group
        && uploadScope.parentElement.querySelectorAll('input[type="file"]').length === 1
        && !uploadScope.parentElement.matches('form, body')) uploadScope = uploadScope.parentElement;
      /**
       * 使用单元格内的上传容器判断可见性须同时满足以下条件：
       * 1. 上传区域位于当前单元格内
       * 2. 内层文件选择入口不可直接命中
       * 3. 区域只关联一个文件输入框
       * 4. 外层上传区域可命中
       */
      if (cell?.contains(uploadScope) && !actionable(uploadArea)
        && uploadScope.querySelectorAll('input[type="file"]').length === 1
        && actionable(uploadScope)) clickElement = uploadScope;
    }
    const picker = element.closest('.ant-picker, .datepicker, .date-picker');
    const select = element.closest('.ant-select, .el-select');
    const nativeSelect = element.matches('select');
    const dateInput = element.matches('input') && (['date', 'datetime-local'].includes(type) || !!picker);
    // 自定义日期时间框通常仍是文本输入；仅用当前控件的值、格式提示或其展开后的时间面板识别时间格式。
    const pickerTime = picker && (/\\d{1,2}:\\d{2}/.test(element.value || '')
      || /HH:mm|时.*分/.test(element.getAttribute('placeholder') || '')
      || (picker.contains(document.activeElement) && Array.from(document.querySelectorAll('.ant-picker-dropdown')).filter(displayed).length === 1
        && Array.from(document.querySelectorAll('.ant-picker-dropdown .ant-picker-time-panel')).some(displayed)));
    const disabled = element.disabled === true || element.getAttribute('aria-disabled') === 'true' || element.matches('.ant-picker-cell-disabled, .ant-select-item-option-disabled, .is-disabled');
    // 已关闭浮层可能保留加载样式，隐藏控件不能表示当前页面仍在处理。
    const busy = displayed(element) && (element.matches('[aria-busy="true"], .ant-btn-loading, .el-button.is-loading')
      || !!element.querySelector('.ant-btn-loading-icon, .anticon-loading, .el-icon.is-loading'));
    const column = cell && headers.length === cells.length ? clean(headers[cells.indexOf(cell)]?.innerText) : '';
    const context = row ? clean(row.innerText) : '';
    const uploadLabel = uploadArea && clean(uploadArea.innerText || uploadArea.getAttribute('aria-label'));
    const fieldLabel = type === 'file' && field;
    // 无显式标签的补采入口用“所属字段 / 入口文字”命名，例如“商品类目 / 请选择”，区分页面上的同名入口。
    // 显式无障碍名称和关联标签仍优先采用；字段、分组和真实结构路径同时保留，供候选排序及执行前重新核对。
    // 示例：补采“商品类目”和“供应商”下的“请选择”时，名称分别为“商品类目 / 请选择”和“供应商 / 请选择”。
    const label = clean(element.getAttribute('aria-label') || labels.map(item => item.innerText).join(' ') || (formEntry ? [field, clean(element.innerText)].filter(Boolean).join(' / ') : '') || (type === 'file' ? [fieldLabel, column, uploadLabel].filter(Boolean).join(' / ') : '') || (['button', 'link', 'radio', 'checkbox', 'switch', 'option', 'menuitemcheckbox', 'menuitemradio', 'treeitem'].includes(role) ? element.innerText : '') || column || field || element.getAttribute('placeholder') || (role === 'checkbox' && row ? '行选择' : '') || element.getAttribute('title') || (scrollable ? '下拉选项滚动区域' : '') || '');
    const identity = headers.flatMap((header, index) => /编号|编码|\\bID\\b/iu.test(clean(header.innerText)) && cells[index] ? [clean(cells[index].innerText)] : []).join(' ');
    const name = context ? label + '（' + (identity || context) + '）' : label;
    const selector = selectorOf(element);
    // 从实际子节点保留图标的无障碍名称，只用于合并同一按钮的快照副本，不删减业务名称。
    const accessibleText = node => node.nodeType === Node.TEXT_NODE ? node.textContent
      : node.nodeType !== Node.ELEMENT_NODE || node.getAttribute('aria-hidden') === 'true' ? ''
        : node.getAttribute('aria-label') || Array.from(node.childNodes).map(accessibleText).join(' ');
    const snapshotName = role === 'button' && !element.hasAttribute('aria-labelledby') ? clean(accessibleText(element)) : undefined;
    const virtualOptions = role === 'option' && element.closest('.rc-virtual-list-holder');
    return [{ ref: type === 'file' ? selector : selectorOf(clickElement || element), role, name, snapshotName, visible: actionable(clickElement), disabled, busy, focused: document.activeElement === element, readOnly: element.readOnly === true, control: { selector, label, context, field: column || field, group: group ? selectorOf(group) : undefined }, context,
      ...(scrollable ? { scroll: { top: element.scrollTop, height: element.clientHeight, scrollHeight: element.scrollHeight }, optionPanel: element.closest('[role="listbox"]')?.id || element.closest('.ant-select-dropdown, .el-select-dropdown')?.querySelector('[role="listbox"][id]')?.id || element.closest('.ant-select-dropdown, .el-select-dropdown')?.id || undefined } : {}),
      ...(element.matches('input, textarea') && document.activeElement === element ? { selectionStart: element.selectionStart, selectionEnd: element.selectionEnd } : {}),
      ...(element.matches('input, textarea') ? { enterSubmitsForm: !!element.form && !select && !picker && type !== 'search' && !element.closest('[role="search"]') } : {}),
      ...(dateInput ? { date: { group: selectorOf(picker || element), position: picker ? Array.from(picker.querySelectorAll('input')).indexOf(element) : 0, inputType: !['date', 'datetime-local'].includes(type) && pickerTime ? 'datetime' : type, readOnly: element.readOnly, min: element.min || '', max: element.max || '' } } : {}),
      ...(element.matches('.ant-picker-ok button') ? { dateConfirm: true } : {}),
      ...(element.matches('.ant-picker-cell[title]') ? { dateCell: { value: element.getAttribute('title') } } : {}),
      ...(nativeSelect || role === 'combobox' ? { selection: { native: nativeSelect, multiple: nativeSelect ? element.multiple : !!select?.matches('.ant-select-multiple, .el-select--multiple'), expanded: element.getAttribute('aria-expanded') === 'true', panel: element.getAttribute('aria-controls') || element.getAttribute('aria-owns') || undefined,
        selected: nativeSelect ? Array.from(element.selectedOptions).map(option => option.label) : Array.from(select?.querySelectorAll('.ant-select-selection-item, .el-select__selected-item:not(.el-select__placeholder), .el-tag__content') || []).map(item => clean(item.getAttribute('title') || item.innerText)).filter(Boolean),
        ...(nativeSelect ? { options: Array.from(element.options).map(option => ({ label: option.label, value: option.value, disabled: option.disabled || option.parentElement?.disabled === true })) } : {})
      } } : {}),
      // 同一面板内按菜单列记录级联层级，避免不同层级的同名节点相互替代。
      ...(element.matches('.ant-cascader-menu-item, .el-cascader-node') ? { cascade: {
        panel: selectorOf(element.closest('.ant-cascader-menus, .el-cascader-panel') || element.parentElement),
        level: Array.from((element.closest('.ant-cascader-menus, .el-cascader-panel') || element.parentElement).querySelectorAll('.ant-cascader-menu, .el-cascader-menu')).indexOf(element.closest('.ant-cascader-menu, .el-cascader-menu'))
      } } : {}),
      // 级联菜单的激活路径包含父级和叶子项；焦点、悬停及普通底色不能代替选中状态。
      ...(['menuitemcheckbox', 'menuitemradio', 'treeitem'].includes(role) || element.matches('.ant-cascader-menu-item, .el-cascader-node') ? {
        selected: element.getAttribute('aria-selected') === 'true' || element.getAttribute('aria-checked') === 'true'
          || element.matches('.ant-cascader-menu-item-active, .el-cascader-node.is-active'),
      } : {}),
      ...(role === 'option' && laidOut(element) && !element.closest('[aria-hidden="true"]') ? {
        optionOrder: { complete: !element.closest('[data-virtualized]') && (!virtualOptions || virtualOptions.scrollHeight <= virtualOptions.clientHeight) },
      } : {}),
      ...(role === 'option' ? { selected: element.getAttribute('aria-selected') === 'true' || element.classList.contains('ant-select-item-option-selected') || element.classList.contains('selected'),
        // 虚拟列表的可见选项与无障碍列表是兄弟节点，用组件面板内的列表编号关联原组合框。
        optionPanel: element.closest('[role="listbox"]')?.id || element.closest('.ant-select-dropdown, .el-select-dropdown')?.querySelector('[role="listbox"][id]')?.id || element.closest('.ant-select-dropdown, .el-select-dropdown')?.id || undefined,
      } : {}),
      ...(row && cell && table ? { tableRow: rowInfo.get(row) } : {}),
      ...(type === 'file' ? { upload: {
        // 槽位根节点可能从容器替换为图片包装层，保留父路径和槽位次序而不绑定根标签名。
        scope: selectorOf(uploadScope || uploadArea || element).replace(/[a-z][a-z0-9-]*(:nth-child\\(\\d+\\))$/u, '*$1'),
        group: selectorOf(group || uploadScope || uploadArea || element), slot: Array.from((group || uploadScope || uploadArea || element).querySelectorAll('input[type="file"]')).indexOf(element),
        accept: element.accept, multiple: element.multiple, files: Array.from(element.files || []).map(file => file.name),
        previews: Array.from(uploadScope?.querySelectorAll('img') || []).filter(image => laidOut(image) && image.complete && image.naturalWidth > 0).map(image => image.currentSrc || image.src),
        pending: !!uploadScope?.querySelector('.ant-upload-list-item-uploading, .el-upload-list__item.is-uploading, [aria-busy="true"]'),
        errors: Array.from(uploadScope?.querySelectorAll('.ant-upload-list-item-error, .el-upload-list__item.is-fail, [role="alert"]') || []).map(item => clean(item.innerText || item.getAttribute('title')) || '上传失败'),
      } } : {}),
      ...(['textbox', 'searchbox', 'spinbutton', 'combobox'].includes(role) && 'value' in element ? { value: String(element.value) } : {}),
      // 原生控件读取属性；已知开关组件读取实际渲染状态，避免固定的无障碍属性落后于界面。
      ...(['radio', 'checkbox', 'switch', 'menuitemcheckbox', 'menuitemradio', 'treeitem'].includes(role) && (typeof element.checked === 'boolean' || element.hasAttribute('aria-checked') || element.matches('.ant-switch, .el-switch')) ? { checked: typeof element.checked === 'boolean' ? element.checked
        : element.matches('.ant-switch') ? element.classList.contains('ant-switch-checked')
        : element.matches('.el-switch') ? element.classList.contains('is-checked')
        : element.getAttribute('aria-checked') === 'true' } : {}),
      ...(element.matches('a[href]') ? { href: element.href } : {}) }];
  });

  // 弹窗标题独立于长正文采集；选项较多时仍能证明当前弹窗身份，不用背景入口代替弹窗。
  const dialogs = [...document.querySelectorAll('[role="dialog"], .ant-modal, .el-dialog')].filter(displayed);
  for (const dialog of dialogs) {
    if (dialogs.some(other => other !== dialog && dialog.contains(other))) continue;
    const labelled = dialog.getAttribute('aria-labelledby')?.split(/\\s+/).map(id => document.getElementById(id)?.innerText || '').join(' ');
    const name = clean(dialog.getAttribute('aria-label') || labelled || dialog.querySelector('.ant-modal-title, .ant-modal-confirm-title, .el-dialog__title, h1, h2, h3')?.innerText);
    if (name) controls.push({ ref: selectorOf(dialog), role: 'dialog', name, visible: true });
  }

  // 滚动条有时在表单外面。往上找到最近能滚动的容器就停，几个表单共用一个容器时只记一次。
  const formScrollers = new Set();
  for (const root of document.querySelectorAll('form, [role="form"], .ant-drawer-body, .ant-modal-body, .el-dialog__body, [role="dialog"]')) {
    if (!laidOut(root)) continue;
    for (let element = root; element && !element.matches('body, html'); element = element.parentElement) {
      /**
       * 把这个区域当作表单滚动容器的条件：
       * 1. 页面上能看到这个区域
       * 2. 允许上下滚动（overflow-y 是 auto 或 scroll）
       * 3. 内容高度超过了容器的可见高度
       */
      if (!displayed(element) || !['auto', 'scroll'].includes(getComputedStyle(element).overflowY) || element.scrollHeight <= element.clientHeight) continue;
      formScrollers.add(element);
      break;
    }
  }
  for (const element of formScrollers) {
    const selector = selectorOf(element);
    controls.push({ role: 'form-scroll', ref: selector, name: '表单滚动区域', visible: true, control: { selector, label: '表单滚动区域' },
      scroll: { top: element.scrollTop, height: element.clientHeight, scrollHeight: element.scrollHeight } });
  }
  // 仅继续读取宿主在本次文档实际上传过的区域；输入框消失不代表上传失败，也不生成可写入的虚拟文件控件。
  for (const tracked of __UPLOAD_REGIONS__) {
    const scope = document.querySelector(tracked.upload.scope);
    if (!scope || controls.some(item => item.upload?.scope === tracked.upload.scope && item.upload.group === tracked.upload.group && item.upload.slot === tracked.upload.slot)) continue;
    const group = tracked.control?.group ? document.querySelector(tracked.control.group) : scope.closest('td, [role="cell"], [role="gridcell"], .ant-form-item, .el-form-item, fieldset');
    if (!group || !group.contains(scope)) continue;
    const field = clean(group?.querySelector('label, legend')?.innerText);
    // 虚拟表格的单元格也由列名标识，上传入口被预览替换后仍沿用采集时的单元格范围。
    if (!scope.closest(cellSelector) && field !== (tracked.control?.field || '')) continue;
    controls.push({ ...tracked, role: 'upload-region', ref: tracked.upload.scope, visible: displayed(scope),
      control: { ...tracked.control, selector: tracked.upload.scope },
      upload: { ...tracked.upload, files: [],
        previews: [...(scope.matches('img') ? [scope] : []), ...scope.querySelectorAll('img')].filter(image => laidOut(image) && image.complete && image.naturalWidth > 0).map(image => image.currentSrc || image.src),
        pending: !!scope.querySelector('.ant-upload-list-item-uploading, .el-upload-list__item.is-uploading, [aria-busy="true"]'),
        errors: Array.from(scope.querySelectorAll('.ant-upload-list-item-error, .el-upload-list__item.is-fail, [role="alert"]')).map(item => clean(item.innerText || item.getAttribute('title')) || '上传失败'),
      } });
  }

  // 页签与单选分段控件共用选择状态证据；单选名称来自关联标签，不能只看正文中是否出现名称。
  const tabs = Array.from(document.querySelectorAll('[role="tab"]')).map((tab) => ({
    name: clean(tab.innerText || tab.getAttribute('aria-label')),
    selected: tab.getAttribute('aria-selected') === 'true',
  })).concat(controls.filter(item => item.role === 'radio' && item.visible).map(item => ({ name: item.name, selected: item.checked })));
  // 步骤标题在未激活时也会显示，因此单独采集当前标记与组件状态，不能用正文代替激活证据。
  const stepStates = Array.from(document.querySelectorAll('.ant-steps-item, .el-step, [aria-current="step"]')).filter(element =>
    !element.parentElement?.closest('.ant-steps-item, .el-step, [aria-current="step"]')).map(element => {
    const title = element.querySelector('.ant-steps-item-title, .el-step__title');
    const current = element.getAttribute('aria-current') || element.querySelector('[aria-current]')?.getAttribute('aria-current');
    const active = element.matches('.ant-steps-item-process') || !!element.querySelector('.el-step__head.is-process, .el-step__title.is-process');
    const inactive = element.matches('.ant-steps-item-wait, .ant-steps-item-finish, .ant-steps-item-error')
      || !!element.querySelector('.el-step__head.is-wait, .el-step__head.is-finish, .el-step__head.is-success, .el-step__head.is-error');
    return { name: clean(title?.innerText || element.getAttribute('aria-label') || element.innerText),
      current: current ? current === 'step' || current === 'true' : active ? true : inactive ? false : undefined, visible: displayed(element) };
  });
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
  const dialogText = dialogs.filter(dialog => !dialogs.some(other => other !== dialog && dialog.contains(other))).map(dialog => {
    const content = clean(dialog.innerText);
    return { text: content.slice(0, 600), truncated: content.length > 600 };
  });
  return JSON.stringify({ text, dialogs: dialogText, rows, tabs, stepStates, tables, controls, scrolls, visualText, datePanelOpen: Array.from(document.querySelectorAll('.ant-picker-dropdown, .el-picker-panel, [role="dialog"][data-datepicker]')).some(displayed), textTruncated: fullText.length > text.length, rowsTruncated: partialTables.size > 0 || allRows.length > rows.length });
})()`;

// 仅识别可见的加载指示器；空列表文本本身不能用于判断加载状态。
const LOADING_SCRIPT = `(() => {
  if (document.readyState === 'loading') return true;
  return Array.from(document.querySelectorAll('[aria-busy="true"], [role="progressbar"], .ant-spin-spinning, .el-loading-mask, .el-loading-spinner, .ant-btn-loading, .el-button.is-loading')).some(element => {
    if (!element.getClientRects().length) return false;
    for (let parent = element; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    }
    return true;
  });
})()`;


/** 解析 agent-browser eval 的输出：脚本返回 JSON 字符串，命令输出会再包一层 JSON。 */
function parseProbeOutput(output: string): ProbeResult {
  let value: unknown = JSON.parse(output.trim());
  if (typeof value === 'string') value = JSON.parse(value);
  const probe = value as Partial<ProbeResult>;
  return { text: probe.text ?? '', dialogs: probe.dialogs ?? [], rows: probe.rows ?? [], tabs: probe.tabs ?? [], stepStates: probe.stepStates, tables: probe.tables ?? [], controls: probe.controls ?? [], scrolls: probe.scrolls ?? [], visualText: probe.visualText, datePanelOpen: probe.datePanelOpen, textTruncated: probe.textTruncated === true, rowsTruncated: probe.rowsTruncated === true };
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
  // 文件选择完成后组件仍可能读取原文件，包含裁剪和计算摘要；关闭浏览器后才能删除素材。
  const uploadDirectories = new Set<string>();
  const uploadRegions = new Map<string, ObservationTarget>();
  let uploadDocumentUrl: string | undefined;
  // 区域选择器仅来自上传前的实际探针；页面地址变化后丢弃，避免跨页面关联同一路径。
  const probeScript = (visual = false, rowClick?: RowClick) => {
    const url = agent.getUrl();
    if (url !== uploadDocumentUrl) { uploadRegions.clear(); uploadDocumentUrl = url; }
    const params = { __VISUAL__: visual, __UPLOAD_REGIONS__: [...uploadRegions.values()], __ROW_CLICK__: rowClick ?? null };
    return PROBE_SCRIPT.replace(/__VISUAL__|__UPLOAD_REGIONS__|__ROW_CLICK__/gu, key => JSON.stringify(params[key as keyof typeof params]));
  };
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
      uploadRegions.clear();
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
    isLoginRequired() {
      return isLoginLikeSnapshot(JSON.parse(agent.evaluate('({ url: location.href, text: document.body ? document.body.innerText : "" })').trim()));
    },
    observe(id, shotPath, visual = false, rowClick) {
      const snapshot = agent.snapshotJson();
      const url = agent.getUrl();
      if (shotPath) agent.screenshot(shotPath);
      const parsedTargets = parseTargets(snapshot);
      let probe: ProbeResult = { text: '', rows: [], tabs: [], textTruncated: false, rowsTruncated: false };
      let probeError: string | undefined;
      try { probe = parseProbeOutput(agent.evaluate(probeScript(visual, rowClick))); } catch (error) {
        probeError = error instanceof Error ? error.message : String(error);
      }
      // 表单和表格行操作采用探针的实际控件信息，去除不带上下文的重复快照目标。
      const controls = probe.controls ?? [];
      const targets = parsedTargets.targets.filter(target => !controls.some(control => control.role === target.role
        && (control.control?.label === target.name.trim() || control.name === target.name.trim() || control.snapshotName === target.name.trim())));
      for (const { snapshotName, ...control } of controls) targets.push({ ...control, id: `t${parsedTargets.targets.length + targets.length + 1}` });
      const targetsTruncated = parsedTargets.truncated;
      const observation: Observation = {
        id,
        capturedAt: new Date().toISOString(),
        url,
        shot: shotPath,
        targets,
        capture: { probeFailed: probeError !== undefined, textTruncated: probe.textTruncated, targetsTruncated, rowsTruncated: probe.rowsTruncated },
        evidence: [
          { id: `${id}-targets`, kind: 'page', source: 'snapshot-targets', actual: targets.map(({ control, id: targetId, ...state }) => ({ ...state, id: targetId, field: control?.field })) },
          { id: `${id}-url`, kind: 'page', source: 'url', actual: url },
          { id: `${id}-text`, kind: 'page', source: 'body-text', actual: probe.text },
          { id: `${id}-dialogs`, kind: 'page', source: 'dialog-text', actual: probe.dialogs ?? [] },
          { id: `${id}-rows`, kind: 'page', source: 'table-rows', actual: probe.rows },
          { id: `${id}-tables`, kind: 'page', source: 'table-structure', actual: probe.tables ?? [] },
          { id: `${id}-date-panels`, kind: 'page', source: 'date-panels', actual: probe.datePanelOpen === true },
          { id: `${id}-tabs`, kind: 'page', source: 'tab-states', actual: probe.tabs },
          { id: `${id}-steps`, kind: 'page', source: 'step-states', actual: probe.stepStates ?? [] },
          { id: `${id}-scrolls`, kind: 'page', source: 'scroll-positions', actual: probe.scrolls ?? [] },
          ...(probe.visualText ? [{ id: `${id}-visual-text`, kind: 'page' as const, source: 'visual-text', actual: probe.visualText }] : []),
          ...(shotPath ? [{ id: `${id}-shot`, kind: 'page' as const, source: 'screenshot', actual: shotPath }] : []),
          ...(probeError ? [{ id: `${id}-probe-error`, kind: 'page' as const, source: 'probe-error', actual: probeError }] : []),
        ],
      };
      if (pendingProfileSave && savePath && !probeError && (targets.length || probe.text.trim())
        && !isLoginObservation(observation) && new URL(url).origin === origin
        && JSON.parse(agent.evaluate(LOADING_SCRIPT).trim()) !== true) {
        pendingProfileSave = false;
        const logs: string[] = [];
        saveAuthState(agent, savePath, logs);
        logs.forEach(line => trace(line));
      }
      return observation;
    },

    act(action, observation, timeoutMs = options.timeoutMs, rowClick) {
      const target = (targetId: string, reveal = false): ObservationTarget => {
        const found = observation.targets.find(item => item.id === targetId);
        if (!found) throw new Error(`目标 ${targetId} 不在观测 ${observation.id} 中`);
        if (found.control) {
          const current = parseProbeOutput(agent.evaluate(probeScript())).controls
            ?.filter(item => item.control?.selector === found.control!.selector);
          if (current?.length !== 1 || current[0].role !== found.role || current[0].name !== found.name
            || current[0].ref !== found.ref || current[0].value !== found.value || current[0].checked !== found.checked
            || (action.type === 'press' && (current[0].selectionStart !== found.selectionStart || current[0].selectionEnd !== found.selectionEnd))
            || current[0].control?.field !== found.control.field || JSON.stringify(current[0].tableRow) !== JSON.stringify(found.tableRow)
            || JSON.stringify(current[0].selection?.options) !== JSON.stringify(found.selection?.options)
            || JSON.stringify(current[0].date) !== JSON.stringify(found.date)
            || current[0].upload?.accept !== found.upload?.accept || current[0].upload?.multiple !== found.upload?.multiple) {
            throw new Error('控件或所属记录已变化，需重新观测');
          }
          if ((!current[0].visible && !reveal) || (current[0].disabled && !reveal)) throw new Error('控件当前不可见或已禁用，不能操作');
        }
        return found;
      };
      switch (action.type) {
        case 'open': return open(action.url);
        case 'click': {
          if (!rowClick) return agent.click(target(action.targetId).ref).trim();
          const found = observation.targets.find(item => item.id === action.targetId);
          if (!found?.tableRow || !found.control) throw new Error('缺少业务行点击目标的结构坐标');
          // 将重新采集、身份核对和点击放在同一浏览器任务内，防止两条命令之间重排后误点同位置的记录。
          const expected = {
            url: observation.url, rowClick, row: found.tableRow, ref: found.ref, role: found.role,
            name: found.name, field: found.control.field, href: found.href, value: found.value,
          };
          return agent.evaluate(`(() => {
            const expected = ${JSON.stringify(expected)};
            const probe = JSON.parse(${probeScript(false, rowClick)});
            const columns = probe.tables.flatMap(table => table.headers.flatMap((name, index) =>
              name === expected.rowClick.column ? [{ table, index }] : []));
            const column = columns[0];
            if (location.href !== expected.url || columns.length !== 1 || column.table.index !== expected.row.table
              || column.table.rowsTruncated || column.table.lookup?.column !== column.index
              || column.table.lookup.rows.length !== 1 || column.table.lookup.rows[0] !== expected.row.row) {
              throw new Error('表格或业务记录已变化，停止点击');
            }
            const matches = probe.controls.filter(item => item.tableRow?.table === expected.row.table
              && item.tableRow.row === expected.row.row && !item.tableRow.header && ['button', 'link'].includes(item.role)
              && item.control.label.replace(/\\s+/gu, '') === expected.rowClick.label.replace(/\\s+/gu, ''));
            const current = matches[0];
            const element = document.querySelector(expected.ref);
            if (matches.length !== 1 || current.ref !== expected.ref || current.name !== expected.name || current.role !== expected.role
              || current.control.field !== expected.field || current.href !== expected.href || current.value !== expected.value
              || !current.visible || current.disabled || current.busy || !element || element.matches(':disabled')) {
              throw new Error('业务行内目标已变化或不可操作，停止点击');
            }
            element.click();
            return '已点击指定业务记录的操作入口';
          })()`).trim();
        }
        case 'set-checked': {
          const found = target(action.targetId);
          if (!['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'].includes(found.role ?? '') || typeof found.checked !== 'boolean') throw new Error('目标缺少可核验的勾选状态');
          if (found.checked === action.checked) return '目标已处于要求的选择状态';
          if (['radio', 'menuitemradio'].includes(found.role ?? '') && !action.checked) throw new Error('单选项不能直接取消，请选择同组其他项');
          if (['switch', 'menuitemcheckbox', 'menuitemradio'].includes(found.role ?? '') || found.ref !== found.control?.selector) return agent.click(found.ref).trim();
          return (action.checked ? agent.check(found.ref) : agent.uncheck(found.ref)).trim();
        }
        case 'select-option': {
          const found = target(action.targetId);
          if (!found.selection?.native) throw new Error('自定义下拉需先展开并观测真实选项');
          const options = found.selection.options?.filter(item => item.label === action.option && !item.disabled);
          if (options?.length !== 1 || found.selection.options?.filter(item => item.value === options[0].value).length !== 1) throw new Error('原生下拉选项不存在、被禁用或不唯一');
          if (found.selection.multiple) {
            return agent.evaluate(`(() => { const select = document.querySelector(${JSON.stringify(found.control?.selector ?? found.ref)}); if (!select || !select.multiple || select.disabled) throw new Error('选择框已变化'); for (const option of select.options) { if (${JSON.stringify(action.mode)} === 'exclusive') option.selected = option.value === ${JSON.stringify(options[0].value)}; else if (option.value === ${JSON.stringify(options[0].value)}) option.selected = ${action.mode !== 'deselect'}; } select.dispatchEvent(new Event('input', {bubbles:true})); select.dispatchEvent(new Event('change', {bubbles:true})); return '原生多选状态已更新'; })()`).trim();
          }
          if (action.mode === 'deselect') throw new Error('原生单选框不能直接取消当前值');
          return agent.select(found.control?.selector ?? found.ref, options[0].value).trim();
        }
        case 'fill-date': {
          const found = target(action.targetId);
          if (!found.date || found.date.readOnly) throw new Error('日期输入不可直接填写，请通过已观测面板选择');
          const date = normalizeDateInputValue(action.value, found.date.inputType);
          if (!date) throw new Error('日期格式无效');
          if ((found.date.min && date < found.date.min) || (found.date.max && date > found.date.max)) throw new Error('日期超出控件允许范围');
          const selector = JSON.stringify(found.control?.selector ?? found.ref);
          if (['date', 'datetime-local'].includes(found.date.inputType)) {
            // 原生日期框的键盘输入格式受浏览器区域设置影响，直接使用标准值和原生组件事件。
            return agent.evaluate(`(() => { const input = document.querySelector(${selector}); if (!input || input.disabled || input.readOnly) throw new Error('日期输入已不可用'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(date)}); input.dispatchEvent(new Event('input', {bubbles:true})); input.dispatchEvent(new Event('change', {bubbles:true})); input.blur(); return '原生日期输入已填写'; })()`).trim();
          }
          const output = agent.fill(found.control?.selector ?? found.ref, date);
          // 仅提交当前日期输入的组件事件，不发送可能提交整张表单的真实回车。
          agent.evaluate(`(() => { const input = document.querySelector(${selector}); if (!input || document.activeElement !== input) throw new Error('日期输入焦点已变化'); input.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', code:'Enter', bubbles:true})); input.dispatchEvent(new KeyboardEvent('keyup', {key:'Enter', code:'Enter', bubbles:true})); input.blur(); return '日期输入已确认'; })()`);
          return output.trim();
        }
        case 'upload': {
          const targets = (action.targetIds ?? [action.targetId]).map(id => target(id));
          if (targets.some(found => found.role !== 'file' || !found.upload || !found.control)) throw new Error('上传目标不是已观测的文件输入');
          if (targets.length === 1 && action.urls.length > 1 && !targets[0].upload!.multiple) throw new Error('上传控件不支持多文件，请提供全部已观测槽位');
          const deadline = Date.now() + timeoutMs;
          return withImageUploadFiles(action.urls, targets.length === 1 ? targets[0].upload!.accept : targets.map(item => item.upload!.accept), timeoutMs, async paths => {
            const outputs: string[] = [];
            for (const [index, found] of targets.entries()) {
              if (Date.now() >= deadline) throw new Error('上传时间预算已耗尽');
              target(found.id);
              const initial = findUploadTarget(parseProbeOutput(agent.evaluate(probeScript())).controls ?? [], found)?.upload;
              const previewCount = initial && uploadPreviewIdentities(initial.previews).length;
              if (previewCount === undefined) throw new Error('上传前无法确认目标区域');
              const fileCount = targets.length === 1 ? paths.length : 1;
              // 预期数量改为“原有预览数＋本次文件数”
              const expectedCount = previewCount + fileCount;
              trace(`upload slot before ${JSON.stringify({ index: index + 1, targetId: found.id, fileCount, expectedCount, upload: initial })}`);
              if (found.upload?.scope) uploadRegions.set(found.upload.scope, found);
              outputs.push(agent.upload(found.control!.selector, targets.length === 1 ? paths : [paths[index]]).trim());
              // 单入口、单文件跳过等待
              if (targets.length === 1 && fileCount === 1) break;
              // 一次传多个文件，就等所有新预览出现；分入口上传时，当前入口完成后再继续。失败就停，不重复上传。
              const slotDeadline = Math.min(deadline, Date.now() + 30_000);
              let state: ObservationTarget['upload'];
              let lastState = '';
              do {
                await delay(500);
                state = findUploadTarget(parseProbeOutput(agent.evaluate(probeScript())).controls ?? [], found)?.upload;
                const serialized = JSON.stringify(state) ?? 'missing';
                if (serialized !== lastState) {
                  trace(`upload slot state ${JSON.stringify({ index: index + 1, targetId: found.id, upload: state ?? null })}`);
                  lastState = serialized;
                }
                if (state?.errors.length) throw new Error(`上传槽位 ${index + 1} 报告错误：${state.errors.join('；')}`);
                // 每个 500 ms检查，满足上传结束（!state.pending）且 全部预览出现（uploadPreviewIdentities(state.previews).length === expectedCount）时，结束等待
                if (state && !state.pending && uploadPreviewIdentities(state.previews).length === expectedCount) break;
              } while (Date.now() < slotDeadline);
              if (!state || state.pending || uploadPreviewIdentities(state.previews).length !== expectedCount) {
                // 没等到预期结果时，把同一字段下各上传区域的状态记下来，方便看出是没生成预览，还是控件或预览位置变了。
                trace(`upload slot diagnostic ${JSON.stringify({ index: index + 1, expectedCount, candidates: parseProbeOutput(agent.evaluate(probeScript())).controls?.filter(item => item.upload?.group === found.upload!.group).map(item => ({ role: item.role, field: item.control?.field, selector: item.control?.selector, upload: item.upload })) })}`);
                throw new Error(`上传槽位 ${index + 1} 尚未出现新增预览，停止后续上传`);
              }
              trace(`upload slot complete ${JSON.stringify({ index: index + 1, targetId: found.id, previewCount: uploadPreviewIdentities(state.previews).length })}`);
            }
            return outputs.join('\n');
          }, directory => uploadDirectories.add(directory));
        }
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
          if (!PAGE_KEYS.has(action.key)) throw new Error(`不支持的按键：${action.key}`);
          if (['Enter', 'Control+a', 'Meta+a', 'Delete', 'Backspace', 'Space'].includes(action.key)) {
            const focused = observation.targets.find(item => item.focused && item.control);
            if (focused?.control) {
              target(focused.id);
              const selector = JSON.stringify(focused.control.selector);
              if (JSON.parse(agent.evaluate(`document.activeElement === document.querySelector(${selector})`).trim()) !== true) throw new Error('输入焦点已变化，停止按键');
            } else if (action.key !== 'Enter') throw new Error('缺少已确认的焦点输入框');
          }
          return agent.press(action.key).trim();
        case 'scroll': {
          if ('targetId' in action) {
            // 滚入视野只读取并移动滚动位置；目标可尚未可见，身份仍按最新探针严格复核。
            const found = target(action.targetId, !action.direction);
            if (!action.direction) {
              if (!found.control) return agent.scrollIntoView(found.ref).trim();
              return agent.evaluate(`(() => { const element = document.querySelector(${JSON.stringify(found.upload?.scope ?? found.ref)}); if (!element) throw new Error('滚动目标已变化'); element.scrollIntoView({block:'center', inline:'center', behavior:'instant'}); ${SYNC_HEADER} return '已将目标滚入视野中央'; })()`).trim();
            }
            if (!found.control || !canScrollContainer(found, action.direction)) throw new Error('目标不是已观测的可滚动容器或滚动方向无效');
            return agent.evaluate(`(() => {
              const element = document.querySelector(${JSON.stringify(found.control.selector)});
              if (!element) throw new Error('滚动容器已变化');
              const direction = ${JSON.stringify(action.direction)};
              if (direction === 'top') element.scrollTo({ top: 0, behavior: 'instant' });
              else element.scrollBy({ top: element.clientHeight * (direction === 'up' ? -0.8 : 0.8), behavior: 'instant' });
              return '已滚动目标容器';
            })()`).trim();
          }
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
            ${TABLE_DOM}
            const table = tableElements[data.table];
            if (!table) throw new Error('表格已变化');
            const rows = rowsOf(table);
            const headers = rows.filter(row => { const cells = cellsOf(row); return cells.length && cells.every(cell => cell.matches('th, [role="columnheader"]')); });
            const row = rows[data.row];
            if (headers.length !== 1 || !row || JSON.stringify(cellsOf(headers[0]).map(cell => clean(cell.innerText))) !== JSON.stringify(data.headers) || JSON.stringify(cellsOf(row).map(cell => clean(cell.innerText))) !== JSON.stringify(data.cells)) throw new Error('表格内容已变化，需重新定位');
            const element = cellsOf(row)[data.column];
            element.scrollIntoView({block:'nearest', inline:'nearest', behavior:'instant'});
            ${SYNC_HEADER}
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
      return waitForHandoff(message, resume);
    },

    close() {
      agent.close();
      for (const directory of uploadDirectories) {
        rmSync(directory, { recursive: true, force: true });
        uploadDirectories.delete(directory);
      }
    },
  };
}

/** 两端共用人工操作信号，恢复后由各自执行器重新观测。 */
export async function waitForHandoff(message: string, resume = () => {}) {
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
}
