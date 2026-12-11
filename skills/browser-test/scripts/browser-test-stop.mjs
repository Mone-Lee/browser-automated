/** 停止本仓库的用例执行进程及 browser-test 命名空间的托管浏览器，避免关闭窗口后被后台执行器重新拉起。 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

/** 仅处理已核验的执行器和托管会话，先冻结进程树，再终止并强制清理残留。 */
export async function stopBrowserTests(repositoryRoot) {
  const snapshot = () => execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' }).trim().split('\n').map(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/u.exec(line);
    return match ? { pid: Number(match[1]), parent: Number(match[2]), command: match[3] } : undefined;
  }).filter(Boolean);
  const rows = snapshot();
  const roots = new Set(rows.filter(row => row.pid !== process.pid && [
    `${repositoryRoot}/skills/browser-test/scripts/browser-test.mjs run `,
    `${repositoryRoot}/packages/browser-test/dist/cli/browser-test.js run `,
  ].some(entry => row.command.includes(entry))).map(row => row.pid));
  const directory = join(homedir(), '.agent-browser', 'namespaces', 'browser-test', 'run');
  try {
    for (const file of readdirSync(directory).filter(name => name.endsWith('.pid'))) {
      const pid = Number(readFileSync(join(directory, file), 'utf8').trim());
      const row = rows.find(item => item.pid === pid);
      if (row && basename(row.command.split(/\s+/u)[0]).startsWith('agent-browser')) roots.add(pid);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const selected = new Set(roots);
  // 冻结父进程，阻止清理期间继续创建子进程；随后递归收集已有子进程。
  const signal = (pid, name) => { try { process.kill(pid, name); } catch (error) { if (error.code !== 'ESRCH') throw error; } };
  for (const pid of roots) signal(pid, 'SIGSTOP');
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of snapshot()) if (selected.has(row.parent) && !selected.has(row.pid) && row.pid !== process.pid) {
      selected.add(row.pid);
      signal(row.pid, 'SIGSTOP');
      changed = true;
    }
  }
  const identities = new Map(snapshot().filter(row => selected.has(row.pid)).map(row => [row.pid, row.command]));
  for (const pid of selected) signal(pid, 'SIGTERM');
  for (const pid of selected) signal(pid, 'SIGCONT');
  await new Promise(resolve => setTimeout(resolve, 500));
  for (const row of snapshot()) if (selected.has(row.pid) && identities.get(row.pid) === row.command) signal(row.pid, 'SIGKILL');
  const remaining = snapshot().filter(row => selected.has(row.pid));
  if (remaining.length) throw new Error(`停止后仍有残留进程：${remaining.map(row => row.pid).join(', ')}`);
  console.log(`已停止执行并清理托管进程（${selected.size} 个）；普通 Chrome 窗口不受影响。`);
}
