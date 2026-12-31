/** 根据当前观测规划单次控件操作，并核验选择、勾选和上传等操作的结果。 */
import { normalizeDateInputValue } from '#browser-core/date-option';
import { EDIT_KEYS, keyboardStep, optionPosition, requestedRowOf, scopedClickTargets } from './step-rules.js';
import type { ActionDecision, ActionRecord, CheckResult, Observation, ObservationTarget, StepCondition, StepIntent } from './types.js';

/** 仅保留紧邻上一步成功填写的输入身份，不跨场景继承焦点或输入值。 */
export interface PendingInput {
  url: string;
  selector: string;
  value: string;
  role: string;
}

// 下拉搜索允许短暂等待异步结果；等待计入原有动作预算，不重新发送输入或选择请求。
const SELECT_RESULT_WAITS = [500, 1000, 2000, 4000];

/** 控件字段标签允许带必填星号和冒号，业务取值仍须精确匹配。 */
function fieldName(value: string): string {
  return value.replace(/^[\s*＊]+|[\s:：]+$/gu, '');
}

/** 按原文顺序提取上传地址，供动作组装与门禁共用，不依赖模型解析引号。 */
export function extractUploadUrls(text: string): string[] {
  return text.match(/https?:\/\/[^\s"“”'「」<>，、]+/gu) ?? [];
}

/** 合并同一图片的原图与阿里云缩略图证据；同一地址重复出现的次数仍保留，避免把重复上传算成一张。 */
export function uploadPreviewIdentities(previews: string[]): string[] {
  const groups = new Map<string, Map<string, number>>();
  for (const source of previews) {
    let identity = source;
    try {
      const url = new URL(source);
      if (url.searchParams.get('x-oss-process')?.startsWith('image/')) url.searchParams.delete('x-oss-process');
      identity = url.href;
    } catch { /* 非网址预览保留原始标识。 */ }
    const variants = groups.get(identity) ?? new Map<string, number>();
    variants.set(source, (variants.get(source) ?? 0) + 1);
    groups.set(identity, variants);
  }
  return [...groups].flatMap(([identity, variants]) => Array(Math.max(...variants.values())).fill(identity) as string[]);
}

/** 按面板内的真实顺序取唯一可用选项。虚拟列表只渲染局部时不能推断首尾。 */
function orderedOption(combo: ObservationTarget, observation: Observation, position: number) {
  const selection = combo.selection;
  if (!selection || !position || observation.capture.targetsTruncated || observation.capture.probeFailed) return undefined;
  const nodes = observation.targets.filter(item => item.role === 'option' && selection.panel && item.optionPanel === selection.panel && item.optionOrder);
  if (!selection.native && (!selection.expanded || nodes.some(item => !item.optionOrder?.complete))) return undefined;
  const entries = selection.native ? selection.options : nodes.map(item => ({ label: item.control?.label ?? item.name, disabled: item.disabled }));
  const index = position === -1 ? -1 : position - 1;
  const entry = entries?.at(index);
  if (!entry?.label || entry.disabled || entries?.filter(item => item.label === entry.label).length !== 1) return undefined;
  return { label: entry.label, node: selection.native ? undefined : nodes.at(index) };
}

/**
 * 控件结果核验
 * 日期范围按同组起止值和面板状态核验，选择项按原顺序还原文案后比对已选值。
 *
 * @param intent 当前步骤意图
 * @param observation 操作后的页面观测
 * @param condition 本次核验的条件
 * @param expanded 选项面板展开时的观测
 */
export function verifyControlCondition(intent: StepIntent, observation: Observation, condition: StepCondition, expanded?: Observation): CheckResult[] | undefined {
  /**
   * 满足任一条件时交给其他判定逻辑：
   * 1. 不是操作步骤
   * 2. 条件数量不为一
   * 3. 需要页面以外的证据或截图
   * 4. 已指定独立规则
   */
  if (intent.semantic !== 'When' || intent.conditions.length !== 1 || condition.evidenceKind !== 'page' || condition.rule) return undefined;
  if (condition.dateRange) {
    const { field, start, end } = condition.dateRange;
    const inputs = observation.targets.filter(item => item.visible && item.date)
      .filter(item => fieldName(item.control?.field ?? '') === fieldName(field))
      .sort((a, b) => a.date!.position - b.date!.position);
    const panel = observation.evidence.find(item => item.source === 'date-panels');
    const evidenceIds = [observation.id + '-targets'];
    if (panel) evidenceIds.push(panel.id);
    const blocked = (actual: string): CheckResult[] => [{ conditionId: condition.id, by: 'rule', status: 'BLOCKED', actual, evidenceIds }];
    if (observation.capture.probeFailed || observation.capture.targetsTruncated) return blocked('日期控件采集不完整');
    if (inputs.length !== 2 || !inputs[0].date!.group) return blocked('无法唯一定位日期范围');
    const [first, last] = inputs.map(item => item.date!);
    /**
     * 满足任一条件时不能确定起止顺序：
     * 1. 两端属于不同控件
     * 2. 起始框位置不正确
     * 3. 结束框位置不正确
     */
    if (first.group !== last.group || first.position !== 0 || last.position !== 1) return blocked('日期范围分组或位置不明确');
    const expected = [normalizeDateInputValue(start, first.inputType), normalizeDateInputValue(end, last.inputType)];
    if (expected.some(value => !value) || expected[0]! > expected[1]!) return blocked('日期范围格式或顺序无效');
    const values = inputs.map(item => normalizeDateInputValue(item.value ?? '', item.date!.inputType));
    if (values.some((value, index) => value !== expected[index])) return blocked('日期范围起止值未匹配');
    if (panel?.actual !== false) return blocked('尚未确认日期选择面板关闭');
    return [{ conditionId: condition.id, by: 'rule', status: 'PASS', actual: { field, values, panelOpen: false }, evidenceIds }];
  }
  const text = intent.source.original;
  const match = /^(?:When|And)\s+(?:在)?[「“"]([^」”"]+)[」”"](?:中)?(?:取消|仅|只)?(?:选择|切换为)[「“"]([^」”"]+)[」”"]$/u.exec(text);
  const position = optionPosition(text);
  if (!match && position === undefined) return undefined;
  const field = match?.[1] ?? /“([^”]+)”/u.exec(text)?.[1];
  const row = requestedRowOf(text);
  const targets = observation.targets.filter(item => fieldName(item.control?.field ?? '') === fieldName(field ?? '')
    && (row === undefined || item.tableRow?.position === row) && (item.selection || item.role === 'switch'));
  const target = targets.length === 1 ? targets[0] : undefined;
  if (position !== undefined || (match && target?.selection)) {
    const source = target?.selection?.native ? observation : expanded;
    const prior = source?.targets.filter(item => item.selection && item.control?.field === target?.control?.field
      && item.selection.panel === target?.selection?.panel && (row === undefined || item.tableRow?.position === row)) ?? [];
    const label = position === undefined ? match?.[2] : source && source.url === observation.url && prior.length === 1 ? orderedOption(prior[0], source, position)?.label : undefined;
    const operation = text.replace(/“[^”]*”/gu, '');
    const selected = target?.selection?.selected;
    const passed = label && selected && !observation.capture.probeFailed && !observation.capture.targetsTruncated
      && !target?.selection?.expanded && selected.includes(label) === !/取消/u.test(operation) && (!/仅|只/u.test(operation) || selected.length === 1);
    const evidenceIds = [...new Set([source ?? observation, observation].map(page => page.id + '-targets'))];
    return [{ conditionId: condition.id, by: 'rule', status: passed ? 'PASS' : 'BLOCKED', actual: { label, selected }, evidenceIds }];
  }
  if (!match || !target || observation.capture.probeFailed) return undefined;
  const desired = ['是', '开启', '启用'].includes(match[2]) ? true : ['否', '关闭', '停用'].includes(match[2]) ? false : undefined;
  if (desired === undefined) return undefined;
  const passed = target.checked === desired;
  return [{ conditionId: condition.id, by: 'rule', status: passed ? 'PASS' : 'BLOCKED', actual: target, evidenceIds: [`${observation.id}-targets`] }];
}

/** 执行器和浏览器共用容器滚动规则，仅允许表单容器直接回到顶部。 */
export function canScrollContainer(target: ObservationTarget, direction: string): boolean {
  /**
   * 允许定向滚动的条件：
   * 1. 容器当前可见
   * 2. 已采集容器的滚动位置和尺寸
   * 3. 已获取容器的定位信息
   */
  if (!target.visible || !target.scroll || !target.control) return false;
  if (direction === 'top') return target.role === 'form-scroll';
  return direction === 'up' || direction === 'down';
}

/** 按步骤指定的范围定位控件并规划下一步动作。未找到目标字段时，尝试滚动表单查找。 */
export function planControlAction(intent: StepIntent, observation: Observation, history: ActionRecord[], pendingInput?: PendingInput): ActionDecision | undefined {
  if (intent.semantic !== 'When') return undefined;
  const text = intent.source.original;
  const base = { observationId: observation.id, reason: '依据原文和最新控件状态执行' };
  const check = (): ActionDecision => ({ ...base, kind: 'check', conditionIds: intent.conditions.map(item => item.id) });
  const blocked = (reasonCode: string): ActionDecision => ({ ...base, kind: 'blocked', reasonCode });
  const write = (expected: string) => ({ sourceText: text, expected });
  const quotes = [...text.matchAll(/[「“"]([^」”"]+)[」”"]/gu)].map(match => match[1]);
  const targets = observation.targets.filter(item => item.visible);
  const scope = scopedClickTargets(text, observation);
  const scoped = scope?.targets;
  if (scoped && history.some(item => item.decision.kind === 'act' && item.decision.action.type === 'click' && !item.outcome.startsWith('error:'))) return check();
  if (scope?.error) return blocked(scope.error);
  const requestedRow = requestedRowOf(text);
  if (requestedRow !== undefined && (requestedRow < 1 || !Number.isSafeInteger(requestedRow) || observation.capture.probeFailed
    || observation.capture.targetsTruncated || new Set(observation.targets.flatMap(item => item.tableRow?.position === requestedRow ? [item.tableRow.table] : [])).size > 1)) {
    return blocked('指定行号无效、采集不完整或对应多个表格');
  }
  if (scoped) {
    if (scoped.length !== 1 || observation.capture.probeFailed || observation.capture.targetsTruncated) return blocked('指定行或字段内无法唯一定位点击目标');
    if (!scoped[0].visible) return { ...base, kind: 'act', action: { type: 'scroll', targetId: scoped[0].id } };
    return undefined;
  }
  const keyboard = keyboardStep(text);
  if (keyboard) {
    if (history.some(item => item.decision.kind === 'act' && item.decision.action.type === 'press')) return check();
    if (!keyboard.input || history.some(item => item.decision.kind === 'act' && item.decision.action.type === 'fill' && !item.outcome.startsWith('error:'))) {
      if (keyboard.key === 'Enter' || EDIT_KEYS.has(keyboard.key)) {
        const focused = targets.filter(item => item.focused && !item.disabled && !item.readOnly && item.control?.selector === pendingInput?.selector
          && item.value === pendingInput?.value && item.role === pendingInput?.role);
        if (!pendingInput || observation.url !== pendingInput.url || focused.length !== 1 || (keyboard.key === 'Enter' && focused[0].enterSubmitsForm)) return blocked('输入焦点或内容已变化，或回车可能提交整张表单');
      }
      return { ...base, kind: 'act', action: { type: 'press', key: keyboard.key } };
    }
  }
  const operationText = text.replace(/[「“"]([^」”"]+)[」”"]/gu, '');
  // “点击下拉选择框”中的“选择”属于控件名称，无需按字段扫描表单。
  if (/点击.*下拉选择框/u.test(operationText)) return undefined;
  // 上传步骤可能只给图片地址加引号，不能拿地址查找表单字段。
  const quotedField = /上传/u.test(operationText) && /^https?:\/\//iu.test(quotes[0] ?? '') ? undefined : quotes[0];
  /**
   * 匹配目标字段的条件：
   * 1. 未指定表格行号，或控件属于指定行
   * 2. 控件有字段名
   * 3. 字段名与引号中的名称一致，未引用字段时按操作文字匹配
   */
  const fields = observation.targets.filter(item => (!requestedRow || item.tableRow?.position === requestedRow) && item.control?.field && (quotedField
    ? fieldName(item.control.field) === fieldName(quotedField) : operationText.includes(fieldName(item.control.field))));
  const fieldTargets = fields.filter(item => item.visible);
  /**
   * 判定指定行无法定位的条件：
   * 1. 步骤中明确指定了表格行号
   * 2. 页面采集成功
   * 3. 控件列表未被截断
   * 4. 当前观测中没有属于指定行的控件
   */
  if (requestedRow && !observation.capture.probeFailed && !observation.capture.targetsTruncated
    && !observation.targets.some(item => item.tableRow?.position === requestedRow)) {
    return blocked(`当前页面没有可定位的第 ${requestedRow} 个数据行，请先完成生成表格行的前置步骤`);
  }
  // 仅识别引号外的操作词，避免将输入值中的“选择”或“上传”误判为操作。
  const fill = /输入|填写/u.test(operationText) && quotes.length >= 2;
  /**
   * 通过控件名称识别输入框的条件：
   * 1. 当前步骤为输入或填写操作
   * 2. 控件类型为文本框、搜索框、数字框或组合框
   * 3. 控件标签或名称与指定字段名一致
   */
  const knownInput = fill && observation.targets.some(item => ['textbox', 'searchbox', 'spinbutton', 'combobox'].includes(item.role ?? '')
    && fieldName(item.control?.label ?? item.name) === fieldName(quotes[0]));
  /**
   * 滚动表单查找字段的条件：
   * 1. 当前观测中未找到对应字段，包括视口外的字段
   * 2. 未指定表格行号
   * 3. 步骤中有明确引用的名称
   * 4. 输入或填写时，未找到同名输入框
   * 5. 仅限上传、选择、输入或填写。输入和填写需明确字段名和值
   * 6. 当前步骤尚未执行任何动作，或仅执行过滚动
   */
  if (!fields.length && !requestedRow && quotedField && !knownInput && (fill || /上传|选择/u.test(operationText))
    && !history.some(item => item.decision.kind === 'act' && item.decision.action.type !== 'scroll')) {
    const forms = targets.filter(item => item.scroll && item.role === 'form-scroll');
    // 仅在表单滚动区域唯一时自动滚动，避免选错容器。
    if (forms.length === 1) {
      const form = forms[0];
      const state = form.scroll!;
      const searches = history.filter(item => item.target?.role === 'form-scroll');
      // 容器变化或滚动失败时停止查找，避免沿用错误的滚动位置。
      if (searches.some(item => item.target?.ref !== form.ref || item.outcome.startsWith('error:'))) return blocked('表单滚动区域已变化或滚动失败');
      // 首次查找从表单顶部开始，后续只向下滚动，避免重复搜索。
      if (!searches.length && state.top > 0) return { ...base, kind: 'act', action: { type: 'scroll', targetId: form.id, direction: 'top' } };
      if (state.top + state.height < state.scrollHeight - 1) return { ...base, kind: 'act', action: { type: 'scroll', targetId: form.id, direction: 'down' } };
    }
  }
  // 同一单元格的下拉框可见时，右侧的输入框仍可能被横向裁剪。
  if (requestedRow && fill) {
    const roles = /下拉框/u.test(operationText) ? ['combobox'] : ['textbox', 'spinbutton', 'searchbox'];
    const inputs = fields.filter(item => roles.includes(item.role ?? '') && !item.date);
    const input = inputs.length === 1 ? inputs[0] : undefined;
    /**
     * 滚动到单元格输入框须同时满足以下条件：
     * 1. 唯一输入框有定位信息
     * 2. 输入框不在可操作区域
     * 3. 本步尚未滚动到该输入框
     */
    if (input?.control && !input.visible && !history.some(item => item.target?.ref === input.ref)) {
      return { ...base, kind: 'act', action: { type: 'scroll', targetId: input.id } };
    }
  }
  if (!fieldTargets.length) {
    /**
     * 将视口外的控件直接滚入视野的条件：
     * 1. 已获取控件的定位信息
     * 2. 控件未被禁用
     * 3. 控件为选择、上传、日期控件，或按钮、文本框、数字框、搜索框
     */
    const hidden = fields.filter(item => item.control && !item.disabled && (item.selection || item.upload || item.date || ['button', 'textbox', 'spinbutton', 'searchbox'].includes(item.role ?? '')));
    // 同一字段有多个上传入口且都不在视口内时，先滚动到第一个入口，再重新观察页面，解决入口存在却无法定位的问题。
    const uploadSlots = hidden.filter(item => item.role === 'file' && item.upload?.group);
    const first = hidden.length === 1 ? hidden[0] : /上传/u.test(text) && uploadSlots.length
      && new Set(uploadSlots.map(item => item.upload!.group)).size === 1
      ? [...uploadSlots].sort((a, b) => a.upload!.slot! - b.upload!.slot!)[0] : undefined;
    if (first && !history.some(item => item.decision.kind === 'act' && item.decision.action.type === 'scroll' && item.target?.ref === first.ref)) return { ...base, kind: 'act', action: { type: 'scroll', targetId: first.id } };
  }

  // 表格普通输入只接受原文明确的一列一值；组合单元格仍由 Agent 根据当前行内控件决定。
  const rowInput = requestedRow && /的[「“"]([^」”"]+)[」”"](?:输入|填写)[「“"]([^」”"]+)[」”"]$/u.exec(text);
  if (rowInput) {
    const inputs = fieldTargets.filter(item => ['textbox', 'spinbutton', 'searchbox'].includes(item.role ?? '') && !item.date);
    if (inputs.length === 1 && new Set(fields.map(item => item.tableRow?.table)).size === 1) {
      const input = inputs[0];
      if (input.disabled || input.readOnly) return blocked('指定表格单元格不可输入');
      if (history.some(item => item.decision.kind === 'act' && item.decision.action.type === 'fill' && item.target?.ref === input.ref)) return check();
      return { ...base, kind: 'act', action: { type: 'fill', targetId: input.id, value: rowInput[2] }, write: write('指定数据行和列显示原文输入值') };
    }
  }

  if (/上传/u.test(text) && history.some(item => item.decision.kind === 'act' && item.decision.action.type === 'upload' && !item.outcome.startsWith('error:'))) return check();
  if (/上传/u.test(text) && !history.some(item => item.decision.kind === 'act' && item.decision.action.type === 'upload')) {
    const urls = extractUploadUrls(text);
    const files = fieldTargets.filter(item => item.role === 'file' && item.upload && !item.disabled);
    if (urls.length && files.length) {
      const multiple = files.filter(item => item.upload!.multiple);
      // 同一个字段的多个入口（批量上传）可能共用一份预览列表。现在确认它们属于同一组、顺序明确且支持多文件后，选择第一个入口批量上传。
      const orderedMultiple = multiple.length > 1 && multiple.every(item => item.upload!.group && Number.isInteger(item.upload!.slot))
        && new Set(multiple.map(item => item.upload!.group)).size === 1
        && new Set(multiple.map(item => item.upload!.slot)).size === multiple.length
        ? [...multiple].sort((a, b) => a.upload!.slot! - b.upload!.slot!) : multiple.length === 1 ? multiple : [];
      if (files.length === 1 || orderedMultiple.length) {
        const target = orderedMultiple[0] ?? files[0];
        if (urls.length === 1 || target.upload!.multiple) return { ...base, kind: 'act', action: { type: 'upload', targetId: target.id, urls }, write: write('对应上传区域出现指定图片的新增预览且无错误') };
      }
      // 其他情况保留原来的分入口上传逻辑
      if (urls.length > 1 && new Set(files.map(item => item.upload!.group)).size === 1) {
        const slots = [...files].sort((a, b) => a.upload!.slot! - b.upload!.slot!).slice(0, urls.length);
        if (slots.length === urls.length && new Set(slots.map(item => item.upload!.slot)).size === slots.length) return { ...base, kind: 'act', action: { type: 'upload', targetId: slots[0].id, targetIds: slots.map(item => item.id), urls }, write: write('对应各槽位依次出现新增图片预览且无错误') };
      }
    }
  }

  const bulk = /(?:勾选|选中|选择).{0,12}前\s*(\d+)\s*(?:条|行|个)/u.exec(operationText);
  const selectAll = /(?:勾选|选中|选择).{0,12}(?:表格.{0,6})?全(?:部|选)|全选(?:表格|数据|记录|行)/u.test(operationText);
  if (bulk || selectAll) {
    // 原文明示表头入口时必须操作该入口，不能用逐行勾选替代。
    if (selectAll && /表头|首行的全选复选框/u.test(text)) {
      const headers = observation.targets.filter(item => item.role === 'checkbox' && item.tableRow?.header);
      if (headers.length !== 1 || observation.capture.probeFailed || observation.capture.targetsTruncated) return blocked('表头全选复选框无法唯一确定或采集不完整');
      const header = headers[0];
      if (!header.visible) return { ...base, kind: 'act', action: { type: 'scroll', targetId: header.id } };
      if (header.disabled) return blocked('表头全选复选框已禁用');
      return header.checked === true ? check() : { ...base, kind: 'act', action: { type: 'set-checked', targetId: header.id, checked: true }, write: write('表头全选复选框已勾选') };
    }
    const boxes = observation.targets.filter(item => item.role === 'checkbox' && item.tableRow && !item.tableRow.header);
    const tables = [...new Set(boxes.map(item => item.tableRow!.table))];
    // 本表是否完整由下方逐行核对的表体总数确认，其他表格缺行不影响本组复选框。
    if (tables.length !== 1 || observation.capture.probeFailed || observation.capture.targetsTruncated) return blocked('表格勾选范围不唯一或采集不完整');
    const rows = boxes.sort((a, b) => a.tableRow!.row - b.tableRow!.row);
    if (!rows.length || new Set(rows.map(item => item.tableRow!.row)).size !== rows.length) return blocked('数据行复选框缺失或一行存在多个候选');
    const count = bulk ? Number(bulk[1]) : rows.length;
    if (!Number.isInteger(count) || count < 1 || count > rows.length) return blocked('表格数据行数量不足或勾选数量无效');
    if (rows.some((item, index) => item.tableRow!.position !== index + 1 || item.tableRow!.total !== rows.length || typeof item.checked !== 'boolean')) return blocked('缺少完整的数据行与复选框对应关系');
    const exact = /仅|只/u.test(operationText);
    const next = rows.find((item, index) => index < count ? item.checked !== true : exact && item.checked === true);
    if (!next) return check();
    if (!next.visible) return { ...base, kind: 'act', action: { type: 'scroll', targetId: next.id } };
    if (next.disabled) return blocked('要求勾选的行已禁用');
    return { ...base, kind: 'act', action: { type: 'set-checked', targetId: next.id, checked: rows.indexOf(next) < count }, write: write('对应数据行达到要求的勾选状态') };
  }

  const dateInputs = fieldTargets.filter(item => item.date);
  const rawDates = quotes.slice(1).filter(item => normalizeDateInputValue(item) !== null);
  if (!rawDates.length) {
    const value = /(?:选择|输入|填写|设置为?)\s*(.+)$/u.exec(text)?.[1].trim();
    if (value && normalizeDateInputValue(value) !== null) rawDates.push(value);
  }
  if (dateInputs.length && rawDates.length) {
    if (new Set(dateInputs.map(item => item.date!.group)).size !== 1) return blocked('日期字段无法唯一关联到同一个日期控件');
    const inputs = [...dateInputs].sort((a, b) => a.date!.position - b.date!.position);
    if (inputs.length !== rawDates.length) return blocked('日期范围必须明确提供起止日期，不能只填写一端');
    const desired = rawDates.map((item, index) => normalizeDateInputValue(item, inputs[index].date!.inputType));
    if (desired.some(item => !item)) return blocked('日期或时间不符合控件格式');
    if (desired.length === 2 && desired[0]! > desired[1]!) return blocked('日期范围的结束日期早于开始日期');
    const index = inputs.findIndex((item, index) => normalizeDateInputValue(item.value ?? '', item.date!.inputType) !== desired[index]);
    if (index < 0) {
      const open = observation.evidence.find(item => item.source === 'date-panels')?.actual === true;
      if (!open) return check();
      const confirms = targets.filter(item => item.dateConfirm);
      if (confirms.length === 1) return confirms[0].disabled ? blocked('日期确认按钮不可用，不能将临时输入值视为已提交')
        : { ...base, kind: 'act', action: { type: 'click', targetId: confirms[0].id }, write: write('日期选择面板已关闭') };
      return { ...base, kind: 'act', action: { type: 'press', key: 'Escape' } };
    }
    const input = inputs[index];
    if (input.disabled) return blocked('日期输入已禁用');
    // 自定义文本框先展开一次，以真实面板识别是否需要时分秒，避免日期时间框拒绝只有日期的输入。
    if (!['date', 'datetime-local'].includes(input.date!.inputType)
      && observation.evidence.find(item => item.source === 'date-panels')?.actual !== true
      && !history.some(item => item.decision.kind === 'act' && item.decision.action.type === 'click' && item.target?.ref === input.ref)) {
      return { ...base, kind: 'act', action: { type: 'click', targetId: input.id } };
    }
    const cells = targets.filter(item => item.dateCell?.value === desired[index]!.slice(0, 10));
    if (cells.length === 1 && cells[0].disabled) return blocked('目标日期不可选');
    if (!input.date!.readOnly) return { ...base, kind: 'act', action: { type: 'fill-date', targetId: input.id, value: rawDates[index] }, write: write('对应日期输入已接收指定日期') };
    if (cells.length === 1) return { ...base, kind: 'act', action: { type: 'click', targetId: cells[0].id }, write: write('对应日期输入已选择指定日期') };
    if (!history.some(item => item.decision.kind === 'act' && item.decision.action.type === 'click' && item.target?.ref === input.ref)) return { ...base, kind: 'act', action: { type: 'click', targetId: input.id } };
    return undefined;
  }

  if (!/选择|勾选|选中|切换|开启|关闭|启用|停用/u.test(text)) return undefined;
  const options = quotes.slice(1);
  const choiceTargets = fields.filter(item => ['checkbox', 'radio', 'switch'].includes(item.role ?? ''));
  if (choiceTargets.length) {
    if (new Set(choiceTargets.map(item => item.control?.group)).size !== 1 || !choiceTargets[0].control?.group) return blocked('同名选择字段属于多个分组，无法唯一确定操作范围');
    const exclusive = /仅|只/u.test(operationText);
    // 引号中的“关闭”等文字是选项值；取消意图只从引号外的操作描述提取。
    const deselect = /取消/u.test(operationText);
    if (choiceTargets.length === 1 && choiceTargets[0].role === 'switch') {
      const off = deselect || /关闭|停用/u.test(operationText) || options.some(item => ['否', '关', '关闭', '停用'].includes(item));
      const checked = !off && (/开启|启用|打开/u.test(operationText) || options.some(item => ['是', '开', '开启', '启用', '打开'].includes(item)));
      if (!checked && !off) return undefined;
      const target = choiceTargets[0];
      return target.checked === checked ? check() : { ...base, kind: 'act', action: { type: 'set-checked', targetId: target.id, checked }, write: write('开关达到原文要求的状态') };
    }
    if (!options.length || options.some(option => choiceTargets.filter(item => item.control?.label === option).length !== 1)) return undefined;
    if (exclusive && (observation.capture.probeFailed || observation.capture.targetsTruncated)) return blocked('仅选择需要完整的选项分组');
    const target = choiceTargets.find(item => options.includes(item.control!.label) ? item.checked !== !deselect : exclusive && item.checked === true && item.role !== 'radio');
    if (!target) return check();
    if (!target.visible) return { ...base, kind: 'act', action: { type: 'scroll', targetId: target.id } };
    if (target.disabled) return blocked('要求选择的控件已禁用');
    return { ...base, kind: 'act', action: { type: 'set-checked', targetId: target.id, checked: options.includes(target.control!.label) && !deselect }, write: write('对应选项达到原文要求的勾选状态') };
  }
  if (/级联/u.test(text) && options.length > 1) {
    const entries = fieldTargets.filter(item => item.selection || item.role === 'button');
    const combo = entries.find(item => item.selection) ?? (entries.length === 1 ? entries[0] : undefined);
    if (!combo) return undefined;
    const opened = history.some(item => item.decision.kind === 'act' && item.decision.action.type === 'click'
      && item.target?.ref === combo.ref && !item.outcome.startsWith('error:'));
    if (!opened) return { ...base, kind: 'act', action: { type: 'click', targetId: combo.id } };
    const nodes = targets.filter(item => item.cascade && item.cascade.level >= 0);
    if (new Set(nodes.map(item => item.cascade!.panel)).size !== 1) return undefined;
    for (const [level, label] of options.entries()) {
      const candidates = nodes.filter(item => item.cascade!.level === level && (item.control?.label ?? item.name) === label);
      if (candidates.length !== 1) return undefined;
      const node = candidates[0];
      if (node.selected) continue;
      if (node.disabled) return blocked('级联路径中的目标选项已禁用');
      return { ...base, kind: 'act', action: { type: 'click', targetId: node.id }, write: write('级联框按原文路径选中对应层级') };
    }
    return check();
  }
  // 展开面板可能遮住原输入框，仍可通过面板编号关联可见选项和滚动区域。
  const combos = fields.filter(item => {
    if (!item.selection || item.visible) return Boolean(item.selection);
    return item.selection.expanded && targets.some(target => target.optionPanel && target.optionPanel === item.selection?.panel);
  });
  if (optionPosition(text) !== undefined && (combos.length !== 1 || options.length !== 1)) return blocked('无法唯一关联按位置选择的下拉框');
  if (combos.length !== 1 || options.length !== 1) return undefined;
  const combo = combos[0];
  let option = options[0];
  const position = optionPosition(text);
  if (position !== undefined) {
    const selection = combo.selection!;
    const dismissed = history.some(item => item.decision.kind === 'act' && item.decision.action.type === 'press' && item.decision.action.key === 'Escape');
    if (dismissed) return check();
    if (!selection.native && !selection.expanded) {
      if (history.some(item => item.target?.role === 'option')) return check();
      return { ...base, kind: 'act', action: { type: 'click', targetId: combo.id } };
    }
    const entry = orderedOption(combo, observation, position);
    if (!entry) return blocked('无法确认选项顺序，或指定选项缺失、禁用或同名');
    if (entry.node && !entry.node.visible) return { ...base, kind: 'act', action: { type: 'scroll', targetId: entry.node.id } };
    option = entry.label;
  }
  const mode = /取消/u.test(operationText) ? 'deselect' : /仅|只/u.test(operationText) ? 'exclusive' : 'select';
  const selected = combo.selection!.selected;
  const extra = mode === 'exclusive' ? selected.find(item => item !== option) : undefined;
  if (combo.disabled) return blocked('下拉选择框已禁用');
  if ((mode === 'deselect' ? !selected.includes(option) : selected.includes(option) && !extra)) return combo.selection!.expanded ? { ...base, kind: 'act', action: { type: 'press', key: 'Escape' } } : check();
  if (mode === 'deselect' && !combo.selection!.multiple) return undefined;
  if (combo.selection!.native) return { ...base, kind: 'act', action: { type: 'select-option', targetId: combo.id, option, mode }, write: write('原生下拉框已达到指定选择状态') };
  if (!combo.selection!.expanded) return { ...base, kind: 'act', action: { type: 'click', targetId: combo.id } };
  const nextOption = extra ?? option;
  const candidates = targets.filter(item => item.role === 'option' && (item.control?.label ?? item.name) === nextOption
    && (!combo.selection!.panel || item.optionPanel === combo.selection!.panel));
  if (candidates.length > 1) return blocked(`同一下拉面板中存在多个“${nextOption}”选项，无法唯一选择`);
  if (candidates.length === 1) {
    const candidate = candidates[0];
    if (candidate.disabled) return blocked('目标下拉选项已禁用');
    return { ...base, kind: 'act', action: { type: 'click', targetId: candidate.id }, write: write(extra || mode === 'deselect' ? '同一下拉框中对应选项已取消选择' : '下拉框已选择指定选项') };
  }
  // 搜索值已写入时只等待和补采证据，不重复填写，也不把输入值当成已选值。
  /**
   * 搜索下拉选项须同时满足以下条件：
   * 1. 输入框可见
   * 2. 输入框可编辑
   * 3. 已采集当前输入值
   * 4. 当前值不同于目标选项
   * 5. 本步尚未填写该输入框
   */
  if (combo.visible && !combo.readOnly && combo.value !== undefined && combo.value !== nextOption
    && !history.some(item => item.decision.kind === 'act' && item.decision.action.type === 'fill' && item.target?.ref === combo.ref)) {
    return { ...base, kind: 'act', action: { type: 'fill', targetId: combo.id, value: nextOption } };
  }
  /**
   * 匹配下拉选项滚动容器的条件：
   * 1. 容器属于下拉列表
   * 2. 已采集滚动位置和尺寸
   * 3. 已知下拉面板时，容器必须属于该面板
   */
  const containers = targets.filter(item => item.role === 'scroll-container' && item.scroll && (!combo.selection!.panel || item.optionPanel === combo.selection!.panel));
  if (containers.length === 1) {
    const container = containers[0];
    const state = container.scroll!;
    /**
     * 首次向上滚动下拉列表的条件：
     * 1. 列表当前不在顶部
     * 2. 当前步骤未滚动过该列表，外层表单的滚动不计入
     */
    if (state.top > 0 && !history.some(item => item.decision.kind === 'act' && item.decision.action.type === 'scroll' && item.target?.ref === container.ref)) return { ...base, kind: 'act', action: { type: 'scroll', targetId: container.id, direction: 'up' } };
    if (state.top + state.height < state.scrollHeight - 1) return { ...base, kind: 'act', action: { type: 'scroll', targetId: container.id, direction: 'down' } };
  }
  const waits = history.filter(item => item.decision.kind === 'act' && item.decision.action.type === 'wait').length;
  if (waits < SELECT_RESULT_WAITS.length) return {
    ...base, reason: `等待下拉选项“${nextOption}”出现后重新取证`, kind: 'act',
    action: { type: 'wait', milliseconds: SELECT_RESULT_WAITS[waits] },
  };
  return blocked(`下拉框已展开，等待并重新取证后仍未观测到“${nextOption}”选项；无法确认搜索结果已加载或选项存在`);
}

/** 先找原来的文件输入框；上传后输入框可能变化，再按原区域和字段找唯一匹配项。这里只查看上传结果，再次上传仍需重新检查控件。 */
export function findUploadTarget(targets: Array<Omit<ObservationTarget, 'id'>>, previous: Omit<ObservationTarget, 'id'> | undefined): Omit<ObservationTarget, 'id'> | undefined {
  if (!previous?.upload) return undefined;
  const inputs = targets.filter(item => item.role === 'file' && item.upload && previous.control?.selector
    && item.control?.selector === previous.control.selector && (!previous.upload!.scope || item.upload.scope === previous.upload!.scope));
  if (inputs.length === 1) return inputs[0];
  const matches = targets.filter(item => ['file', 'upload-region'].includes(item.role ?? '')
    && previous.upload!.scope && item.upload?.scope === previous.upload!.scope
    && item.upload.group === previous.upload!.group && item.control?.field === previous.control?.field);
  return matches.length === 1 ? matches[0] : undefined;
}

/** 对有明确状态的专用动作直接核验，模型不能用页面其他区域的同名文字代替控件状态。 */
export function verifyControlAction(decision: ActionDecision, before: Observation, after: Observation, condition: StepCondition): CheckResult[] | undefined {
  if (decision.kind !== 'act') return undefined;
  if (decision.action.type === 'click') {
    const action = decision.action;
    const previous = before.targets.find(item => item.id === action.targetId);
    if (previous?.role !== 'option' || !previous.optionPanel || typeof previous.selected !== 'boolean') return undefined;
    const combos = before.targets.filter(item => item.selection?.panel === previous.optionPanel && item.control);
    if (combos.length !== 1) return undefined;
    // 选中值插入后输入框的结构路径可能变化；组件面板编号和字段共同约束同一个选择框。
    const matches = after.targets.filter(item => item.selection?.panel === previous.optionPanel && item.control
      && item.control.field === combos[0].control!.field);
    const target = matches.length === 1 ? matches[0] : undefined;
    const label = previous.control?.label ?? previous.name;
    const passed = before.url === after.url && !after.capture.probeFailed && target?.selection
      && target.selection.selected.includes(label) === (combos[0].selection!.multiple ? !previous.selected : true);
    return [{ conditionId: condition.id, by: 'rule', status: passed ? 'PASS' : 'BLOCKED', actual: target ?? '无法关联选项所属选择框', evidenceIds: [`${after.id}-targets`] }];
  }
  if (!['set-checked', 'select-option', 'fill-date', 'upload'].includes(decision.action.type)) return undefined;
  const action = decision.action;
  if (action.type === 'upload') {
    const states = (action.targetIds ?? [action.targetId]).map(id => {
      const previous = before.targets.find(item => item.id === id);
      const target = findUploadTarget(after.targets, previous);
      const count = action.targetIds ? 1 : action.urls.length;
      const priorPreviews = uploadPreviewIdentities(previous?.upload?.previews ?? []);
      const added = uploadPreviewIdentities(target?.upload?.previews ?? []);
      for (const preview of priorPreviews) {
        const index = added.indexOf(preview);
        if (index >= 0) added.splice(index, 1);
      }
      return { target, added, count };
    });
    const passed = before.url === after.url && !after.capture.probeFailed && states.every(({ target, added, count }) =>
      target?.upload && !target.upload.pending && !target.upload.errors.length && added.length === count);
    return [{ conditionId: condition.id, status: passed ? 'PASS' : 'BLOCKED', by: 'rule', actual: states, evidenceIds: [`${after.id}-targets`] }];
  }
  const previous = 'targetId' in action ? before.targets.find(item => item.id === action.targetId) : undefined;
  const matches = after.targets.filter(item => previous?.control?.selector && item.control?.selector === previous.control.selector);
  const target = matches.length === 1 ? matches[0] : undefined;
  const passed = !!target && !target.disabled && (action.type === 'set-checked' ? target.checked === action.checked
    : action.type === 'select-option' ? action.mode === 'deselect' ? !target.selection?.selected.includes(action.option)
      : target.selection?.selected.includes(action.option) && (action.mode !== 'exclusive' || target.selection.selected.length === 1)
      : action.type === 'fill-date' && normalizeDateInputValue(target.value ?? '', target.date?.inputType) === normalizeDateInputValue(action.value, target.date?.inputType));
  return [{ conditionId: condition.id, status: passed ? 'PASS' : 'BLOCKED', by: 'rule', actual: target ?? '动作后无法唯一关联原控件', evidenceIds: [`${after.id}-targets`] }];
}
