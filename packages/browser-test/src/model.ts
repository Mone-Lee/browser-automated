/**
 * 调用方 AI 的本地协作入口：草案、步骤解释、复杂动作与服务不可用时的页面判定通过请求文件交给当前 Agent。
 * 不在 CLI 内连接生成模型服务；普通元素选择与断言优先使用独立的 TypeSafe 客户端。
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ActionRecord, Observation } from './types.js';

/** 调用方注入现有 AI 能力；执行器只依赖结构化问答，不负责选择模型或读取生成模型密钥。 */
export interface ModelClient {
  /** 发送系统提示与结构化输入，返回解析后的 JSON；不能解析时抛出错误。 */
  json(system: string, input: unknown, timeoutMs: number): Promise<unknown>;
}

/** 请求通知只公开文件位置；提示与页面数据保存在本次运行独占的临时目录。 */
export interface AgentRequestNotice {
  type: 'agent-request';
  id: string;
  requestFile: string;
  responseFile: string;
  /** 回复必须在此时间之前送达，超时后该请求作废。 */
  expiresAt: string;
}

/** 文件通道由调用者在运行结束后关闭，清除提示、页面数据与回复。 */
export interface AgentModelClient extends ModelClient {
  close(): Promise<void>;
}

/** 发布请求后等待当前 Agent 的同编号回复；每次使用独立文件，拒绝错配回复与并发请求。 */
export async function createAgentModel(onRequest: (notice: AgentRequestNotice) => void): Promise<AgentModelClient> {
  const directory = await mkdtemp(join(tmpdir(), 'browser-test-agent-'));
  let closed = false;
  let pending = false;
  return {
    async json(system, input, timeoutMs) {
      if (closed) throw new Error('当前 Agent 通道已关闭');
      if (pending) throw new Error('当前 Agent 通道已有待处理请求');
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('当前 Agent 请求的时间预算已耗尽');
      pending = true;
      const id = randomUUID();
      const deadline = Date.now() + timeoutMs;
      const notice: AgentRequestNotice = {
        type: 'agent-request', id, requestFile: join(directory, `${id}.request.json`),
        responseFile: join(directory, `${id}.response.json`), expiresAt: new Date(deadline).toISOString(),
      };
      try {
        await writeFile(notice.requestFile, JSON.stringify({ ...notice, system, input }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        onRequest(notice);
        while (!closed && Date.now() < deadline) {
          let content: string;
          try { content = await readFile(notice.responseFile, 'utf8'); } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            await delay(Math.min(100, Math.max(1, deadline - Date.now())));
            continue;
          }
          if (Date.now() >= deadline) break;
          let reply: unknown;
          try { reply = JSON.parse(content); } catch { throw new Error('当前 Agent 回复不是有效 JSON，请完整写入临时文件后重命名到 responseFile'); }
          if (!reply || typeof reply !== 'object' || !('id' in reply) || reply.id !== id) throw new Error('当前 Agent 回复的请求编号不匹配');
          if ('error' in reply) throw new Error(`当前 Agent 无法完成请求：${String(reply.error)}`);
          if (!('result' in reply)) throw new Error('当前 Agent 回复缺少 result 字段');
          return reply.result;
        }
        throw new Error(closed ? '当前 Agent 通道已关闭' : '等待当前 Agent 回复超时');
      } finally {
        pending = false;
        await Promise.all([rm(notice.requestFile, { force: true }), rm(notice.responseFile, { force: true })]);
      }
    },
    async close() {
      closed = true;
      await rm(directory, { recursive: true, force: true });
    },
  };
}

/** 按当前步骤优先保留目标，并限制整份观测描述；裁剪标记只影响模型输入，原始证据仍完整保存。 */
export function describeObservation(observation: Observation, scope = '') {
  const evidence = (source: string) => observation.evidence.find(item => item.source === source)?.actual;
  const text = String(evidence('body-text') ?? '');
  const rows = (evidence('table-rows') as unknown[] | undefined) ?? [];
  const candidates = observation.targets.filter(item => item.name.trim() && !['generic', 'row', 'cell', 'columnheader', 'LabelText', 'Iframe', 'image'].includes(item.role ?? ''));
  const terms = [...scope.matchAll(/[「“"]([^」”"]+)[」”"]|[a-z\d_-]{3,}/giu)].map(match => match[1] ?? match[0]);
  const phrases = [...scope.matchAll(/[\p{Script=Han}]{2,}/gu)].flatMap(match => [...match[0]].slice(1).map((char, index) => match[0][index] + char));
  const score = (item: Observation['targets'][number]) => {
    const label = item.control?.label ?? item.name;
    return (scope.includes(label) ? 8 : 0) + phrases.filter(term => label.includes(term)).length * 2 + (terms.some(term => `${label} ${item.context ?? ''}`.includes(term)) ? 4 : 0) + (item.visible ? 2 : 0);
  };
  const targets = [...candidates].sort((a, b) => score(b) - score(a));
  // 正文初始上限 4000 字节，表格行初始上限 12 行；超过限制时优先裁剪无关目标，再裁剪表格行，最后裁剪正文。
  let pageText = text.slice(0, 4000);
  const tableRows = rows.slice(0, 12);
  const capture = { ...observation.capture, textTruncated: observation.capture.textTruncated || text.length > pageText.length, rowsTruncated: observation.capture.rowsTruncated || rows.length > tableRows.length };
  const describe = () => {
    const contexts = [...new Set(targets.flatMap(item => item.context ? [item.context] : []))];
    return {
      observationId: observation.id, url: observation.url, capture,
      targets: targets.map(({ id, role, name, control, value, checked, disabled, upload, context, href, visible }) => ({ id, role, name: control?.label ?? name, field: control?.field, group: control?.group, value, checked, disabled, upload, context: context ? `row${contexts.indexOf(context) + 1}` : undefined, href, visible })),
      rowContexts: Object.fromEntries(contexts.map((context, index) => [`row${index + 1}`, context])),
      pageText, tableRows,
      // 不再重复传递完整表格布局；表格布局与行文本高度重复；需要完整布局的宿主规则仍直接使用原始观测。
      tableStructureOmitted: Boolean(evidence('table-structure')),
      tabStates: evidence('tab-states'), navigationHistory: evidence('navigation-history'),
      // actionHistory 仅在模型输入中使用，供模型判断本步实际做过什么，避免在模型输出中重复传递完整动作记录
      // 动作目标只保留编号和名称，长定位路径不参与判定，避免挤掉当前控件状态和正文。
      actionHistory: (evidence('action-history') as ActionRecord[] | undefined)?.map(({ target, targets, ...record }) => ({
        ...record,
        target: target ? { id: target.id, role: target.role, name: target.name } : undefined,
        targets: targets?.map(item => ({ id: item.id, role: item.role, name: item.name })),
      })), evidenceIds: observation.evidence.map(item => item.id),
    };
  };
  let result = describe();
  // 目标、正文与表格行的总字节数不超过 8000 字节；超过时优先裁剪无关目标，再裁剪表格行，最后裁剪正文。
  while (Buffer.byteLength(JSON.stringify(result), 'utf8') > 8000) {
    // 先收敛无关目标，给正文和记录行留出空间，避免大列表挤掉登录及查询结果证据。
    if (targets.length && Buffer.byteLength(JSON.stringify([result.targets, result.rowContexts]), 'utf8') > 4500) { targets.pop(); capture.targetsTruncated = true; }
    else if (tableRows.length) { tableRows.pop(); capture.rowsTruncated = true; }
    else if (pageText.length) { pageText = pageText.slice(0, Math.max(0, pageText.length - 1000)); capture.textTruncated = true; }
    else if (targets.length) { targets.pop(); capture.targetsTruncated = true; }
    else break;
    result = describe();
  }
  return result;
}
