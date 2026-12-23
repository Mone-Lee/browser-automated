/** 封装开发者工具 0.4.2 协议，只连接已经运行的项目，不打开窗口或更改构建。 */
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { isAbsolute, join, resolve } from 'node:path';

export interface MiniPage {
  path: string;
  pageId: number;
  /** 页面参数仅用于内存中复核页面身份。 */
  query?: Record<string, string>;
}

type ResponseBody = {
  ok?: boolean;
  success?: boolean;
  isError?: boolean;
  error?: unknown;
  errorType?: string;
  status?: string;
  pending?: boolean;
  taskId?: string;
  result?: ResponseBody;
  content?: { text?: string }[];
};

/** 不透传命令行、原始响应或登录凭据。 */
export function decodeResponse<T>(body: ResponseBody, tool: string): T {
  for (let part: ResponseBody | undefined = body; part && typeof part === 'object'; part = part.result) {
    if (part.pending || part.status === 'pending') throw new Error(`待授权或确认：${tool}，任务 ${part.taskId ?? '未知'}`);
    if (part.ok === false) throw new Error(`${tool} 调用失败：${part.errorType ?? '工具返回失败'}`);
    if (part.success === false) throw new Error(`${tool} 内层 MCP 调用失败`);
    if (part.isError || part.error) throw new Error(`${tool} 内层 MCP 错误`);
    for (const item of part.content ?? []) {
      if (item.text?.startsWith('{')) {
        let nested;
        try { nested = JSON.parse(item.text); } catch { continue; }
        if (nested.success === false || nested.error) throw new Error(`${tool} 内层 MCP 错误`);
      }
    }
  }
  if (body.ok !== true || body.result == null) throw new Error(`${tool} 响应格式异常`);
  return body.result as T;
}

function invoke<T>(tool: string, ...args: string[]): T {
  // 工具写管道时可能在缓冲区写完前退出。先解除目录项，进程退出后不会残留页面原文。
  const dir = mkdtempSync(join(tmpdir(), 'browser-test-ide-'));
  const file = join(dir, 'response');
  const output = openSync(file, 'wx', 0o600);
  const input = openSync(file, 'r');
  unlinkSync(file);
  rmSync(dir, { recursive: true });
  let processResult;
  let raw;
  try {
    processResult = spawnSync('wechatide', ['-c', 'Codex', tool, ...args], {
      stdio: ['ignore', output, 'ignore'], timeout: 15000,
    });
    raw = readFileSync(input, 'utf8');
  } finally {
    closeSync(output);
    closeSync(input);
  }
  if (processResult.error) throw new Error((processResult.error as NodeJS.ErrnoException).code === 'ETIMEDOUT' ? `${tool} 命令超时` : 'wechatide 不可用');
  let body;
  try { body = JSON.parse(raw); } catch { throw new Error(`${tool} 进程失败或响应无效`); }
  const value = decodeResponse<T>(body, tool);
  if (processResult.status !== 0) throw new Error(`${tool} 进程异常退出`);
  return value;
}

export function connectDevtools(project?: string) {
  const help = spawnSync('wechatide', ['-h'], { encoding: 'utf8', timeout: 5000 });
  if (help.status !== 0) throw new Error('wechatide 不可用');
  if (!/v0\.4\.2\b/u.test(help.stdout)) throw new Error('不支持的 wechatide 协议');
  const status = invoke<{ versionRelation: string; loginExpired: boolean; cliTokenRequired: boolean }>('check_wechatide_status', '--skill-version', '0.4.2');
  if (!['equal', 'agent_ahead'].includes(status.versionRelation)) throw new Error('开发者工具技能版本不兼容');
  if (status.loginExpired !== false) throw new Error('开发者工具未登录或登录过期');
  if (status.cliTokenRequired !== false && !process.env.WECHATIDE_CLI_TOKEN) throw new Error('开发者工具 CLI 待授权');
  const auth = status.cliTokenRequired ? ['--token', process.env.WECHATIDE_CLI_TOKEN!] : [];
  const list = invoke<{ projects: { projectPath: string }[] }>('project_list', '--scope', 'miniprogram', ...auth);
  if (project && !isAbsolute(project)) throw new Error('--project 需要绝对路径');
  const candidates = list.projects.filter(item => !project || resolve(item.projectPath) === resolve(project));
  if (candidates.length !== 1) throw new Error('项目不存在或不唯一，请用 --project 指定已打开的小程序项目');
  const path = candidates[0].projectPath;
  function call<T>(tool: string, ...args: string[]) {
    return invoke<T>(tool, '--project', path, ...args, ...auth);
  }
  function current() {
    const { currentPage } = call<{ currentPage: MiniPage }>('automation_runtime_info', '--action', 'currentPage');
    if (!currentPage?.path || currentPage.pageId == null) throw new Error('模拟器未运行或没有当前页');
    return currentPage;
  }
  return { path, versionRelation: status.versionRelation, current, call, initial: current() };
}
