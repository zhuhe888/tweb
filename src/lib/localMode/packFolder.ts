/**
 * Offline sticker/emoji pack import (fix6): build the exact
 * `localMode.importPack` payload the assistant's ONLINE import builds
 * after its Bot API fetch round, but from a local pack folder instead
 * — a `manifest.json` plus every sticker file it lists (the shape the
 * hengyi_icon_bot export produces: set_name / title / sticker_type /
 * stickers[{file, emoji, ...}]).
 *
 * The user's machine cannot reach api.telegram.org, so the online
 * path spins forever there; this module is the shared core of the
 * folder path: the assistant UI feeds it File objects, the diag feeds
 * it files read from disk, and both converge on the same
 * localModeImportPack call, so an offline pack lists, applies and
 * persists exactly like an online one.
 *
 * Every validation failure throws an Error with a user-facing Chinese
 * message — the UI toasts it verbatim instead of hanging silently.
 */

import {unzipSync} from 'fflate';

export type PackFolderFile = {
  /** bare file name (no directory part) */
  name: string,
  getBytes: () => Promise<ArrayBuffer>
};

export type PackImportPayload = {
  name: string,
  title: string,
  kind: 'emoji' | 'stickers',
  items: {bytes: ArrayBuffer, mime: string, alt?: string}[]
};

/** The extension -> mime mapping, identical to the online import's. */
export function packFileMime(fileName: string): string {
  const ext = fileName.split('.').pop()?.toLowerCase();
  return ext === 'tgs' ? 'application/x-tgsticker' :
    ext === 'webm' ? 'video/webm' :
    ext === 'mp4' ? 'video/mp4' :
    ext === 'png' ? 'image/png' : 'image/webp';
}

export async function buildPackImportFromFolder(files: PackFolderFile[]): Promise<PackImportPayload> {
  const manifestFile = files.find((file) => file.name === 'manifest.json');
  if(!manifestFile) {
    throw new Error('所选文件夹里没有 manifest.json，请选择完整的图标包文件夹');
  }

  let manifest: any;
  try {
    const text = new TextDecoder().decode(await manifestFile.getBytes());
    manifest = JSON.parse(text);
  } catch(err) {
    throw new Error('manifest.json 格式不对，无法识别这个图标包');
  }

  const setName = typeof manifest?.set_name === 'string' ? manifest.set_name : '';
  const stickers = Array.isArray(manifest?.stickers) ? manifest.stickers : [];
  if(!/^[A-Za-z0-9_]+$/.test(setName) || !stickers.length) {
    throw new Error('manifest.json 格式不对，无法识别这个图标包');
  }

  const byName = new Map(files.map((file) => [file.name, file]));
  const items: PackImportPayload['items'] = [];
  for(const sticker of stickers) {
    const fileName = typeof sticker?.file === 'string' ? sticker.file.split('/').pop() : '';
    const file = fileName ? byName.get(fileName) : undefined;
    if(!file) {
      throw new Error(`图标包文件不完整：缺少 ${fileName || '(未命名)'}，请重新选择整个文件夹`);
    }
    items.push({
      bytes: await file.getBytes(),
      mime: packFileMime(fileName),
      alt: typeof sticker?.emoji === 'string' ? sticker.emoji : undefined
    });
  }

  return {
    name: setName,
    title: typeof manifest?.title === 'string' && manifest.title ? manifest.title : setName,
    kind: manifest?.sticker_type === 'custom_emoji' ? 'emoji' : 'stickers',
    items
  };
}

/**
 * fix9: the folder picker's empty-result decision, extracted so the
 * diag can assert it. The webkitdirectory change handler used to
 * swallow an empty file list (`if(files.length) onPicked(files)`),
 * so on machines where the directory dialog hands back zero files
 * the import died without a trace — no toast, no error, nothing.
 * An empty pick is now an explicit, user-facing error; the UI calls
 * this inside its try block so the message lands in the same toast
 * channel as every other validation failure.
 */
export function assertPackFolderPicked(files: unknown[]): void {
  if(!files.length) {
    throw new Error('没读到所选文件夹里的文件，请改用「从压缩包导入」试试');
  }
}

/**
 * fix9: zip-pack import — the packtool hands the user a .zip, and the
 * single-file picker is a proven path on the user's machine while
 * webkitdirectory is not. Unzips in memory and feeds the entries to
 * the SAME folder builder (bare names, so a zip that wraps the pack
 * in one top-level folder works too), so every manifest validation
 * and the payload shape are shared with the folder path verbatim.
 * Directory entries and macOS resource-fork junk (__MACOSX, ._
 * files) are skipped.
 */
export async function buildPackImportFromZipBytes(bytes: Uint8Array): Promise<PackImportPayload> {
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes);
  } catch(err) {
    throw new Error('压缩包打不开，请确认选的是 .zip 文件');
  }

  const files: PackFolderFile[] = [];
  for(const [entryName, data] of Object.entries(entries)) {
    if(entryName.endsWith('/')) {
      continue;
    }
    const segments = entryName.split('/');
    const bareName = segments[segments.length - 1];
    if(!bareName || segments.includes('__MACOSX') || bareName.startsWith('._')) {
      continue;
    }
    files.push({
      name: bareName,
      getBytes: async() => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
    });
  }

  return buildPackImportFromFolder(files);
}
