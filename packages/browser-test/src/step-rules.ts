/**
 * 集中解释步骤句式、操作范围与按键意图，供生成、候选筛选和执行门禁共同使用。
 * 条件文字与规则值全部取自步骤原文的引号内容，不由 Agent 临时拼装；规则覆盖不了的句式返回 undefined，
 * 由调用方直接受阻并提示改写，不用模板削弱或改写原文预期。点击与按键只核验当步直接响应，
 * 后续业务结果由独立断言核验。
 */
import { normalizeDateInputValue } from '#browser-core/date-option';
import type { Observation, ObservationTarget, RowClick, StepIntent, TableView } from './types.js';

export interface MiniRule {
  kind: 'route' | 'fill' | 'login' | 'page' | 'text' | 'tap' | 'fixed' | 'spec' | 'quantity' | 'rows' | 'order' | 'selection' | 'check';
  /** 引号值保持原文顺序，限定字段、范围和实际操作。 */
  values: string[];
  target?: string;
  scope?: string;
}

type Interpretation = Pick<StepIntent, 'kind' | 'scope' | 'conditions'>;

const QUOTED = '“[^”]+”';
const IMAGE_URL = /https?:\/\/[^\s"“”'「」<>，、]+/gu;

/** 与执行规则放在同一处，供草稿生成和审阅指引复用，区分允许的前端预期与已实现的执行句式。 */
export const ASSERTION_GUIDANCE = `当前 Web run 支持的 Then 句式（继承 Then 的 And 使用相同规则）：
- 页面正文与控件：Then 页面包含“原文”，Then 页面显示“查询”按钮，Then 页面存在“名称”元素。
- 列表记录存在：Then 列表的“列名”列中存在内容为“原文值”的记录。列名、取值和对象范围必须来自原文，不得为套句式补造或丢失限定。
- 步骤条激活：Then “步骤名称”步骤处于当前激活状态。例如原文“当前处于‘直播间商品设置’步骤”规范为 Then “直播间商品设置”步骤处于当前激活状态。核验同名步骤的当前状态标记；页面出现名称不等于激活，不得改成仅包含标题的断言。
- 表格前 N 行：Then 当前查询结果表格中前3行数据行前的复选框均为勾选状态。数字使用原文指定的正整数，按数据行顺序逐行核验，排除表头，不限制后续行。不得用于“仅勾选前 N 行”。
- 表格全选：Then 当前查询结果表格中所有数据行前的复选框均为勾选状态。须完整采集唯一结果表格的数据行及复选框，不能仅凭表头状态推定全部已勾选。
当前小程序执行器的取证范围（platform=miniprogram）：
- 逐步核对前提、操作和断言，And 继承最近的步骤语义。入口可写 Given 本次小程序页面为 "已确认路由" 或可核验的业务页面特征。原文未授权时不得增加写入。
- Then 页面包含“原文”只证明当前页面或活动弹层存在该文本。整行或同一可见容器内同行紧邻的文本节点可核验，不能跨容器、跨行或跨弹层拼接。
- Then 页面显示“原文”按钮需可定位控件。Then “原文选项”已勾选需可回读状态。Then “原文区域”区域仅显示“原文项”需完整列表与本次选择记录。
- 截图只能提供可见效果，不能证明模拟器能读取文本或控件。仅截图出现、缺少验收依据的内容不新增断言。原文明确要求但仅有图片文字、画布、被遮挡内容或缺少对象关联等取证路径时，保留原文并标记具体工具能力 TODO，说明缺少何种证据。不得以页面包含替代局部断言或要求用户重新确认明确需求。
前端冒烟允许核验某种结果，不代表当前执行器已支持描述该结果的任意自然语言。其他句式不能标为可执行；只有在语义、对象范围和结果完全等价时才转换为支持的句式。无法等价表达时保留原文预期并添加具体 todo，说明“当前执行器尚不支持该断言句式，需要补充解释与取证支持”，不得删除预期、改成 When 点击或以更弱断言绕过；这是工具能力缺口，不要求用户重新证明已明确的需求。
草稿生成后以及预览转正式文件前，逐条按最近的 Given/When/Then 展开 And 的继承语义，核对 Then/And 是否符合上述受支持句式；不支持的保留待确认，不能仅因为 Gherkin 语法合法、用户确认或无历史 TODO 就宣称可执行。已有正式文件不自动改写。句式支持只说明可以解释，实际状态仍须运行时依据页面证据核验。`;

function single(kind: Interpretation['kind'], scope: string, expected: string, extra: Partial<Interpretation['conditions'][number]> = {}): Interpretation {
  return { kind, scope: { description: scope }, conditions: [{ id: 'c1', expected, evidenceKind: 'page', ...extra }] };
}

/** 去掉句末的“按顺序”等连接词，使“在某框中，按顺序选择…”可直接作为对象描述。 */
function subjectOf(text: string, action: RegExp): string {
  return text.replace(action, '').replace(/[，,]?\s*(?:按顺序)?\s*$/u, '').trim();
}

/** 行号仅取自引号外的操作描述，避免输入值或按钮名误触发行限定。 */
export function requestedRowOf(text: string): number | undefined {
  const token = /第\s*(\d+|[一二两三四五六七八九十]+)\s*行/u.exec(text.replace(/“[^”]*”/gu, ''))?.[1];
  if (!token) return undefined;
  if (/^\d+$/u.test(token)) return Number(token);
  const digit = (value: string) => '零一二三四五六七八九'.indexOf(value.replace('两', '二'));
  const [tens, units] = token.split('十');
  if (units === undefined) return digit(tens);
  return /^([一二两三四五六七八九]?十[一二三四五六七八九]?)$/u.test(token) ? (tens ? digit(tens) : 1) * 10 + (units ? digit(units) : 0) : -1;
}

/** 未限定业务行时返回 undefined，写了行条件但句式不受支持时返回 null，防止退回全页面操作。 */
export function rowClickOf(raw: string): RowClick | null | undefined {
  const text = raw.replace(/^(?:When|And)\s+/u, '').trim();
  const match = /^在(?:“([^“”]+)”|([^“”]+?))为“([^“”]+)”的行点击“([^“”]+)”$/u.exec(text);
  if (!match) {
    const description = text.replace(/“[^”]*”/gu, '');
    return /^在.*(?:为.*行|的行).*?(?:点击|勾选|输入|填写|选择|切换)/u.test(description) ? null : undefined;
  }
  const column = (match[1] ?? match[2]).trim().replace(/\s+/gu, ' ');
  const value = match[3].trim().replace(/\s+/gu, ' ');
  const label = match[4].trim();
  return column && value && label ? { column, value, label } : null;
}

/** 行号、字段和业务行共用同一组点击候选。已指定范围但无法确认时保留空集合和具体原因。 */
export function scopedClickTargets(text: string, observation: Observation): { targets: ObservationTarget[]; error?: string } | undefined {
  const { targets, capture } = observation;
  const lookup = rowClickOf(text);
  if (lookup === null) return { targets: [], error: '业务行限定句式不受支持' };
  if (lookup) {
    const tables = observation.evidence.find(item => item.source === 'table-structure')?.actual as TableView[] | undefined;
    if (capture.probeFailed || capture.targetsTruncated || !tables?.length) return { targets: [], error: '无法完整采集表格结构或行内控件' };
    const columns = tables.flatMap(table => table.headers.flatMap((header, column) =>
      header.trim() === lookup.column ? [{ table, column }] : []));
    if (columns.length !== 1) return { targets: [], error: `无法唯一定位“${lookup.column}”列` };
    const { table, column } = columns[0];
    // 旧观测没有按列查找结果时，只有完整保留所有数据行才可在宿主侧匹配。
    const rows = table.lookup?.column === column && table.lookup.value === lookup.value ? table.lookup.rows
      : table.rowCount === table.rows.length ? table.rows.filter(row => row.cells[column]?.text.trim() === lookup.value).map(row => row.index) : undefined;
    if ((table.rowsTruncated ?? capture.rowsTruncated) || !rows) return { targets: [], error: '表格采集不完整，无法确认业务记录唯一性' };
    if (rows.length !== 1) return { targets: [], error: `“${lookup.column}”为“${lookup.value}”的记录有 ${rows.length} 条，无法唯一定位` };
    const matches = targets.filter(item => item.tableRow?.table === table.index && item.tableRow.row === rows[0] && !item.tableRow.header
      && ['button', 'link'].includes(item.role ?? '') && (item.control?.label ?? item.name).replace(/\s+/gu, '') === lookup.label.replace(/\s+/gu, ''));
    return matches.length === 1 ? { targets: matches } : { targets: [], error: `目标行内无法唯一定位“${lookup.label}”按钮或链接` };
  }
  const click = /点击“([^”]+)”/u.exec(text);
  if (!click) return undefined;
  const row = requestedRowOf(text);
  const nested = /点击“([^”]+)”字段(?:下方|内|中|下)?的?“([^”]+)”/u.exec(text);
  const label = nested?.[2] ?? click[1];
  const field = nested?.[1] ?? /“([^”]+)”(?:字段|列|中|内|下|的|，|\s)*$/u.exec(text.slice(0, click.index))?.[1];
  if (row === undefined && !field) return undefined;
  const matches = targets.filter(item => (row === undefined || item.tableRow?.position === row)
    && (!field || item.control?.field?.replace(/^[*＊\s]+|[：:\s]+$/gu, '') === field)
    && ['button', 'link', 'menuitem', 'tab', 'combobox', 'treeitem', 'option'].includes(item.role ?? '')
    && [label, field && field + ' / ' + label].some(name => name && name.replace(/\s+/gu, '') === (item.control?.label ?? item.name).replace(/\s+/gu, '')));
  return { targets: matches };
}

/** 只开放页面导航键及输入框内的受限编辑键，浏览器快捷键和隐式提交不在此处授权。 */
export function keyboardStep(raw: string): { key: string; input?: string } | undefined {
  const text = raw.replace(/^(?:When|And)\s+/u, '');
  const match = /^(?:(.+?(?:输入|填写为?)“[^”]+”)\s*[，,]?\s*(?:并|然后|再)?)?按(?:下)?\s*([A-Za-z+]+|回车|制表|退出|上方向|下方向|左方向|右方向|退格|删除|空格)(?:\s*键)?(?:确认)?$/iu.exec(text);
  if (!match) return undefined;
  const aliases: Record<string, string> = { 回车: 'Enter', 制表: 'Tab', 退出: 'Escape', 上方向: 'ArrowUp', 下方向: 'ArrowDown', 左方向: 'ArrowLeft', 右方向: 'ArrowRight', 退格: 'Backspace', 删除: 'Delete', 空格: 'Space', 'ctrl+a': 'Control+a', 'cmd+a': 'Meta+a' };
  const token = match[2].toLowerCase();
  const key = Object.hasOwn(aliases, token) ? aliases[token] : [...PAGE_KEYS].find(item => item.toLowerCase() === token);
  return key ? { key, input: match[1] } : undefined;
}

// 编辑键只能作用于紧邻操作已核验的输入框，不能对页面或按钮发送。
export const EDIT_KEYS = new Set(['Control+a', 'Meta+a', 'Backspace', 'Delete', 'Space']);
export const PAGE_KEYS = new Set(['Enter', 'Escape', 'Tab', 'Shift+Tab', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', ...EDIT_KEYS]);

/** 纯数字仍按业务选项文案处理，只有明确的位置词才按顺序取值。 */
export function optionPosition(text: string): number | undefined {
  const value = /选择“([^”]+)”$/u.exec(text)?.[1] ?? '';
  if (/^(?:最后一(?:个选项|个|项)|末项)$/u.test(value)) return -1;
  if (/^首(?:个|项)$/u.test(value)) return 1;
  const token = /^第(\d+|[一二三四五六七八九])(?:项|个(?:选项)?)$/u.exec(value)?.[1];
  return token ? (/^\d+$/u.test(token) ? Number(token) : '零一二三四五六七八九'.indexOf(token)) : undefined;
}

/** 仅识别单次点击，避免把选择、上传等多步操作中的中间点击当成最终动作。 */
export function singleClickKind(text: string): 'next' | 'ordinary' | undefined {
  const match = /^(?:(?:在|表格第)(?:(?!点击).)+?)?点击“([^”]+)”(?:按钮|链接)?[。！!]?$/u.exec(text.trim());
  if (!match) return undefined;
  return /^(?:(?:保存并|继续|进入)?下一步(?:[，,：:].+)?|next)$/iu.test(match[1].trim()) ? 'next' : 'ordinary';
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
    const prefix = /^当前查询结果表格中前\s*([1-9]\d*)\s*行(?:数据行)?前的复选框均为勾选状态$/u.exec(text);
    if (prefix && Number.isSafeInteger(Number(prefix[1]))) {
      return single('assertion', text, text, { rule: { type: 'first-rows-checked', count: Number(prefix[1]) } });
    }
    if (/^当前查询结果表格中所有数据行前的复选框均为勾选状态$/u.test(text)) {
      return single('assertion', text, `${text}；须唯一确定查询结果表格并完整采集所有数据行的复选框状态，不能仅凭表头全选状态或部分行推定全部已勾选`);
    }
    if (/^“[^”]+”步骤处于当前激活状态$/u.test(text)) {
      return single('assertion', text, `${text}；须有对应步骤的当前状态标记，不能仅凭名称出现判定激活；同名步骤无法唯一对应或缺少状态证据时受阻`);
    }
    const target = /^页面(?:显示|存在|出现|包含)“([^”]+)”(按钮|链接|元素)$/u.exec(text);
    if (target) return single('assertion', text, text, { rule: { type: 'target-present', name: target[1], role: target[2] === '按钮' ? 'button' : target[2] === '链接' ? 'link' : undefined } });
    const body = /^页面(?:显示|包含|出现)“([^”]+)”$/u.exec(text);
    if (body) return single('assertion', text, text, { rule: { type: 'text-present', text: body[1] } });
    const rows = /^.*?“([^”]+)”列中存在.*?“([^”]+)”的记录$/u.exec(text);
    return rows ? single('assertion', text, text, { rule: { type: 'rows-exist', column: rows[1], text: rows[2] } }) : undefined;
  }
  const rowClick = rowClickOf(text);
  if (rowClick === null) return undefined;
  const keyboard = keyboardStep(text);
  if (keyboard) return single('interaction', text, text + '后，页面、焦点、选区或输入内容发生对应变化');
  if (rowClick || /^(?:(?:在|表格第).{1,80}?)?点击/u.test(text)) {
    if (singleClickKind(text) === 'next') return single('interaction', text, '已进入下一步，地址、当前步骤或对应页面内容已切换');
    return single('interaction', text, `${text}后，页面或区域已有对应响应（面板、选项状态或页面内容发生变化）`);
  }

  if (/上传/u.test(text.replace(/“[^”]*”/gu, ''))) {
    if (/^(?:手动|人工)上传“[^”]+”$/u.test(text)) return single('interaction', text, '人工上传完成，对应区域出现新增图片预览且无错误');
    const urls = text.match(IMAGE_URL) ?? [];
    const clause = text.split(/[，,]\s*图片(?:来源)?\s*URL/iu)[0];
    if (!urls.length || !clause || clause === text) return undefined;
    return single('interaction', clause, `${clause}后，对应区域出现${urls.length}张新增图片预览，上传完成且无错误`, { completion: 'upload' });
  }
  // 日期范围必须保留两端取值，交由日期动作层核验格式、先后顺序及面板关闭状态。
  const dates = /^(?:在)?“[^”]+”(?:中)?选择“([^”]+)”\s*(?:到|至)\s*“([^”]+)”$/u.exec(text);
  if (dates && normalizeDateInputValue(dates[1]) && normalizeDateInputValue(dates[2])) {
    return single('interaction', text, `${text}后，对应日期范围的起止值均已生效且日期选择面板已关闭`);
  }
  if (/^在查询结果表格中，勾选表格首行的全选复选框$/u.test(text)) {
    return single('interaction', text, '查询结果表格的表头全选复选框已勾选');
  }
  if (/^(?:在)?(?:查询结果)?(?:表格|列表|数据行)?(?:中[，,]?)?(?:仅|只)?(?:勾选|选中|选择)(?:表格|列表|数据行)?(?:前\s*[1-9]\d*\s*(?:行|条|个)|(?:表头)?全选(?:复选框)?|全部数据行)$/u.test(text) && /表格|列表|数据行/u.test(text)) {
    return single('interaction', text, /表头/u.test(text) ? '表头全选复选框已勾选' : text + '后，指定范围内的数据行已按要求勾选');
  }
  const mode = /^(.*?)(取消|仅|只)(选择|勾选)(“[^”]+”(?:和“[^”]+”)*)$/u.exec(text);
  if (mode && mode[1]) return single('interaction', text, mode[1] + (mode[2] === '取消' ? '已取消' : '仅') + mode[3] + mode[4]);
  const fill = new RegExp(`(?:输入|填写为?)(${QUOTED})$`, 'u').exec(text);
  if (fill) {
    const subject = subjectOf(text, /(?:输入|填写为?)“[^”]+”$/u);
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
  return /(?:输入|填写为?)“([^”]+)”$/u.exec(keyboardStep(text)?.input ?? text.trim())?.[1];
}

/** 小程序仅接受明确动作或可取证的页面条件，禁止由判定服务推导额外操作。 */
export function miniRule(semantic: StepIntent['semantic'], text: string): MiniRule | undefined {
  const values = Array.from(text.matchAll(/[“"]([^”"]+)[”"]/gu), match => match[1]);
  const rule = (kind: MiniRule['kind'], target?: string, scope?: string) => ({ kind, values, target, scope });
  if (semantic === 'Then' && /^当前小程序路由为“[^”]+”$/u.test(text)) return rule('route');
  if (semantic === 'Given') {
    if (/^本次小程序页面为 [“"][^”"]+[”"]$/u.test(text)) return rule('route');
    if (/^已登录(?:测试环境)?小程序$/u.test(text)) return rule('login');
    if (/^位于订单编号为“.+”且包含“.+”的订单详情页$/u.test(text)) return rule('order');
  }
  if (semantic === 'When') {
    if (/^在“[^”]+”输入“[^”]+”$/u.test(text)) return rule('fill', values[0]);
    if (/^勾选“[^”]+”$/u.test(text)) return rule('check', values[0]);
    if (/^(?:在“[^”]+”处)?点击“[^”]+”$/u.test(text)) return rule('tap', values.at(-1), values.length > 1 ? values[0] : undefined);
  }
  if (semantic !== 'When') {
    if (/^位于“.+”的?[^“]*页$/u.test(text)) return rule('page');
    if (/^购买弹层底部固定显示“.+”入口$/u.test(text)) return rule('fixed');
    if (/区域仅显示“.+”$|明细.*(?:子商品为|数量各为)/u.test(text)) return rule('rows');
    if (/“.+”(?:已勾选|处于勾选状态)$/u.test(text)) return rule('selection');
    if (/^(?:页面包含|页面显示)“.+”(?:按钮)?$/u.test(text)) return rule('text');
  }
  if (/在购买弹层使用“.+”下的唯一规格$/u.test(text)) return rule('spec');
  if (/购买弹层的“数量”为“\d+”$/u.test(text)) return rule('quantity');
  return undefined;
}
