/** 验证 TypeSafe 决策只做选择：填写值、上传地址与写入依据由 CLI 从步骤原文组装，选择方无法提供任意取值。 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const answers: { next: string } = { next: 'check' };
const seen: { options: Record<string, string> } = { options: {} };

vi.mock('@typesafe-ai/sdk', () => ({
  choice: (_question: string, options: Record<string, string>) => { seen.options = options; return { options }; },
  image: () => ({}),
  TypeSafeClient: class { async systemOne() { return { answers: { next: { choice: answers.next } } }; } },
}));

const { createTypeSafeJudge } = await import('../../packages/browser-test/dist/index.js');

const intentOf = (original: string) => ({
  source: { file: 'a.feature', scenario: 's', line: 1, original }, semantic: 'When' as const, kind: 'interaction' as const,
  scope: { description: original }, conditions: [{ id: 'c1', expected: '对应控件已完成', evidenceKind: 'page' as const }],
});
const observation = (targets: Array<Record<string, unknown>>) => ({
  id: 'o1', capturedAt: '', url: 'https://example.com/', targets: targets.map((item, index) => ({ id: `t${index + 1}`, ref: `e${index + 1}`, visible: true, ...item })),
  capture: { probeFailed: false, textTruncated: false, targetsTruncated: false, rowsTruncated: false }, evidence: [],
});

describe('TypeSafe decide', () => {
  beforeEach(() => { process.env.TYPESAFE_API_KEY = 'test'; });

  it('填写：只选择控件，值取自步骤原文', async () => {
    const judge = createTypeSafeJudge();
    answers.next = 'fill_t1';
    const decision = await judge.decide!(intentOf('When “商品标题”输入“自动化测试”'), observation([{ role: 'textbox', name: '商品标题' }, { role: 'button', name: '查询' }]) as never, [], 5000, { agentFallback: false });
    expect(decision).toMatchObject({ kind: 'act', action: { type: 'fill', targetId: 't1', value: '自动化测试' }, write: { expected: '对应控件已完成' } });
    expect(seen.options).not.toHaveProperty('agent');
    expect(seen.options).toHaveProperty('blocked');
    expect(seen.options).not.toHaveProperty('check');
  });

  it('上传：地址取自原文，未提供上传控件之外的选项', async () => {
    const judge = createTypeSafeJudge();
    answers.next = 'upload_t1';
    const decision = await judge.decide!(intentOf('When 上传“商品白底图”，图片URL为“https://a.example/1.jpg”'), observation([{ role: 'file', name: '白底图', upload: { accept: '.jpg', multiple: false, files: [], previews: [], pending: false, errors: [] } }]) as never, [], 5000, { agentFallback: false });
    expect(decision).toMatchObject({ kind: 'act', action: { type: 'upload', targetId: 't1', urls: ['https://a.example/1.jpg'] } });
  });

  it('选择“无法确定”时返回受阻，而不是交给 Agent', async () => {
    const judge = createTypeSafeJudge();
    answers.next = 'blocked';
    const decision = await judge.decide!(intentOf('When “商品标题”输入“自动化测试”'), observation([{ role: 'textbox', name: '商品标题' }]) as never, [], 5000, { agentFallback: false });
    expect(decision?.kind).toBe('blocked');
  });

  it('点击写入类按钮时附带原文依据；原文没有提到的写入按钮不提供选项', async () => {
    const judge = createTypeSafeJudge();
    answers.next = 't1';
    const decision = await judge.decide!(intentOf('When 点击“提交发布”'), observation([{ role: 'button', name: '提交发布' }, { role: 'button', name: '删除' }]) as never, [], 5000, { agentFallback: false });
    expect(decision).toMatchObject({ kind: 'act', action: { type: 'click', targetId: 't1' }, write: { sourceText: '点击“提交发布”' } });
    expect(seen.options).not.toHaveProperty('t2');
  });
});
