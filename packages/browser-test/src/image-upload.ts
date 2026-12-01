/** 图片上传素材准备：限时下载并验证图片，支持由浏览器会话管理临时文件生命周期。 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import sharp from 'sharp';

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const IMAGE_TYPES: Record<string, { mime: string; extensions: string[] }> = {
  jpeg: { mime: 'image/jpeg', extensions: ['.jpg', '.jpeg'] },
  png: { mime: 'image/png', extensions: ['.png'] },
  gif: { mime: 'image/gif', extensions: ['.gif'] },
  webp: { mime: 'image/webp', extensions: ['.webp'] },
  avif: { mime: 'image/avif', extensions: ['.avif'] },
  heif: { mime: 'image/heif', extensions: ['.heif', '.heic'] },
  tiff: { mime: 'image/tiff', extensions: ['.tif', '.tiff'] },
};

/** 全部素材验证成功后才上传；会话可接管素材清理，避免异步读取文件时素材已被删除。 */
export async function withImageUploadFiles(
  urls: string[], accept: string | string[], timeoutMs: number, upload: (paths: string[]) => string | Promise<string>,
  retainDirectory?: (directory: string) => void,
): Promise<string> {
  if (!Array.isArray(urls) || !urls.length || urls.length > 10) throw new Error('一次上传需提供 1–10 个图片 URL');
  const directory = await mkdtemp(join(tmpdir(), 'browser-test-upload-'));
  const signal = AbortSignal.timeout(Math.max(1, Math.min(60_000, timeoutMs)));
  let retained = false;
  try {
    const paths: string[] = [];
    for (const [index, source] of urls.entries()) {
      const url = new URL(source);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('图片仅支持无内嵌凭据的 HTTP(S) URL');
      const response = await fetch(url, { signal });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(`下载上传图片失败：HTTP ${response.status}`);
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > MAX_IMAGE_BYTES) throw new Error('上传图片超过 20 MiB 限制');
          chunks.push(part.value);
        }
      } finally {
        await reader.cancel();
      }
      const bytes = Buffer.concat(chunks);
      const metadata = await sharp(bytes, { limitInputPixels: 80_000_000 }).metadata();
      const format = metadata.format === 'heif' && metadata.compression === 'av1' ? 'avif' : metadata.format;
      const type = format && IMAGE_TYPES[format];
      if (!type || !metadata.width || !metadata.height) throw new Error('URL 内容不是受支持的图片格式');
      const accepted = (Array.isArray(accept) ? accept[index] : accept).toLowerCase().split(',').map(item => item.trim()).filter(Boolean);
      if (accepted.length && !accepted.some(item => item === 'image/*' || item === type.mime || type.extensions.includes(item))) {
        throw new Error(`图片格式 ${type.mime} 不符合上传控件的 accept 限制`);
      }
      let filename = url.pathname.split('/').pop() || '';
      try {
        filename = decodeURIComponent(filename);
      } catch {
        // 非法百分号编码保留原文，避免下载成功后仅因文件名解码失败而中断。
      }
      filename = filename.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_').replace(/^[. ]+|[. ]+$/g, '');
      if (!filename) filename = `${index + 1}${type.extensions[0]}`;
      const extension = extname(filename);
      if (!type.extensions.includes(extension.toLowerCase())) filename = `${filename.slice(0, filename.length - extension.length)}${type.extensions[0]}`;
      // 每张图片独立存放，保留来源文件名的同时避免同名素材相互覆盖。
      const imageDirectory = join(directory, String(index + 1));
      await mkdir(imageDirectory);
      const path = join(imageDirectory, filename);
      await writeFile(path, bytes, { mode: 0o600 });
      paths.push(path);
    }
    signal.throwIfAborted();
    if (retainDirectory) {
      retainDirectory(directory);
      retained = true;
    }
    return await upload(paths);
  } finally {
    if (!retained) await rm(directory, { recursive: true, force: true });
  }
}
