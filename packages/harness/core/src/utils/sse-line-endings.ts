/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function createSseLineNormalizer() {
  let endedWithCR = false;
  return (chunk: string): string => {
    if (!chunk) return chunk;
    // Dispatch CR immediately, even if the stream stays open. Only the LF
    // of a CRLF pair split across reads needs to be skipped later.
    const skipLF = endedWithCR && chunk.startsWith('\n');
    endedWithCR = chunk.endsWith('\r');
    const text = skipLF ? chunk.slice(1) : chunk;
    return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text;
  };
}
