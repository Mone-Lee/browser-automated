/** 基于最新控件状态规划图片上传和自定义下拉选择，并根据同一上传区域的新增预览确定性核验上传结果。 */
import type { ActionDecision, ActionRecord, CheckResult, Observation, ObservationTarget, StepCondition, StepIntent } from './types.js';

/** 控件字段标签允许带必填星号和冒号，业务取值仍须精确匹配。 */
function fieldName(value: string): string {
  return value.replace(/^[\s*＊]+|[\s:：]+$/gu, '');
}

/** 把明确的图片上传和自定义下拉选择步骤转成单次动作；语义或范围不明确时交回 Agent，不扩大对象范围。 */
export function planControlAction(intent: StepIntent, observation: Observation, history: ActionRecord[]): ActionDecision | undefined {
  if (intent.semantic !== 'When') return undefined;
  const text = intent.source.original;
  const base = { observationId: observation.id, reason: '依据原文和最新控件状态执行' };
  const check = (): ActionDecision => ({ ...base, kind: 'check', conditionIds: intent.conditions.map(item => item.id) });
  const blocked = (reasonCode: string): ActionDecision => ({ ...base, kind: 'blocked', reasonCode });
  const write = (expected: string) => ({ sourceText: text, expected });
  const quotes = [...text.matchAll(/[「“"]([^」”"]+)[」”"]/gu)].map(match => match[1]);
  const targets = observation.targets.filter(item => item.visible);
  const fieldTargets = targets.filter(item => item.control?.field && (quotes[0]
    ? fieldName(item.control.field) === fieldName(quotes[0]) : text.includes(fieldName(item.control.field))));

  if (/上传/u.test(text) && history.some(item => item.decision.kind === 'act' && item.decision.action.type === 'upload' && !item.outcome.startsWith('error:'))) return check();

  if (/上传/u.test(text) && !history.some(item => item.decision.kind === 'act' && item.decision.action.type === 'upload')) {
    const urls = text.match(/https?:\/\/[^\s"“”'「」<>，、]+/gu) ?? [];
    const files = fieldTargets.filter(item => item.role === 'file' && item.upload && !item.disabled);
    if (urls.length && files.length) {
      const multiple = files.filter(item => item.upload!.multiple);
      if (files.length === 1 || multiple.length === 1) {
        const target = multiple[0] ?? files[0];
        if (urls.length === 1 || target.upload!.multiple) return { ...base, kind: 'act', action: { type: 'upload', targetId: target.id, urls }, write: write('对应上传区域出现指定图片的新增预览且无错误') };
      }
      if (urls.length > 1 && new Set(files.map(item => item.upload!.group)).size === 1) {
        const slots = [...files].sort((a, b) => a.upload!.slot! - b.upload!.slot!).slice(0, urls.length);
        if (slots.length === urls.length && new Set(slots.map(item => item.upload!.slot)).size === slots.length) return { ...base, kind: 'act', action: { type: 'upload', targetId: slots[0].id, targetIds: slots.map(item => item.id), urls }, write: write('对应各槽位依次出现新增图片预览且无错误') };
      }
    }
  }

  if (!/选择/u.test(text) || /取消|仅|只/u.test(text)) return undefined;
  const options = quotes.slice(1);
  const combos = fieldTargets.filter(item => item.selection && !item.selection.native);
  if (combos.length !== 1 || options.length !== 1) return undefined;
  const combo = combos[0];
  const option = options[0];
  if (combo.disabled) return blocked('下拉选择框已禁用');
  if (combo.selection!.selected.includes(option)) return combo.selection!.expanded ? { ...base, kind: 'act', action: { type: 'press', key: 'Escape' } } : check();
  if (!combo.selection!.expanded) return { ...base, kind: 'act', action: { type: 'click', targetId: combo.id } };
  const candidates = targets.filter(item => item.role === 'option' && (item.control?.label ?? item.name) === option
    && (!combo.selection!.panel || item.optionPanel === combo.selection!.panel));
  if (candidates.length === 1) return candidates[0].disabled ? blocked('目标下拉选项已禁用')
    : { ...base, kind: 'act', action: { type: 'click', targetId: candidates[0].id }, write: write('下拉框已选择指定选项') };
  // 未出现目标时仅填写当前字段的搜索框；其余滚动和异步加载由 Agent 根据新观测处理。
  if (!combo.readOnly && combo.value !== undefined && combo.value !== option && !history.some(item => item.decision.kind === 'act' && item.decision.action.type === 'fill' && item.target?.ref === combo.ref)) return { ...base, kind: 'act', action: { type: 'fill', targetId: combo.id, value: option } };

  return undefined;
}

/** 优先关联原文件输入；预览插入导致路径变化或输入框被替换时，以唯一的同字段上传区域关联只读状态。 */
export function findUploadTarget(targets: Array<Omit<ObservationTarget, 'id'>>, previous: Omit<ObservationTarget, 'id'> | undefined): Omit<ObservationTarget, 'id'> | undefined {
  if (!previous?.upload) return undefined;
  const inputs = targets.filter(item => item.role === 'file' && item.upload && previous.control?.selector
    && item.control?.selector === previous.control.selector && (!previous.upload!.scope || item.upload.scope === previous.upload!.scope));
  if (inputs.length === 1) return inputs[0];
  const matches = targets.filter(item => ['file', 'upload-region'].includes(item.role ?? '')
    && previous.upload!.scope && item.upload?.scope === previous.upload!.scope
    && item.upload.group === previous.upload!.group && item.control?.field === previous.control?.field
    && (item.role !== 'file' || (item.upload.accept === previous.upload!.accept && item.upload.multiple === previous.upload!.multiple)));
  return matches.length === 1 ? matches[0] : undefined;
}

/** 对有明确状态的专用动作直接核验，模型不能用页面其他区域的同名文字代替控件状态。 */
export function verifyControlAction(decision: ActionDecision, before: Observation, after: Observation, condition: StepCondition): CheckResult[] | undefined {
  if (decision.kind !== 'act' || decision.action.type !== 'upload') return undefined;
  const action = decision.action;
  if (action.type === 'upload') {
    const states = (action.targetIds ?? [action.targetId]).map(id => {
      const previous = before.targets.find(item => item.id === id);
      const target = findUploadTarget(after.targets, previous);
      const count = action.targetIds ? 1 : action.urls.length;
      const priorPreviews = previous?.upload?.previews ?? [];
      const added = [...(target?.upload?.previews ?? [])];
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
  return undefined;
}
