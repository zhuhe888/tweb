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
