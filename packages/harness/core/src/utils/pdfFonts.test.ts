/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import createPDFium from './pdfium/pdfium.esm.js';
import { installPDFFonts } from './pdfFonts.js';

afterEach(() => vi.restoreAllMocks());

describe('PDFium font data callbacks', () => {
  it.each([
    { format: 'TTF', signature: '\u0000\u0001\u0000\u0000', collection: false },
    { format: 'OTF', signature: 'OTTO', collection: false },
    { format: 'TTC', signature: 'ttcf', collection: true },
  ])(
    'serves $format only for compatible table requests',
    async ({ signature, collection }) => {
      const wasm = await WebAssembly.compile(
        fs.readFileSync(new URL('./pdfium/pdfium.esm.wasm', import.meta.url)),
      );
      const module = await createPDFium({
        print() {},
        printErr() {},
        instantiateWasm(imports, done) {
          const instance = new WebAssembly.Instance(wasm, imports);
          done(instance, wasm);
          return instance.exports;
        },
      });
      module._FPDF_InitLibrary();
      const callbacks: Array<(...args: number[]) => number | void> = [];
      const addFunction = module.addFunction.bind(module);
      vi.spyOn(module, 'addFunction').mockImplementation((callback, type) => {
        callbacks.push(callback);
        return addFunction(callback, type);
      });
      const data = Buffer.from(`${signature}font payload`);
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'realpathSync').mockReturnValue('/test/font');
      vi.spyOn(fs, 'statSync').mockReturnValue({
        size: data.length,
      } as fs.Stats);
      vi.spyOn(fs, 'readFileSync').mockReturnValue(data);
      const fonts = installPDFFonts(module);
      const destination = module.wasmExports.malloc(data.length);
      try {
        const handle = callbacks[2](0, 400, 0, 134, 0, 0, 0) as number;
        expect(handle).toBeGreaterThan(0);
        expect(callbacks[4](0, handle, 0x74746366, 0, 0)).toBe(
          collection ? data.length : 0,
        );
        expect(callbacks[4](0, handle, 0, destination, data.length)).toBe(
          data.length,
        );
        expect(
          Buffer.from(
            module.HEAPU8.subarray(destination, destination + data.length),
          ),
        ).toEqual(data);
        fonts.check();
      } finally {
        module._FPDF_DestroyLibrary();
        fonts.dispose();
        module.wasmExports.free(destination);
      }
    },
  );
});
