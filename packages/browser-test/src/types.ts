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
  /** 日期范围的字段和两端原文，按实际控件类型归一化。 */
  dateRange?: { field: string; start: string; end: string };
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
  /** 本次观测内的目标编号，重新采集后需重新定位。 */
  id: string;
  /** 浏览器快照引用或探针生成的操作路径，可能指向代替隐藏控件接收点击的标签。 */
  ref: string;
  /** 控件的语义角色，用于区分同名按钮、链接和输入框等。 */
  role?: string;
  /** 目标展示名称，表格内的同名操作可附带行编码或行文本。 */
  name: string;
  /** 当前观测中目标是否可见，已采集的表格控件仍可能位于视口外。 */
  visible: boolean;
  /** 固定页面探针生成的控件定位信息；执行前重新核对，不接受模型提供的选择器。 */
  control?: {
    /** 控件自身的结构路径，执行前按此路径复核。 */
    selector: string;
    /** 不附加行身份的控件标签，用于匹配步骤中的名称。 */
    label: string;
    /** 所在行的文本，脱离表格时可为空。 */
    context: string;
    /** 优先取对应列名，无法关联表头时取表单字段名。 */
    field?: string;
    /** 所属控件组的路径，用于区分同名字段。 */
    group?: string;
  };
  /** 页面上实际采集的表单值，不包含密码、隐藏字段或文件内容。 */
  value?: string;
  /** 复选框、单选框或开关的实际勾选状态，缺失时不能推定为未勾选。 */
  checked?: boolean;
  /** 目标是否被禁用。 */
  disabled?: boolean;
  /** 控件自身的加载状态；用于等待页面响应，不代表业务操作已经完成。 */
  busy?: boolean;
  /** 采集时目标是否持有输入焦点。 */
  focused?: boolean;
  /** 焦点输入框的选区起始偏移量，无法读取选区时可为空。 */
  selectionStart?: number | null;
  /** 文本选区的结束偏移量，不含该位置。 */
  selectionEnd?: number | null;
  /** 控件是否只读，用于限制直接填写和键盘编辑。 */
  readOnly?: boolean;
  /** 下拉面板或表单容器的纵向滚动信息，单位为像素。 */
  scroll?: {
    /** 已向下滚动的距离。 */
    top: number;
    /** 容器可视区域的高度。 */
    height: number;
    /** 包含视口外内容的总高度。 */
    scrollHeight: number;
  };
  /** 属于原生表单的普通输入框不能通过独立回车步骤隐式提交整张表单。 */
  enterSubmitsForm?: boolean;
  /** 日期输入框的分组、格式和取值限制。 */
  date?: {
    /** 日期组件的结构路径，同一范围的起止框共用。 */
    group: string;
    /** 组件内输入框的顺序，从 0 开始。 */
    position: number;
    /** 输入类型，自定义日期时间框识别到时间格式时标记为 datetime。 */
    inputType: string;
    /** 是否只允许通过日历面板选择日期。 */
    readOnly: boolean;
    /** 控件声明的最小值，未声明时为空字符串。 */
    min: string;
    /** 控件声明的最大值，未声明时为空字符串。 */
    max: string;
  };
  /** 日历面板中的日期单元格。 */
  dateCell?: {
    /** 单元格标题中的日期值。 */
    value: string;
  };
  /** 是否为日期面板内的确认按钮。 */
  dateConfirm?: boolean;
  /** 选择状态来自组件本身，搜索框的输入值不能替代已选值。 */
  selection?: {
    /** 是否为原生下拉框。 */
    native: boolean;
    /** 是否允许同时选择多个选项。 */
    multiple: boolean;
    /** 控件是否明确标记为已展开。 */
    expanded: boolean;
    /** 控件关联的选项面板编号。 */
    panel?: string;
    /** 已选项的显示文案，不含占位提示。 */
    selected: string[];
    /** 原生下拉框按页面顺序提供的选项。 */
    options?: Array<{
      /** 用户可见的选项文案。 */
      label: string;
      /** 实际提交给原生控件的选项值。 */
      value: string;
      /** 选项自身或所属选项组是否禁用。 */
      disabled: boolean;
    }>;
  };
  /** 选项或滚动容器所属的面板编号，用于关联对应下拉框。 */
  optionPanel?: string;
  /** 仅为有布局的真实选项记录顺序可信度，虚拟列表不从局部节点推断总序。 */
  optionOrder?: {
    /** 面板是否可按完整顺序取值；局部渲染时不能推断首尾。 */
    complete: boolean;
  };
  /** 级联节点所属面板及从 0 开始的菜单列，只沿原文路径逐层选择。 */
  cascade?: {
    /** 级联面板的结构路径。 */
    panel: string;
    /** 所在菜单列的索引，从 0 开始。 */
    level: number;
  };
  /** 下拉选项或级联菜单路径项的实际选中状态，不以焦点或悬停代替。 */
  selected?: boolean;
  /** 控件在本次观测中的行坐标。定位单元格用结构行索引，执行“第几行”用数据行次序。 */
  tableRow?: {
    /** 从 0 开始的表格索引，虚拟表格的独立表头和表体共用同一编号。 */
    table: number;
    /** 从 0 开始的结构行索引，计入表头和占位行，滚动后同一索引可能对应其他记录。 */
    row: number;
    /** 所在行是否含表头单元格，用于排除表头的全选框。 */
    header: boolean;
    /** 从 1 开始的数据行次序，排除表头、测量行等。虚拟表格离开顶部后省略，避免误用局部行号。 */
    position?: number;
    /** 当前表体的数据行总数。虚拟表体可能只渲染部分行时省略，即使仍在顶部。 */
    total?: number;
  };
  /** 文件输入可隐藏；scope 关联可在输入框卸载后继续观察的上传区域，不把文件选中等同于上传成功。 */
  upload?: {
    /** 文件输入声明的可接受类型。 */
    accept: string;
    /** 单个入口是否支持多文件。 */
    multiple: boolean;
    /** 已选择的文件名，不能直接证明上传完成。 */
    files: string[];
    /** 已加载的预览图片地址，用于对比上传前后的变化。 */
    previews: string[];
    /** 所属区域是否仍显示上传中。 */
    pending: boolean;
    /** 所属区域的上传错误提示。 */
    errors: string[];
    /** 同组上传入口的共同容器路径。 */
    group?: string;
    /** 组内文件输入的顺序索引，从 0 开始。 */
    slot?: number;
    /** 上传区域的定位路径，供文件输入卸载后继续核验预览。 */
    scope?: string;
  };
  /** 记录控件所在行、字段等上下文，用于区分同名操作及关联业务对象。 */
  context?: string;
  /** 页面实际链接的地址，不从按钮名称猜测路由。 */
  href?: string;
}

