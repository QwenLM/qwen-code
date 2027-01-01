/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface PDFRange {
  firstPage?: number;
  lastPage?: number;
}

export interface PDFRequest {
  filePath: string;
  mode: 'images' | 'text';
  range?: PDFRange;
  maxTokens?: number;
}

export interface PDFTextMetadata {
  firstPage: number;
  lastPage: number;
  lastCompletePage: number | null;
  truncated: boolean;
  partialPage?: number;
  nextPage: number | null;
}

export type PDFContent =
  | { type: 'reference'; pageCount: number }
  | {
      type: 'images';
      pageCount: number;
      firstPage: number;
      lastPage: number;
      outputDir: string;
    }
  | ({ type: 'text'; pageCount: number; content: string } & PDFTextMetadata);

export type PDFReadResult = PDFContent & {
  backend: 'native' | 'wasm';
  originalSize: number;
};

export class PDFReadError extends Error {
  constructor(
    readonly reason:
      | 'empty'
      | 'too_large'
      | 'password_protected'
      | 'corrupted'
      | 'range'
      | 'unavailable'
      | 'unknown',
    message: string,
  ) {
    super(message);
    this.name = 'PDFReadError';
  }
}
