/** 基于最新控件状态规划上传、日期、选择和表格勾选；每次只产生一个受门禁约束的动作，并确定性核验直接结果。 */
import { normalizeDateInputValue } from '#browser-core/date-option';
import { requestedRowOf, scopedClickTargets } from './step-rules.js';
import type { ActionDecision, ActionRecord, CheckResult, Observation, ObservationTarget, StepCondition, StepIntent } from './types.js';

/** 仅保留紧邻上一步成功填写的输入身份，不跨场景继承焦点或输入值。 */
export interface PendingInput {
  url: string;
  selector: string;
  value: string;
  role: string;
}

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

/** 只核验原文完整描述的单字段选择结果，复杂组合条件继续交给原判定流程。 */
export function verifyControlCondition(intent: StepIntent, observation: Observation, condition: StepCondition): CheckResult[] | undefined {
  if (intent.semantic !== 'When' || intent.conditions.length !== 1 || condition.evidenceKind !== 'page' || condition.rule) return undefined;
  const match = /^When\s+[「“"]([^」”"]+)[」”"](?:选择|切换为)[「“"]([^」”"]+)[」”"]$/u.exec(intent.source.original);
  if (!match || observation.capture.probeFailed) return undefined;
  const targets = observation.targets.filter(item => fieldName(item.control?.field ?? '') === fieldName(match[1])
    && (item.selection || item.role === 'switch'));
  if (targets.length !== 1) return undefined;
  const target = targets[0];
  const desired = ['是', '开启', '启用'].includes(match[2]) ? true : ['否', '关闭', '停用'].includes(match[2]) ? false : undefined;
  if (!target.selection && desired === undefined) return undefined;
  const passed = target.selection ? target.selection.selected.includes(match[2]) : target.checked === desired;
  return [{ conditionId: condition.id, by: 'rule', status: passed ? 'PASS' : 'BLOCKED', actual: target, evidenceIds: [`${observation.id}-targets`] }];
}

