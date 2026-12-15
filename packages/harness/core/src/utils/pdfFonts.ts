/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import type { PDFium } from './pdfium/pdfium.esm.js';

const FONT_CACHE_BYTES = 160 * 1024 * 1024;

/** 字体缓存只属于当前文档的子进程；不分发系统字体、不递归扫描字体目录。 */
export function installPDFFonts(module: PDFium): {
  check(): void;
  dispose(): void;
} {
  const fonts = new Map<string, Buffer>();
  const handles = new Map<number, Buffer>();
  const callbacks: number[] = [];
  let bytes = 0;
  let nextHandle = 1;
  let failure: Error | undefined;
  const info = module.wasmExports.malloc(36);
  if (!info) throw new Error('PDF font callback allocation failed.');
  const mapFont = (
    _self: number,
    _weight: number,
    _italic: number,
    charset: number,
  ): number => {
    const candidates = fontCandidates(charset);
    if (candidates.length === 0) return 0;
    try {
      const file = candidates.find((candidate) => fs.existsSync(candidate));
      if (!file)
        throw new Error(
          `No system fallback font is available for PDF character set ${charset}.`,
        );
      const canonical = fs.realpathSync(file);
      let data = fonts.get(canonical);
      if (!data) {
        const size = fs.statSync(canonical).size;
        if (bytes + size > FONT_CACHE_BYTES)
          throw new Error(
            'PDF system fonts exceed the 160 MiB font cache budget.',
          );
        data = fs.readFileSync(canonical);
        fonts.set(canonical, data);
        bytes += data.length;
      }
      const handle = nextHandle++;
      handles.set(handle, data);
      return handle;
    } catch (error) {
      failure ??= error instanceof Error ? error : new Error(String(error));
      return 0;
    }
  };
  const getData = (
    _self: number,
    handle: number,
    table: number,
    destination: number,
    size: number,
  ): number => {
    const data = handles.get(handle);
    if (!data || (table !== 0 && table >>> 0 !== 0x74746366)) return 0;
    // ttcf 请求只接受字体集合；把普通 SFNT 当作 TTC 会使 PDFium 读错表偏移。
    if (table >>> 0 === 0x74746366 && data.toString('ascii', 0, 4) !== 'ttcf')
      return 0;
    if (destination && size >= data.length)
      module.HEAPU8.set(data, destination);
    return data.length;
  };
  const definitions: Array<[(...args: number[]) => number | void, string]> = [
    [() => {}, 'vi'],
    [() => {}, 'vii'],
    [
      (_self, weight, italic, charset, pitch, face, exact) => {
        if (exact) module.setValue(exact, 0, 'i32');
        return mapFont(_self, weight, italic, charset);
      },
      'iiiiiiii',
    ],
    [() => 0, 'iii'],
    [getData, 'iiiiii'],
    [() => 0, 'iiiii'],
    [() => 0, 'iii'],
    [
      (_self, handle) => {
        handles.delete(handle);
      },
      'vii',
    ],
  ];
  module.HEAPU8.fill(0, info, info + 36);
  module.setValue(info, 1, 'i32');
  for (const [index, [callback, signature]] of definitions.entries()) {
    const pointer = module.addFunction(callback, signature);
    callbacks.push(pointer);
    module.setValue(info + 4 + index * 4, pointer, 'i32');
  }
  module._FPDF_SetSystemFontInfo(info);
  return {
    check() {
      if (failure) throw failure;
    },
    dispose() {
      for (const pointer of callbacks) module.removeFunction(pointer);
      module.wasmExports.free(info);
      fonts.clear();
      handles.clear();
    },
  };
}

function fontCandidates(charset: number): string[] {
  if (![128, 129, 130, 134, 136].includes(charset)) return [];
  if (process.platform === 'darwin') {
    if (charset === 128)
      return [
        '/System/Library/Fonts/ヒラギノ角ゴシック W3.ttc',
        '/System/Library/Fonts/Hiragino Sans GB.ttc',
      ];
    if (charset === 129 || charset === 130)
      return ['/System/Library/Fonts/AppleSDGothicNeo.ttc'];
    return [
      '/System/Library/Fonts/STHeiti Light.ttc',
      '/System/Library/Fonts/PingFang.ttc',
    ];
  }
  if (process.platform === 'win32') {
    const root = path.join(process.env['WINDIR'] ?? 'C:\\Windows', 'Fonts');
    const names =
      charset === 128
        ? ['msgothic.ttc', 'meiryo.ttc']
        : charset === 129 || charset === 130
          ? ['malgun.ttf', 'gulim.ttc']
          : charset === 136
            ? ['msjh.ttc', 'mingliu.ttc']
            : ['msyh.ttc', 'simsun.ttc'];
    return names.map((name) => path.join(root, name));
  }
  const language =
    charset === 128
      ? 'jp'
      : charset === 129 || charset === 130
        ? 'kr'
        : charset === 136
          ? 'tc'
          : 'sc';
  return [
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc',
    `/usr/share/fonts/opentype/noto/NotoSansCJK${language}-Regular.otf`,
    '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
  ];
}
