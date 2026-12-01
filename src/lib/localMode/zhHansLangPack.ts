/*
 * Local mode (PC offline build) — the bundled Simplified Chinese pack.
 *
 * Source (design doc §6.2): the official Telegram translations platform,
 * project "WebK", language "Chinese (Simplified)":
 *   https://translations.telegram.org/zh-hans/webk/export
 * exported 2026-12-01 and converted from the platform's .strings format
 * into LangPackString / LangPackStringPluralized entries (plural variants
 * arrive as `Key_one` / `Key_other` / ... and are regrouped). The pack
 * holds every string the platform has a zh-hans translation for (3,335
 * entries at export time); keys it lacks fall back to the bundled English
 * strings through I18n's normal merge, exactly like the real client.
 * The ten `LocalMode.*` entries at the end are this build's own UI strings
 * (the assistant panel), hand-written — everything else is the platform's.
 *
 * The same data serves both sides of the app:
 * - the worker-side localApi answers langpack.getLangPack / getStrings
 *   from it (the Settings language switch path);
 * - the main thread's I18n.loadLocalLangPack uses it as the first-run
 *   default language in local mode (see lib/langPack.ts).
 */

import type {LangPackDifference, LangPackString} from '@layer';
import zhHansPackJson from '@lib/localMode/zhHansLangPack.json';

export const ZH_HANS_LANG_CODE = 'zh-hans';

type BundledPack = {
  lang_code: string,
  strings: LangPackString[]
};

const bundledPack = zhHansPackJson as unknown as BundledPack;

export const zhHansLangPackStrings: LangPackString[] = bundledPack.strings;

let stringsByKey: Map<string, LangPackString> | undefined;

export function getZhHansString(key: string): LangPackString | undefined {
  stringsByKey ??= new Map(zhHansLangPackStrings.map((string) => [string.key, string]));
  return stringsByKey.get(key);
}

/** The pack as a LangPackDifference (what langpack.getLangPack returns and
 * what I18n applies). `version` is the caller's to fill — both call sites
 * pass App.langPackVersion so the difference machinery stays in step with
 * the client's expected pack version (design doc §6.3). */
export function buildZhHansLangPackDifference(version: number): LangPackDifference {
  return {
    _: 'langPackDifference',
    lang_code: ZH_HANS_LANG_CODE,
    from_version: 0,
    version,
    strings: zhHansLangPackStrings
  };
}