/** 把明确的日期、选择和勾选步骤转成单次动作；语义或范围不明确时交回 Agent，不扩大对象范围。 */
export function planControlAction(intent: StepIntent, observation: Observation, history: ActionRecord[], pendingInput?: PendingInput): ActionDecision | undefined {
  if (intent.semantic !== 'When') return undefined;
  const text = intent.source.original;
  const base = { observationId: observation.id, reason: '依据原文和最新控件状态执行' };
  const check = (): ActionDecision => ({ ...base, kind: 'check', conditionIds: intent.conditions.map(item => item.id) });
  const blocked = (reasonCode: string): ActionDecision => ({ ...base, kind: 'blocked', reasonCode });
  const write = (expected: string) => ({ sourceText: text, expected });
  const quotes = [...text.matchAll(/[「“"]([^」”"]+)[」”"]/gu)].map(match => match[1]);
  const targets = observation.targets.filter(item => item.visible);
  const scoped = scopedClickTargets(text, observation.targets);
  if (scoped && history.some(item => item.decision.kind === 'act' && item.decision.action.type === 'click' && !item.outcome.startsWith('error:'))) return check();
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
  const fields = observation.targets.filter(item => (!requestedRow || item.tableRow?.position === requestedRow) && item.control?.field && (quotes[0]
    ? fieldName(item.control.field) === fieldName(quotes[0]) : text.includes(fieldName(item.control.field))));
  const fieldTargets = fields.filter(item => item.visible);
  if (requestedRow && !observation.capture.probeFailed && !observation.capture.targetsTruncated
    && !observation.targets.some(item => item.tableRow?.position === requestedRow)) {
    return blocked(`当前页面没有可定位的第 ${requestedRow} 个数据行，请先完成生成表格行的前置步骤`);
  }
  if (!fields.length && !requestedRow && quotes[0] && /上传|选择/u.test(text) && !history.some(item => item.decision.kind === 'act' && item.decision.action.type !== 'scroll')) {
    const forms = targets.filter(item => item.scroll && item.role === 'form-scroll');
    if (forms.length === 1) {
      const form = forms[0];
      const state = form.scroll!;
      const startedDown = history.some(item => item.decision.kind === 'act' && item.decision.action.type === 'scroll' && 'direction' in item.decision.action && item.decision.action.direction === 'down');
      if (!startedDown && state.top > 0) return { ...base, kind: 'act', action: { type: 'scroll', targetId: form.id, direction: 'up' } };
      if (state.top + state.height < state.scrollHeight - 1) return { ...base, kind: 'act', action: { type: 'scroll', targetId: form.id, direction: 'down' } };
    }
  }
  if (!fieldTargets.length) {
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
  if (/按\s*(?:Enter|回车)|按下\s*(?:Enter|回车)/iu.test(text) && history.some(item => item.decision.kind === 'act' && item.decision.action.type === 'press' && item.decision.action.key === 'Enter' && !item.outcome.startsWith('error:'))) return check();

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

  if (/按\s*(?:Enter|回车)|按下\s*(?:Enter|回车)/iu.test(text) && !history.length) {
    if (!pendingInput) return blocked('没有紧邻上一步已验证的输入，无法安全执行回车确认');
    const focused = targets.filter(item => item.focused && item.control?.selector === pendingInput.selector && item.value === pendingInput.value && item.role === pendingInput.role);
    if (observation.url !== pendingInput.url || focused.length !== 1 || focused[0].enterSubmitsForm || focused[0].disabled) return blocked('上一步输入焦点或内容已变化，或回车可能提交整张表单');
    return { ...base, kind: 'act', action: { type: 'press', key: 'Enter' } };
  }

  const operationText = text.replace(/[「“"]([^」”"]+)[」”"]/gu, '');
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
    if (tables.length !== 1 || observation.capture.probeFailed || observation.capture.rowsTruncated || observation.capture.targetsTruncated) return blocked('表格勾选范围不唯一或采集不完整');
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
  const choiceTargets = fieldTargets.filter(item => ['checkbox', 'radio', 'switch'].includes(item.role ?? ''));
  if (choiceTargets.length) {
    if (new Set(choiceTargets.map(item => item.control?.group)).size !== 1 || !choiceTargets[0].control?.group) return blocked('同名选择字段属于多个分组，无法唯一确定操作范围');
    const exclusive = /仅|只/u.test(text);
    // 引号中的“关闭”等文字是选项值；取消意图只从引号外的操作描述提取。
    const operation = text.replace(/[「“"]([^」”"]+)[」”"]/gu, '');
    const deselect = /取消/u.test(operation);
    if (choiceTargets.length === 1 && choiceTargets[0].role === 'switch') {
      const off = deselect || /关闭|停用/u.test(operation) || options.some(item => ['否', '关', '关闭', '停用'].includes(item));
      const checked = !off && (/开启|启用|打开/u.test(operation) || options.some(item => ['是', '开', '开启', '启用', '打开'].includes(item)));
      if (!checked && !off) return undefined;
      const target = choiceTargets[0];
      return target.checked === checked ? check() : { ...base, kind: 'act', action: { type: 'set-checked', targetId: target.id, checked }, write: write('开关达到原文要求的状态') };
    }
    if (!options.length || options.some(option => choiceTargets.filter(item => item.control?.label === option).length !== 1)) return undefined;
    const target = choiceTargets.find(item => options.includes(item.control!.label) ? item.checked !== !deselect : exclusive && item.checked === true);
    if (!target) return check();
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
  const combos = fieldTargets.filter(item => item.selection);
  if (combos.length !== 1 || options.length !== 1) return undefined;
  const combo = combos[0];
  const option = options[0];
  const mode = /取消/u.test(text) ? 'deselect' : /仅|只/u.test(text) ? 'exclusive' : 'select';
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
  if (candidates.length === 1) return candidates[0].disabled ? blocked('目标下拉选项已禁用')
    : { ...base, kind: 'act', action: { type: 'click', targetId: candidates[0].id }, write: write(extra || mode === 'deselect' ? '同一下拉框中对应选项已取消选择' : '下拉框已选择指定选项') };
  // 未出现目标时仅填写当前字段的搜索框；其余滚动和异步加载由 Agent 根据新观测处理。
  if (!combo.readOnly && combo.value !== undefined && combo.value !== nextOption && !history.some(item => item.decision.kind === 'act' && item.decision.action.type === 'fill' && item.target?.ref === combo.ref)) return { ...base, kind: 'act', action: { type: 'fill', targetId: combo.id, value: nextOption } };
  const containers = targets.filter(item => item.scroll && (!combo.selection!.panel || item.optionPanel === combo.selection!.panel));
  if (containers.length === 1) {
    const container = containers[0];
    const state = container.scroll!;
    if (state.top > 0 && !history.some(item => item.decision.kind === 'act' && item.decision.action.type === 'scroll')) return { ...base, kind: 'act', action: { type: 'scroll', targetId: container.id, direction: 'up' } };
    if (state.top + state.height < state.scrollHeight - 1) return { ...base, kind: 'act', action: { type: 'scroll', targetId: container.id, direction: 'down' } };
  }
  return undefined;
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
