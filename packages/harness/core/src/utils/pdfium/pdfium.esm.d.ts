/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface PDFium {
  HEAPU8: Uint8Array;
  HEAPU32: Uint32Array;
  wasmExports: { malloc(size: number): number; free(pointer: number): void };
  addFunction(
    callback: (...args: number[]) => number | void,
    signature: string,
  ): number;
  removeFunction(pointer: number): void;
  setValue(pointer: number, value: number, type: string): void;
  _FPDF_InitLibrary(): void;
  _FPDF_DestroyLibrary(): void;
  _FPDF_LoadMemDocument(
    pointer: number,
    length: number,
    password: number,
  ): number;
  _FPDF_GetLastError(): number;
  _FPDF_GetPageCount(document: number): number;
  _FPDF_LoadPage(document: number, index: number): number;
  _FPDF_ClosePage(page: number): void;
  _FPDF_CloseDocument(document: number): void;
  _FPDF_GetPageWidthF(page: number): number;
  _FPDF_GetPageHeightF(page: number): number;
  _FPDFBitmap_CreateEx(
    width: number,
    height: number,
    format: number,
    pixels: number,
    stride: number,
  ): number;
  _FPDFBitmap_FillRect(
    bitmap: number,
    left: number,
    top: number,
    width: number,
    height: number,
    color: number,
  ): void;
  _FPDF_RenderPageBitmap(
    bitmap: number,
    page: number,
    x: number,
    y: number,
    width: number,
    height: number,
    rotation: number,
    flags: number,
  ): void;
  _FPDFBitmap_Destroy(bitmap: number): void;
  _FPDFText_LoadPage(page: number): number;
  _FPDFText_CountChars(textPage: number): number;
  _FPDFText_GetText(
    textPage: number,
    start: number,
    count: number,
    output: number,
  ): number;
  _FPDFText_ClosePage(textPage: number): void;
  _FPDF_SetSystemFontInfo(info: number): void;
}

export default function createPDFium(options: {
  print(text: string): void;
  printErr(text: string): void;
  instantiateWasm(
    imports: WebAssembly.Imports,
    done: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void,
  ): WebAssembly.Exports;
}): Promise<PDFium>;
