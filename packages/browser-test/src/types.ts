/**
 * 定义 XMind 导入及多来源结构化用例与 run 的运行时协议类型；来源文件仅记录在 XMindImport.file，节点不重复携带来源、画布或节点 ID。
 * 运行时类型是内存协议，不替换 browser-core 的同名类型，动作链与检查最终写入 result.json。
 */

/** 保留原文与层级的主题节点，既用于用例分组，也用于保存尚未识别的内容。 */
export interface XMindNode {
  title: string;
  /** 从画布根主题到当前主题的标题序列，包含当前标题，不含画布名称。 */
  path: string[];
  /** 按原始子主题类别分组，例如附属主题 attached、自由主题 detached。 */
  children: Record<string, XMindNode[]>;
  /** 原始主题中除 id、title、children 外的属性，如备注、标签、优先级标记。 */
  raw: Record<string, unknown>;
}

/** 按字段或嵌套布局识别出的用例；不定义业务用例编号，原文编号仅保留在主题内容中。 */
export interface XMindCase {
  title: string;
  /** 字段标记识别为 sections；依据前置条件及操作子树识别为 nested。 */
  structure: 'sections' | 'nested';
  /** 从根主题到用例父主题的标题序列，不含用例自身标题。 */
  modulePath: string[];
  /** 用例主题及完整子树，保留未归入前置、操作或预期分组的内容。 */
  node: XMindNode;
  /** 前置字段节点及其子树，同行内容保留在标题中；无字段时为空数组。 */
  preconditions: XMindNode[];
  /** 操作字段或嵌套布局中的操作节点，保留原有顺序与完整子树。 */
  steps: XMindNode[];
  /** 预期字段或操作的直属附属节点；嵌套布局中父操作与直属子预期通过路径及操作子树保持对应。 */
  expectedResults: XMindNode[];
}

/** XMind 导入或需求、截图、数据整理的统一结果；沿用名称以兼容既有调用，不包含执行结论。 */
export interface XMindImport {
  /** XMind 为导入文件的绝对路径；其他资料为可追溯的单行来源名称，可组合多个来源。 */
  file: string;
  /** 按原文件顺序保存所有画布及完整主题树，包括未识别为用例的节点。 */
  sheets: { title: string; root: XMindNode }[];
  cases: XMindCase[];
  /** 需人工确认的非致命问题及其来源；格式错误则由导入接口抛出异常。 */
  warnings: { /** 触发提示的主题路径，便于不依赖 ID 定位。 */ path: string[]; message: string }[];
}

/** 三种测试结论；未执行步骤用 StepResult 的 execution 区分，不是第四种结论。 */
export type Verdict = 'PASS' | 'FAIL' | 'BLOCKED';

/** 规则判定：只允许这些确定性检查，其余条件交给 TypeSafe 或当前 Agent。 */
export type ConditionRule =
  | { type: 'text-present'; text: string }
  | { type: 'text-absent'; text: string }
  | { type: 'url-contains'; value: string }
  /** 可交互控件的最小数量，不能代替列表记录数。 */
  | { type: 'target-minimum'; count: number }
  | { type: 'target-present'; role?: string; name: string }
  | { type: 'target-absent'; role?: string; name: string }
  /** 指定页签已处于选中状态；名称允许带动态数量后缀。 */
  | { type: 'tab-selected'; name: string }
  /** 至少有一条非空数据行；指定列名时，只匹配该列中的文本。 */
  /** 从第一条数据行起核验指定数量的复选框，不约束后续行。 */
  | { type: 'first-rows-checked'; count: number }
  | { type: 'rows-exist'; column?: string; text?: string }
  | { type: 'rows-all-contain'; text: string; column?: string };

/** 条件只是原文的拆分，不是页面反推的预期。 */
export interface StepCondition {
  id: string;
  expected: string;
  /** 仅标记本步图片上传的直接完成条件；其他业务或视觉预期仍独立核验。 */
  completion?: 'upload';
  /** 页面数据归 page；布局归 visual，使用截图；接口或数据库直接证据归 data。后两者不能附带 rule。 */
  evidenceKind: 'page' | 'data' | 'visual';
  rule?: ConditionRule;
}

