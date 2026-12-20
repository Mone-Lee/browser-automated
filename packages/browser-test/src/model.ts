/**
 * 调用方 AI 的本地协作入口：草案、步骤解释、复杂动作与服务不可用时的页面判定通过请求文件交给当前 Agent。
 * 不在 CLI 内连接生成模型服务；普通元素选择与断言优先使用独立的 TypeSafe 客户端。
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ActionRecord, Observation, TableView } from './types.js';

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

/** 页签与菜单必须由步骤完整指名，不能用共享关键词把字段操作替换为其他模块入口。 */
export function matchesNavigationTarget(target: Observation['targets'][number], step: string): boolean {
  if (!['tab', 'menuitem'].includes(target.role ?? '')) return true;
  const label = (target.control?.label ?? target.name).trim().replace(/\s+[（(]?\d+[）)]?$|[（(]\d+[）)]$/u, '').replace(/\s+/gu, '');
  return Boolean(label) && step.replace(/\s+/gu, '').includes(label);
}

/** 比较页面语义和滚动位置，忽略每次快照重新生成的编号、引用及证据时间。 */
export function observationProgressKey(observation: Observation): string {
  return JSON.stringify([
    observation.url, observation.capture,
    observation.targets.map(({ id, ref, ...target }) => target),
    observation.evidence.filter(item => ['body-text', 'table-rows', 'tab-states', 'step-states', 'scroll-positions', 'date-panels'].includes(item.source))
      .map(item => [item.source, item.actual]),
  ]);
}

/**
 * 为模型生成受大小限制的观测副本：按当前步骤排序候选，并将重复结构路径压缩为分组编号。
 * 原始观测、证据和执行用的真实定位路径保持不变；发生裁剪时显式标记，不能据此证明目标不存在。
 *
 * 与 browser-opt 的差异：browser-opt 只执行单条自然语言操作，不需要为“判定”准备证据，也没有这类裁剪。
 * browser-test 要把真实后台的大页面（如数百个目标的表格）交给模型做 PASS/FAIL/BLOCKED 判定，
 * 必须按当前步骤排序、压缩重复布局并限制预算，且用裁剪标记阻止“不存在/全部”类误判，因此在此独立实现。
 */
