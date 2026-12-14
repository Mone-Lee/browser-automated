/** 为判定服务统一选择环境代理或系统代理，避免调用方的启动参数决定网络可用性。 */
import { execFileSync } from 'node:child_process';
import { EnvHttpProxyAgent, fetch } from 'undici';
import type { Fetch } from '@typesafe-ai/sdk';
import { parseMacOSProxyExceptions } from '#browser-core/proxy-env';

/** 创建客户端专用传输；显式环境代理优先，缺失时读取 macOS 手动代理，不修改全局网络配置。 */
export function createTypeSafeFetch(): Fetch {
  let httpProxy = process.env.http_proxy || process.env.HTTP_PROXY;
  let httpsProxy = process.env.https_proxy || process.env.HTTPS_PROXY;
  let noProxy = process.env.no_proxy ?? process.env.NO_PROXY;

  if (!httpProxy && !httpsProxy && process.platform === 'darwin') {
    let settings = '';
    try {
      settings = execFileSync('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', timeout: 1_000 });
    } catch {
      // 系统代理不可读取时仍允许直连，由实际请求报告网络错误。
    }
    for (const protocol of ['HTTP', 'HTTPS']) {
      const enabled = new RegExp(`^\\s*${protocol}Enable\\s*:\\s*1\\s*$`, 'm').test(settings);
      const host = settings.match(new RegExp(`^\\s*${protocol}Proxy\\s*:\\s*(\\S+)`, 'm'))?.[1];
      const port = settings.match(new RegExp(`^\\s*${protocol}Port\\s*:\\s*(\\d+)`, 'm'))?.[1];
      if (!enabled || !host || !port) continue;
      const proxy = new URL('http://localhost');
      proxy.hostname = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
      proxy.port = port;
      if (protocol === 'HTTP') httpProxy = proxy.href;
      else httpsProxy = proxy.href;
    }
    noProxy ??= parseMacOSProxyExceptions(settings).join(',');
  }

  const dispatcher = new EnvHttpProxyAgent({ httpProxy, httpsProxy, noProxy });
  // 使用同一依赖提供的请求实现与代理；两套类型对请求体和响应的声明不同，但符合相同的标准协议。
  return ((input, init) => fetch(input, { ...init, dispatcher } as Parameters<typeof fetch>[1])) as Fetch;
}
