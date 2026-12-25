/** 封装微信开发者工具命令行调用，只连接已经运行的项目，不打开窗口或更改构建。 */
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { isAbsolute, join, resolve } from 'node:path';

export interface MiniPage {
  path: string;
  pageId: number;
  /** 页面参数仅用于内存中复核页面身份。 */
  query?: Record<string, string>;
}

/** 绑定到单个小程序项目的开发者工具连接。 */
export interface DevtoolsConnection {
  /** 当前连接项目的绝对路径。 */
  path: string;
  /** 开发者工具内置的技能版本，未获取到时为 unavailable。 */
  skillVersion: string;
  /** 调用方适配基准与内置技能版本的比较结果。 */
  versionRelation: string;
  /** 连接时的页面快照，页面切换后仍保留初始信息。 */
  initial: MiniPage;
  /** 重新读取模拟器的当前页面信息。 */
  current(): MiniPage;
  /** 并行读取同一页面的独立信息，不用于操作控件。 */
  read<T>(tool: string, ...args: string[]): Promise<T>;
  /** 在当前项目中调用指定工具，自动附带项目路径和所需的授权参数。 */
  call<T>(tool: string, ...args: string[]): T;
}

/** 开发者工具返回的版本和访问状态。 */
interface DevtoolsStatus {
  /** 开发者工具内置的技能版本。缺失或为空时，报告标记为不可用。 */
  skillVersion?: string;
  /**
   * 调用方适配基准与内置技能版本的比较结果。
   * equal 表示一致，agent_ahead 表示调用方较新，agent_behind 表示调用方较旧。
   */
  versionRelation: string;
  /** 仅当明确返回 false 时，才视为开发者工具登录有效。 */
  loginExpired: boolean;
  /** 后续命令是否需要授权令牌。启用时从环境变量 WECHATIDE_CLI_TOKEN 读取。 */
  cliTokenRequired: boolean;
}

/** 工具可能把错误放在外层、内层结果或文本中的结构化响应里。 */
type ResponseBody = {
  ok?: boolean;
  success?: boolean;
  isError?: boolean;
  error?: unknown;
  errorType?: string;
  code?: string | number;
  errorCode?: string | number;
  message?: string;
  errMsg?: string;
  /** 命令行将原始业务错误放在单数形式的详情中。 */
  detail?: unknown;
  rawResult?: unknown;
  errcode?: string | number;
  errmsg?: string;
  details?: unknown;
  status?: string;
  pending?: boolean;
  taskId?: string;
  result?: ResponseBody;
  content?: { text?: string }[];
};

/** 仅用于比较调用方适配基准与工具内置技能版本，不限制安装版本。 */
const SKILL_BASELINE = '0.4.2';

/**
 * 提取错误详情
 * 只保留格式受限的错误码和已知诊断短语，避免把路径、凭据或页面数据写入报告。
 * 外层可能只给出通用错误类型，具体原因需要从内层错误中提取。
 */
