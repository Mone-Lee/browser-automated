/**
 * 常见步骤句式的确定性解释：输入、选择、切换、勾选、图片上传、登录前提和列表记录断言。
 * 条件文字与规则值全部取自步骤原文的引号内容，不由 Agent 临时拼装；规则覆盖不了的句式返回 undefined，
 * 由调用方直接受阻并提示改写，不用模板削弱或改写原文预期。点击与按键没有原文预期，只声明“页面已有对应响应”，
 * 具体是否发生交给 TypeSafe 基于页面证据判定。
 */
import type { StepIntent } from './types.js';

type Interpretation = Pick<StepIntent, 'kind' | 'scope' | 'conditions'>;

const QUOTED = '“[^”]+”';
const IMAGE_URL = /https?:\/\/[^\s"“”'「」<>，、]+/gu;

function single(kind: Interpretation['kind'], scope: string, expected: string, extra: Partial<Interpretation['conditions'][number]> = {}): Interpretation {
  return { kind, scope: { description: scope }, conditions: [{ id: 'c1', expected, evidenceKind: 'page', ...extra }] };
}

/** 去掉句末的“按顺序”等连接词，使“在某框中，按顺序选择…”可直接作为对象描述。 */
function subjectOf(text: string, action: RegExp): string {
  return text.replace(action, '').replace(/[，,]?\s*(?:按顺序)?\s*$/u, '').trim();
}

/** 返回规则可确定的解释；无法确定的句式返回 undefined。 */
export function ruleIntent(semantic: StepIntent['semantic'], rawText: string): Interpretation | undefined {
  const text = rawText.trim();
  if (semantic === 'Given') {
    // 单独的“打开 <地址>”只是入口动作，宿主已打开并核验入口，没有其他前提需要拆分。
    if (/^打开\s+https?:\/\/\S+$/u.test(text)) return { kind: 'precondition', scope: { description: text }, conditions: [] };
    return /^已登录\S{0,20}$/u.test(text) ? single('login', text, text) : undefined;
  }
  if (semantic === 'Then') {
    if (/^当前查询结果表格中所有数据行前的复选框均为勾选状态$/u.test(text)) {
      return single('assertion', text, `${text}；须唯一确定查询结果表格并完整采集所有数据行的复选框状态，不能仅凭表头全选状态或部分行推定全部已勾选`);
    }
    const rows = /^.*?“([^”]+)”列中存在.*?“([^”]+)”的记录$/u.exec(text);
    return rows ? single('assertion', text, text, { rule: { type: 'rows-exist', column: rows[1], text: rows[2] } }) : undefined;
  }
  if (/^(?:在.{1,80}?)?点击/u.test(text) || /^按\s*(?:Enter|回车)/iu.test(text)) {
    return single('interaction', text, `${text}后，页面或区域已有对应响应（面板、选项状态或页面内容发生变化）`);
  }

  if (/上传/u.test(text)) {
    const urls = text.match(IMAGE_URL) ?? [];
    const clause = text.split(/，\s*图片\s*URL/iu)[0];
    if (!urls.length || !clause || clause === text) return undefined;
    return single('interaction', clause, `${clause}后，对应区域出现${urls.length}张新增图片预览，上传完成且无错误`, { completion: 'upload' });
  }
  // 日期范围必须保留两端取值，交由日期动作层核验格式、先后顺序及面板关闭状态。
  if (/^“[^”]+”选择“\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?”到“\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?”$/u.test(text)) {
    return single('interaction', text, `${text}后，对应日期范围的起止值均已生效且日期选择面板已关闭`);
  }
  if (/^在查询结果表格中，勾选表格首行的全选复选框$/u.test(text)) {
    return single('interaction', text, '查询结果表格的表头全选复选框已勾选');
  }
  const fill = new RegExp(`(?:输入|填写为)(${QUOTED})$`, 'u').exec(text);
  if (fill) {
    const subject = subjectOf(text, /(?:输入|填写为)“[^”]+”$/u);
    return subject ? single('interaction', text, `${subject}的输入框已显示${fill[1]}`) : undefined;
  }
  // 路径分隔符两侧的排版空白不改变选项文字或选择顺序。
  const select = new RegExp(`选择(${QUOTED}(?:\\s*→\\s*${QUOTED})*)$`, 'u').exec(text);
  if (select) {
    const subject = subjectOf(text, new RegExp(`选择${QUOTED}(?:\\s*→\\s*${QUOTED})*$`, 'u'));
    return subject ? single('interaction', text, `${subject}已选择${select[1]}`) : undefined;
  }
  const toggle = /^(.+?)切换为(.+)$/u.exec(text);
  if (toggle) return single('interaction', text, `${toggle[1]}已切换为${toggle[2]}`);
  const check = new RegExp(`勾选(${QUOTED}(?:和${QUOTED})*)$`, 'u').exec(text);
  if (check) {
    const subject = subjectOf(text, new RegExp(`勾选${QUOTED}(?:和${QUOTED})*$`, 'u'));
    return subject ? single('interaction', text, `${subject}已勾选${check[1]}`) : undefined;
  }
  return undefined;
}

/** 取步骤原文中“输入/填写为”的引号取值；没有明确取值时返回 undefined，由调用方受阻而不是猜测。 */
export function fillValueOf(text: string): string | undefined {
  return /(?:输入|填写为)“([^”]+)”$/u.exec(text.trim())?.[1];
}