/** 每个解释结果始终关联原步骤。 */
export interface StepIntent {
  source: { file: string; scenario: string; line: number; original: string };
  semantic: 'Given' | 'When' | 'Then';
  kind: 'entry' | 'login' | 'precondition' | 'interaction' | 'assertion';
  scope: { description: string; entityKey?: string };
  conditions: StepCondition[];
}

/** 观测中的可操作目标；编号只在该次观测内有效。 */
export interface ObservationTarget {
  id: string;
  ref: string;
  role?: string;
  name: string;
  visible: boolean;
  /** 固定页面探针生成的控件定位信息；执行前重新核对，不接受模型提供的选择器。 */
  control?: { selector: string; label: string; context: string; field?: string; group?: string };
  /** 页面上实际采集的表单值，不包含密码、隐藏字段或文件内容。 */
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  /** 控件自身的加载状态；用于等待页面响应，不代表业务操作已经完成。 */
  busy?: boolean;
  focused?: boolean;
  /** 只采集焦点输入框的文本选区，供键盘动作核验。 */
  selectionStart?: number | null;
  selectionEnd?: number | null;
  readOnly?: boolean;
  /** 只暴露已观测的可滚动下拉容器，不让 Agent 提交任意滚动选择器。 */
  scroll?: { top: number; height: number; scrollHeight: number };
  /** 属于原生表单的普通输入框不能通过独立回车步骤隐式提交整张表单。 */
  enterSubmitsForm?: boolean;
  /** 日期输入的分组和位置用于区分范围起止值；inputType 为 datetime 时表示已观测到时间面板的自定义日期时间框，使用空格分隔日期与时间。只读控件改用已观测的日历面板。 */
  date?: { group: string; position: number; inputType: string; readOnly: boolean; min: string; max: string };
  dateCell?: { value: string };
  dateConfirm?: boolean;
  /** 选择状态来自组件本身，搜索框的输入值不能替代已选值。 */
  selection?: { native: boolean; multiple: boolean; expanded: boolean; panel?: string; selected: string[]; options?: Array<{ label: string; value: string; disabled: boolean }> };
  optionPanel?: string;
  /** 仅为有布局的真实选项记录顺序可信度，虚拟列表不从局部节点推断总序。 */
  optionOrder?: { complete: boolean };
  /** 级联节点所属面板及从 0 开始的菜单列，只沿原文路径逐层选择。 */
  cascade?: { panel: string; level: number };
  /** 下拉选项或级联菜单路径项的实际选中状态，不以焦点或悬停代替。 */
  selected?: boolean;
  /** 表格控件所在的表格、行及是否为表头，不按页面输入框顺序猜测业务行。 */
  tableRow?: { table: number; row: number; header: boolean; /** 排除表头和占位行后，从 1 开始的数据行次序。 */ position?: number; /** 仅能确认完整表体时记录行总数。 */ total?: number };
  /** 文件输入可隐藏；scope 关联可在输入框卸载后继续观察的上传区域，不把文件选中等同于上传成功。 */
  upload?: { accept: string; multiple: boolean; files: string[]; previews: string[]; pending: boolean; errors: string[]; group?: string; slot?: number; scope?: string };
  /** 记录控件所在行、字段等上下文，用于区分同名操作及关联业务对象。 */
  context?: string;
  /** 页面实际链接的地址，不从按钮名称猜测路由。 */
  href?: string;
}

/** 采集是否完整：失败或截断时，“不存在”类结论不可信。 */
export interface ObservationCapture {
  probeFailed: boolean;
  textTruncated: boolean;
  targetsTruncated: boolean;
  rowsTruncated: boolean;
}

/** 表头与数据行按同一表格及列位置采集；只包含可确认列对应关系的表格。 */
export interface TableView {
  index: number;
  headers: string[];
  /** 当前页面实际采集到的数据行总数；与保留行数比较以识别裁剪，不代表全部分页。 */
  rowCount?: number;
  rows: Array<{ index: number; cells: Array<{ text: string; visible: boolean; controls: Array<{ role: string; name: string; visible: boolean }> }> }>;
}