export function describeObservation(observation: Observation, scope = '') {
  const evidence = (source: string) => observation.evidence.find(item => item.source === source)?.actual;
  const text = String(evidence('body-text') ?? '');
  const rows = (evidence('table-rows') as unknown[] | undefined) ?? [];
  const selectionScope = /复选框|勾选/u.test(scope);
  // 只投影原文明确指名的列；列名不明确时保留原有观测，不能凭关键词猜测业务列。
  const tables = (evidence('table-structure') as TableView[] | undefined) ?? [];
  // 通用行按整页裁剪，结构化行按表独立采集。旧观测没有单表标记时仍按页面状态保守判断。
  const isTableComplete = (table: TableView) => !observation.capture.probeFailed
    && !(table.rowsTruncated ?? observation.capture.rowsTruncated) && table.rowCount === table.rows.length;
  const tableProjection = tables.flatMap(table => {
    const requested = table.headers.flatMap((header, index) => header.trim() && scope.includes(header.trim()) ? [index] : []);
    if (!selectionScope && !requested.length) return [];
    const columns = [...new Set([...table.headers.flatMap((header, index) => /编码|编号|\bID\b/iu.test(header) ? [index] : []), ...requested])];
    return [{
      table: table.index, scope: '当前页面已渲染的数据行',
      columns: columns.map(index => ({ index, name: table.headers[index] })),
      // 例如虚拟表体只挂载了 20 行，即使这 20 行全部保留，也不能据此证明“全部”或“不存在”。
      totalRows: table.rowCount,
      complete: isTableComplete(table),
      rows: table.rows.map(row => ({ row: row.index, cells: columns.map(index => row.cells[index]?.text) })),
    }];
  });
  // 已投影的表格只传行号与所选列，操作目标仍保留本次观测编号，实际定位继续使用原始观测。
  const projectedTables = new Set(tableProjection.map(table => table.table));
  const contextOf = (item: Observation['targets'][number]) => item.tableRow && (selectionScope || projectedTables.has(item.tableRow.table))
    ? `表格${item.tableRow.table}行${item.tableRow.row}` : item.context;
  const candidates = observation.targets.filter(item => item.name.trim() && !['generic', 'row', 'cell', 'columnheader', 'LabelText', 'Iframe', 'image'].includes(item.role ?? ''));
  const terms = [...scope.matchAll(/[「“"]([^」”"]+)[」”"]|[a-z\d_-]{3,}/giu)].map(match => match[1] ?? match[0]);
  const phrases = [...scope.matchAll(/[\p{Script=Han}]{2,}/gu)].flatMap(match => [...match[0]].slice(1).map((char, index) => match[0][index] + char));
  // 评分仅用于候选排序和超限裁剪，不代表唯一性、可点击性或动作授权；最终目标仍由当前页面证据确定。
  // 完整名称匹配加 8 分，所属字段匹配加 12 分，优先保留当前字段，减少同名“请选择”和侧边菜单的干扰。
  // 中文双字片段每次匹配加 2 分；提取出的关键词在名称、字段或行上下文中每命中一项加 4 分，可见性加 2 分。
  // 关键词累计计分，使同时匹配“商品类目”和“请选择”的候选优先于只命中一个关键词的候选。
  // 示例：步骤原文为 点击“商品类目”字段下方的“请选择”入口 时，
  // 可见候选“商品类目 / 请选择”的字段为“商品类目”，获得字段 12 分、中文片段 10 分、关键词 8 分、可见性 2 分，共 32 分；
  // 可见候选“供应商 / 请选择”的字段为“供应商”，只获得中文片段 4 分、关键词 4 分、可见性 2 分，共 10 分。
  // 示例中的完整候选名称都没有连续出现在步骤原文中，因此均不获得完整名称匹配的 8 分。
  const score = (item: Observation['targets'][number]) => {
    const label = item.control?.label ?? item.name;
    const field = item.control?.field;
    // 按钮排版可能插入空格（如“确 认”）；精确命中原文引用的名称应优先于仅匹配所属字段的入口。
    const compactLabel = label.replace(/\s+/gu, '');
    const quotedMatch = terms.some(term => term.replace(/\s+/gu, '') === compactLabel);
    return (quotedMatch ? 24 : 0) + (item.role === 'dialog' && /弹窗|对话框/u.test(scope) ? 24 : 0) + (label && scope.includes(label) ? 8 : 0) + (field && scope.includes(field) ? 12 : 0) + phrases.filter(term => label.includes(term)).length * 2 + terms.filter(term => `${label} ${field ?? ''} ${item.context ?? ''}`.includes(term)).length * 4 + (item.visible ? 2 : 0);
  };
  const targets = [...candidates].sort((a, b) => score(b) - score(a));
  // 表单分组、上传区域和日期分组可能重复携带很长的结构路径，挤占观测预算并导致其他候选被裁掉。
  // 映射表仅在本次观测描述中使用，不跨观测复用；实际动作仍以目标编号查找宿主保存的原始定位信息。
  const paths = new Map<string, string>();
  // 同一路径始终返回同一短编号，不同路径使用不同编号，保留分组相等关系；空路径不生成虚假的分组。
  // 多轮裁剪重建描述时复用该映射，避免仍保留的分组在同一次描述过程中重新编号。
  // 示例：控件分组与上传分组都是路径甲、上传区域是路径乙时，输出为 group: "g1"、upload: { group: "g1", scope: "g2" }。
  // 模型仍能识别“属于同一字段，但区域不同”；下一次观测可能重新编号，不能把这些短编号用于跨步骤定位。
  const pathId = (path: string | undefined) => {
    if (!path) return undefined;
    if (!paths.has(path)) paths.set(path, `g${paths.size + 1}`);
    return paths.get(path);
  };
  // 正文按行保留命中当前步骤关键词的内容，再按原顺序补足；超限时优先丢弃无关行。
  const keywords = [...new Set([...terms, ...phrases].map(item => item.replace(/\s+/gu, '')).filter(item => item.length >= 2))];
  const lines = text.split('\n').map((line, index) => ({ line, index, hit: keywords.some(word => line.replace(/\s+/gu, '').includes(word)) })).filter(item => item.line.trim());
  const joinLines = (items: typeof lines) => [...items].sort((a, b) => a.index - b.index).map(item => item.line).join('\n');
  const keptLines: typeof lines = [];
  let used = 0;
  for (const item of [...lines.filter(item => item.hit), ...lines.filter(item => !item.hit)]) {
    if (used + item.line.length + 1 > 4000) continue;
    keptLines.push(item);
    used += item.line.length + 1;
  }
  let pageText = joinLines(keptLines);
  const tableRows = rows.slice(0, 12);
  const capture = { ...observation.capture, textTruncated: observation.capture.textTruncated || keptLines.length < lines.length, rowsTruncated: observation.capture.rowsTruncated || rows.length > tableRows.length };
  // 勾选证据独立取自原始观测。按表判断行覆盖范围，复选框本身是否被裁剪另看目标截断标记。
  const tableSelection = selectionScope ? {
    capture: { ...observation.capture },
    tables: tables.map(table => ({
      table: table.index, totalRows: table.rowCount, dataRows: table.rows.map(row => row.index),
      complete: isTableComplete(table),
    })),
    boxes: observation.targets.filter(item => item.role === 'checkbox' && item.tableRow).map(item => ({
      ...item.tableRow, checked: item.checked, disabled: item.disabled,
    })),
  } : undefined;
  const describe = () => {
    const contexts = [...new Set(targets.flatMap(item => contextOf(item) ? [contextOf(item)!] : []))];
    return {
      observationId: observation.id, url: observation.url, capture,
      // 分组和区域共用同一编号表，因此上传分组与所属字段相同时仍能关联；日期、上传元数据通过副本压缩。
      // 不向模型传递执行用的真实选择器，也不修改原始控件；值、状态、候选编号及其他判定信息继续保留。
      targets: targets.map(({ id, role, name, control, value, checked, disabled, busy, focused, readOnly, scroll, enterSubmitsForm, date, dateCell, dateConfirm, selection, selected, optionPanel, cascade, tableRow, upload, context, href, visible }) => ({ id, role, name: control?.label ?? name, field: control?.field, group: pathId(control?.group), value, checked, disabled, busy, focused, readOnly, scroll, enterSubmitsForm, date: date ? { ...date, group: pathId(date.group) } : undefined, dateCell, dateConfirm, selection, selected, optionPanel, cascade: cascade ? { ...cascade, panel: pathId(cascade.panel) } : undefined, tableRow, upload: upload ? { ...upload, scope: pathId(upload.scope), group: pathId(upload.group) } : undefined, context: context ? `row${contexts.indexOf(tableRow && (selectionScope || projectedTables.has(tableRow.table)) ? `表格${tableRow.table}行${tableRow.row}` : context) + 1}` : undefined, href, visible })),
      rowContexts: Object.fromEntries(contexts.map((context, index) => [`row${index + 1}`, context])),
      pageText, tableRows: tableProjection.length ? [] : tableRows, tableProjection,
      // 弹窗正文来自独立采集，背景正文裁剪不表示当前弹窗内容缺失。
      dialogs: evidence('dialog-text'),
      // 勾选断言需要完整行状态；单独保留紧凑副本，避免长商品行文本挤掉表头或后续行的实际勾选值。
      tableSelection,
      // 新增项来自宿主对动作前后控件的差集；采集不完整时不能用于证明新增。
      actionChanges: evidence('action-changes'),
      clickResponse: evidence('click-response'),
      enterResponse: evidence('enter-response'),
      // 不再重复传递完整表格布局；表格布局与行文本高度重复；需要完整布局的宿主规则仍直接使用原始观测。
      tableStructureOmitted: Boolean(evidence('table-structure')),
      datePanelOpen: evidence('date-panels'), tabStates: evidence('tab-states'), stepStates: evidence('step-states'), navigationHistory: evidence('navigation-history'),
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
    else if (keptLines.length) {
      // 从末尾丢弃：未命中关键词的行排在命中行之后，因此相关行最后才会被裁掉。
      for (let dropped = 0; keptLines.length && dropped < 1000;) dropped += keptLines.pop()!.line.length + 1;
      pageText = joinLines(keptLines);
      capture.textTruncated = true;
    }
    else if (targets.length) { targets.pop(); capture.targetsTruncated = true; }
    else if (tableProjection.some(table => table.rows.length)) {
      const table = tableProjection.filter(table => table.rows.length).at(-1)!;
      table.rows.pop();
      table.complete = false;
    }
    else if (tableSelection?.boxes.length) {
      tableSelection.boxes.pop();
      tableSelection.capture.targetsTruncated = true;
    }
    else break;
    result = describe();
  }
  return result;
}
