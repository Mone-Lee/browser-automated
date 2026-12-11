/** 验证 reply 命令：校验请求有效后原子写入同编号回复，参数组合错误或请求过期时拒绝。 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const cli = join(process.cwd(), 'packages/browser-test/dist/cli/browser-test.js');
const directories: string[] = [];
afterEach(() => { while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true }); });

function request(expiresAt: string) {
  const directory = mkdtempSync(join(tmpdir(), 'bt-reply-'));
  directories.push(directory);
  writeFileSync(join(directory, 'r1.request.json'), JSON.stringify({ id: 'r1', expiresAt }));
  return join(directory, 'r1.response.json');
}
const reply = (...args: string[]) => execFileSync('node', [cli, 'reply', ...args], { encoding: 'utf8', stdio: 'pipe' });

describe('browser-test reply', () => {
  it('写入带请求编号的简写回复', () => {
    const file = request(new Date(Date.now() + 60_000).toISOString());
    reply(file, '--select', 't3', '--value', '原文值');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ id: 'r1', result: { select: 't3', value: '原文值' } });
    expect(existsSync(`${file}.tmp`)).toBe(false);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o077).toBe(0);
  });

  it('请求已过期或参数组合无效时拒绝回复', () => {
    const expired = request(new Date(Date.now() - 1000).toISOString());
    expect(() => reply(expired, '--select', 't3')).toThrow();
    const invalid = request('无效时间');
    expect(() => reply(invalid, '--select', 't3')).toThrow();
    const valid = request(new Date(Date.now() + 60_000).toISOString());
    expect(() => reply(valid, '--value', 'x')).toThrow();
    expect(() => reply(valid, '--select', 't3', '--blocked', '原因')).toThrow();
    expect(existsSync(valid)).toBe(false);
  });
});