/** 采集是否完整：失败或截断时，“不存在”类结论不可信。 */
export interface ObservationCapture {
  /** 页面探针是否执行失败，失败时不能用空结果证明目标不存在。 */
  probeFailed: boolean;
  /** 页面正文是否被裁剪，未保留的文本仍可能包含目标内容。 */
  textTruncated: boolean;
  /** 操作目标列表是否被裁剪，影响同名目标的唯一性判断。 */
  targetsTruncated: boolean;
  /** 页面级行数据是否可能缺失。任一虚拟表体可能局部渲染，或通用行列表被裁剪，都会置为真。 */
  rowsTruncated: boolean;
}

/** 通用行保留整页文本顺序，能确认所属表格时也可按表筛选。 */
export interface ObservedRow {
  /** 所属表格的结构索引，独立的行节点可能没有所属表格。 */
  table?: number;
  /** 行内是否有单元格且全部为表头单元格。 */
  header: boolean;
  /** 各直接子单元格的文本，按列顺序保留空值。 */
  cells: string[];
}

/** 业务行点击只接受原文指定的列、完整单元格值和操作名称，不根据行序猜测记录。 */
export interface RowClick {
  column: string;
  value: string;
  label: string;
}

/** 可按列对应的表格快照。保留采集时的原始索引，供滚动前重新定位并核对内容。 */
export interface TableView {
  /** 从 0 开始的表格索引。过滤掉结构不明确的表格后，编号可能不连续。 */
  index: number;
  /** 按列顺序排列的表头文本，空表头也保留位置。 */
  headers: string[];
  /** 按本步指定列在快照裁剪前精确查找，保留结构行索引；仍须检查本表是否存在缺行。 */
  lookup?: { column: number; value: string; rows: number[] };
  /** 裁剪前符合结构要求的已渲染数据行数，可能只覆盖虚拟表体的一部分，不代表跨页总数。 */
  rowCount?: number;
  /** 本表是否可能因虚拟渲染或行结构不匹配而缺行。旧观测缺失时沿用页面标记，快照裁剪另按行数判断。 */
  rowsTruncated?: boolean;
  /** 保留的数据行。即使数量等于行数统计，也要结合探针状态和页面截断标记判断完整性。 */
  rows: Array<{
    /** 表内从 0 开始的结构行索引，计入表头，与控件的行索引一致，不能用数组下标替代。 */
    index: number;
    /** 按原始列顺序排列的单元格，与表头逐列对应。 */
    cells: Array<{
      /** 归一化空白后的单元格正文，滚动前用于复核整行内容。 */
      text: string;
      /** 单元格是否完整落在视口和各级容器的可见范围内。 */
      visible: boolean;
      /** 单元格内的按钮和链接，保留各自的可见性以判断是否需要滚动。 */
      controls: Array<{
        /** 控件的语义角色，用于区分按钮和链接。 */
        role: string;
        /** 操作名称，优先取无障碍标签，缺失时取控件正文。 */
        name: string;
        /** 控件自身是否完整可见，宽单元格被部分裁剪时其中的按钮仍可能可见。 */
        visible: boolean;
      }>;
    }>;
  }>;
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
  /** 不传方向时，把目标滚到能看到的位置。传上下方向时，滚动容器里的内容。只有表单支持直接回到顶部。 */
  | { type: 'scroll'; targetId: string; direction?: 'up' | 'down' | 'top' }
  /** 仅滚动最新观测中经校验的表格单元格，不接受模型提供的选择器。 */
  | {
      /** 将指定单元格滚入视野，不触发其中的控件。 */
      type: 'scroll';
      /** 最新表格快照中的表格索引，从 0 开始。 */
      table: number;
      /** 快照中数据行保留的结构行索引，从 0 开始，包含表头所占的位置。 */
      row: number;
      /** 原始表头中的列索引，从 0 开始，不能按筛选后的列顺序编号。 */
      column: number;
    }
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

/** 各场景分别保存文件声明、运行选择及接管后的真实落点。 */
export interface EntryEnvironment {
  declaredUrl?: string;
  selectedUrl?: string;
  actualUrl?: string;
  source: 'feature' | 'explicit' | 'confirmed' | 'missing';
}

export interface ScenarioResult {
  line?: number;
  environment?: EntryEnvironment;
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
  /** 兼容单入口报告，取首场景；完整选择见各场景。 */
  environment: EntryEnvironment;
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