function failureDetails(body: ResponseBody): string {
  const details = new Set<string>();
  const phrases = [
    /(?:\btimed? ?out\b|超时)(?:(?: after)? *\d{1,6} *(?:ms|秒))?/giu,
    /can(?:no|'?)t find runtimeid|connection (?:closed|refused|reset)|socket hang up|target closed|page not found|not connected/giu,
    /登录用户不是该小程序的开发者|登录过期|未登录|未授权|权限不足|连接断开|连接失败|页面不存在|模拟器未运行/gu,
    /(?:请求|操作|访问|调用)(?:过于|太)?频繁|频率超限|超过调用限制|系统繁忙|网络异常|网络错误|请重新登录|appid(?:不存在|无效|校验失败)|invalid appid|too many requests|rate limit exceeded|ECONNRESET|ETIMEDOUT|ENOTFOUND/giu,
  ];
  function collect(value: unknown, depth: number) {
    if (depth > 5 || value == null) return;
    if (typeof value === 'string') {
      if (value.trimStart().startsWith('{')) {
        try { collect(JSON.parse(value), depth + 1); } catch { /* 忽略不完整的响应 */ }
        return;
      }
      for (const pattern of phrases) {
        for (const phrase of value.match(pattern) ?? []) details.add(phrase);
      }
      return;
    }
    const part = value as ResponseBody;
    for (const code of [part.errorType, part.code, part.errorCode, part.errcode]) {
      if (typeof code !== 'string' && typeof code !== 'number') continue;
      if (/^(?:-?\d{1,7}|[A-Z][A-Z_]{1,47})$/u.test(String(code))) details.add(String(code));
    }
    for (const field of [part.message, part.errMsg, part.errmsg, part.error, part.detail, part.rawResult, part.details, part.result]) collect(field, depth + 1);
    if (Array.isArray(part.content)) {
      for (const item of part.content) collect(item?.text, depth + 1);
    }
  }
  collect(body, 0);
  if (details.has('APPID_ERROR') && [...details].some(value => /ETIMEDOUT|timed? ?out|超时/iu.test(value))) {
    return '：微信开发者工具校验 AppID 时超时（' + [...details].slice(0, 6).join('，') + '）';
  }
  return details.size ? '：' + [...details].slice(0, 6).join('，') : '';
}

/**
 * 解析工具响应
 * 逐层检查嵌套结果和文本中的错误，校验通过后返回最外层的 result。
 * 待授权、调用失败或响应格式异常时抛出错误，避免暴露原始响应和登录凭据。
 */
export function decodeResponse<T>(body: ResponseBody, tool: string): T {
  for (let part: ResponseBody | undefined = body; part && typeof part === 'object'; part = part.result) {
    if (part.pending || part.status === 'pending') throw new Error(`待授权或确认：${tool}，任务 ${part.taskId ?? '未知'}`);
    if (part.ok === false) throw new Error(`${tool} 调用失败${failureDetails(part)}`);
    if (part.success === false) throw new Error(`${tool} 内层 MCP 调用失败${failureDetails(part)}`);
    if (part.isError || part.error) throw new Error(`${tool} 内层 MCP 错误${failureDetails(part)}`);
    for (const item of part.content ?? []) {
      if (item.text?.startsWith('{')) {
        let nested;
        try { nested = JSON.parse(item.text); } catch { continue; }
        if (nested.success === false || nested.error) throw new Error(`${tool} 内层 MCP 错误${failureDetails(nested)}`);
      }
    }
  }
  if (body.ok !== true || body.result == null) throw new Error(`${tool} 响应格式异常`);
  return body.result as T;
}

/**
 * 调用开发者工具
 * 独立的页面读取可异步执行，操作命令保持串行，超时上限为 15 秒。
 * 失败时记录动作和命令耗时，省略项目路径、输入值和授权参数。
 */
function command<T>(tool: string, args: string[], asyncRead: true): Promise<T>;
function command<T>(tool: string, args: string[], asyncRead: false): T;
function command<T>(tool: string, args: string[], asyncRead: boolean): T | Promise<T> {
  const clientName = 'Codex';
  const timeoutMs = 15_000;
  // 用临时文件接收响应，避免工具退出时管道中的数据被截断。
  const dir = mkdtempSync(join(tmpdir(), 'browser-test-ide-'));
  const file = join(dir, 'response');
  const output = openSync(file, 'wx', 0o600);
  const input = openSync(file, 'r');
  // 删除文件名后仍可读写，关闭两个描述符后文件自动释放。
  unlinkSync(file);
  rmSync(dir, { recursive: true });
  const started = performance.now();
  const argv = ['-c', clientName, tool, ...args];
  const options = { stdio: ['ignore' as const, output, 'ignore' as const], timeout: timeoutMs };
  function finish(status: number | null, error?: Error): T {
    let raw;
    try {
      raw = readFileSync(input, 'utf8');
    } finally {
      closeSync(output);
      closeSync(input);
    }
    const elapsed = Math.round(performance.now() - started);
    const index = args.indexOf('--action');
    const action = index < 0 ? '' : args[index + 1] ?? '';
    const label = /^[a-zA-Z]{1,40}$/u.test(action) ? tool + '.' + action : tool;
    const context = `${label}（耗时 ${elapsed} ms）`;
    if (error) throw new Error((error as NodeJS.ErrnoException).code === 'ETIMEDOUT' ? `${context} 命令超时` : `${context} wechatide 不可用`);
    let body;
    try { body = JSON.parse(raw); } catch { throw new Error(`${context} 进程失败或响应无效`); }
    const value = decodeResponse<T>(body, context);
    if (status !== 0) throw new Error(`${context} 进程异常退出`);
    return value;
  }
  if (!asyncRead) {
    const result = spawnSync('wechatide', argv, options);
    return finish(result.status, result.error);
  }
  return new Promise<T>((resolve, reject) => {
    const child = spawn('wechatide', argv, options);
    let failure: Error | undefined;
    child.on('error', error => { failure = error; });
    child.once('close', (status, signal) => {
      if (signal === 'SIGTERM') failure = Object.assign(new Error(), { code: 'ETIMEDOUT' });
      try { resolve(finish(status, failure)); } catch (error) { reject(error); }
    });
  });
}

function invoke<T>(tool: string, ...args: string[]): T {
  return command<T>(tool, args, false);
}

/**
 * 入口函数
 * 检查版本关系、登录和授权状态，按绝对路径定位已打开的小程序项目。
 * 省略路径时必须只有一个候选项目。成功读取当前页后，返回初始页面信息和项目操作方法。
 */
export function connectDevtools(project?: string): DevtoolsConnection {
  // 通过 invoke 检查开发者工具的技能版本和登录状态，确保调用方与工具之间的兼容性。
  const status = invoke<DevtoolsStatus>('check_wechatide_status', '--skill-version', SKILL_BASELINE);
  // 版本有差异时继续验证实际调用，跳过检查或无法识别版本关系时停止。
  if (!['equal', 'agent_ahead', 'agent_behind'].includes(status.versionRelation)) {
    throw new Error('无法确认开发者工具技能版本关系');
  }
  if (status.loginExpired !== false) throw new Error('开发者工具未登录或登录过期');
  if (status.cliTokenRequired !== false && !process.env.WECHATIDE_CLI_TOKEN) throw new Error('开发者工具 CLI 待授权');
  const auth = status.cliTokenRequired ? ['--token', process.env.WECHATIDE_CLI_TOKEN!] : [];
  const list = invoke<{ projects: { projectPath: string }[] }>('project_list', '--scope', 'miniprogram', ...auth);
  if (!Array.isArray(list.projects)) throw new Error('project_list 未返回项目列表');
  if (list.projects.some(item => typeof item?.projectPath !== 'string' || !isAbsolute(item.projectPath))) {
    throw new Error('project_list 未返回有效的项目路径列表');
  }
  if (project && !isAbsolute(project)) throw new Error('--project 需要绝对路径');

  // 检查项目唯一性，避免同时打开多个小程序项目时误操作其他项目
  const candidates = list.projects.filter(item => !project || resolve(item.projectPath) === resolve(project));
  if (candidates.length !== 1) throw new Error('项目不存在或不唯一，请用 --project 指定已打开的小程序项目');
  const path = candidates[0].projectPath;

  /** 每次调用都带上已选项目的路径和所需的授权参数。 */
  function call<T>(tool: string, ...args: string[]) {
    return invoke<T>(tool, '--project', path, ...args, ...auth);
  }

  async function read<T>(tool: string, ...args: string[]): Promise<T> {
    return command<T>(tool, ['--project', path, ...args, ...auth], true);
  }

  /** 实时读取模拟器当前页，页面路径为空或页面标识无效时抛出错误。 */
  function current() {
    const { currentPage } = call<{ currentPage: MiniPage }>('automation_runtime_info', '--action', 'currentPage');
    if (typeof currentPage?.path !== 'string' || !currentPage.path.trim()) throw new Error('模拟器未运行或没有当前页');
    if (!Number.isInteger(currentPage.pageId)) throw new Error('模拟器当前页标识无效');
    return currentPage;
  }
  const skillVersion = typeof status.skillVersion === 'string' ? status.skillVersion.trim() : '';
  return { path, skillVersion: skillVersion || 'unavailable', versionRelation: status.versionRelation, current, call, read, initial: current() };
}