/** 一次实际观测；证据编号形如 o3-text，可在 result.json 中回查。 */
export interface Observation {
  id: string;
  capturedAt: string;
  url: string;
  shot?: string;
  targets: ObservationTarget[];
  capture: ObservationCapture;
  evidence: Array<{ id: string; kind: 'page' | 'data'; source: string; actual: unknown }>;
}

/** 宿主支持的原子动作；模型不能提交脚本、Shell 或未观测的定位器。 */
export type AtomicAction =
  | { type: 'open'; url: string }
  | { type: 'click'; targetId: string }
  | { type: 'fill'; targetId: string; value: string }
  /** 日期值保留原文，由宿主严格归一化；范围起止框分别执行并核验。 */
  | { type: 'fill-date'; targetId: string; value: string }
  | { type: 'select-option'; targetId: string; option: string; mode?: 'select' | 'deselect' | 'exclusive' }
  | { type: 'set-checked'; targetId: string; checked: boolean }
  /** 按原文顺序下载图片并交给已观测的文件输入；不接受本地路径或脚本。 */
  | { type: 'upload'; targetId: string; urls: string[]; /** 多槽位时按 URL 顺序列出目标，首项须等于 targetId。 */ targetIds?: string[] }
  | { type: 'press'; key: string }
  | { type: 'scroll'; direction: 'up' | 'down' | 'left' | 'right' }
  /** 仅滚动最新观测中的元素进入视野，不点击或改变业务数据。 */
  | { type: 'scroll'; targetId: string; /** 指定时滚动容器内容，省略时仅将元素滚入视野。 */ direction?: 'up' | 'down' }
  /** 仅滚动最新观测中经校验的表格单元格，不接受模型提供的选择器。 */
  | { type: 'scroll'; table: number; row: number; column: number }
  | { type: 'wait'; milliseconds: number };

/** 模型只能选择受支持的决定；动作还必须经过宿主门禁。 */
export type ActionDecision = { observationId: string; reason: string } & (
  /** 执行动作 */
  | { kind: 'act'; action: AtomicAction; /** 业务写入必须引用当前操作步骤的原文，并说明可观测的完成结果；不是额外授权。 */ write?: { sourceText: string; expected: string } }
  /** 开始检查条件 */
  | { kind: 'check'; conditionIds: string[] }
  /** 请求人工接管 */
  | { kind: 'handoff'; message: string }
  /** 明确无法继续 */
  | { kind: 'blocked'; reasonCode: string }
);

export interface CheckResult {
  conditionId: string;
  status: Verdict;
  /** 区分确定性规则、TypeSafe jev 与当前 Agent，便于确认实际判定来源。 */
  by: 'rule' | 'typesafe' | 'agent';
  actual: unknown;
  evidenceIds: string[];
}

/** 动作链记录；target 保存动作所引用目标当时的名称与 ref，便于从 observationId + targetId 还原。 */
export interface ActionRecord {
  decision: ActionDecision;
  afterObservationId: string;
  outcome: string;
  target?: { id: string; role?: string; name: string; ref: string };
  /** 多槽位动作保存所有实际写入目标，防止同一步绕过防重检查。 */
  targets?: Array<{ id: string; role?: string; name: string; ref: string }>;
}

/** 未执行步骤单独记录执行状态及停止原因。 */
export type StepResult = { source: StepIntent['source'] } & (
  | { execution: 'not-run'; reason: string }
  | {
      execution: 'executed';
      status: Verdict;
      durationMs: number;
      reason?: string;
      actions: ActionRecord[];
      checks: CheckResult[];
    }
);

export interface ScenarioResult {
  title: string;
  status: Verdict;
  steps: StepResult[];
}

export interface EvidenceRecord {
  id: string;
  observationId: string;
  source: string;
  actual: unknown;
  shot?: string;
}

/** run 的完整结果，写入 result.json；首期只有 Web 真实环境。 */
export interface FeatureResult {
  feature: string;
  featureDigest: string;
  environment: { declaredUrl?: string; actualUrl?: string; source: 'feature' };
  /** 仅记录登录态来源、加载及接管保存结果，不包含凭证或命令原始输出。 */
  authState?: string[];
  platform: 'web';
  runtime: 'browser';
  dataMode: 'real';
  status: Verdict;
  scenarios: ScenarioResult[];
  evidence: EvidenceRecord[];
  rerun: string;
}
