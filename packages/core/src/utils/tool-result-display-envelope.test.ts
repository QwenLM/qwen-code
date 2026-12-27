/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';

const inflateOptions = vi.hoisted(() => ({
  outLengths: [] as Array<number | undefined>,
}));

vi.mock('fflate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fflate')>();
  return {
    ...actual,
    inflateSync: (
      data: Uint8Array,
      opts?: Parameters<typeof actual.inflateSync>[1],
    ) => {
      inflateOptions.outLengths.push(opts?.out?.length);
      return actual.inflateSync(data, opts);
    },
  };
});
import {
  isToolResultDisplayEnvelope,
  slimToolResultDisplay,
  restoreToolResultDisplayEnvelope,
  wasToolResultDisplayRestored,
  TOOL_RESULT_DISPLAY_ENVELOPE_MIN_BYTES,
  TOOL_RESULT_DISPLAY_ENVELOPE_MAX_BYTES,
} from './tool-result-display-envelope.js';
import { validateTranscriptRecord } from './transcript-records.js';
import type { FileDiff } from '../tools/tools.js';
import type { ShellResultDisplay } from './shell-result.js';

function largeFileDiff(): FileDiff {
  const line = (n: number) =>
    `export const value${n} = ${n}; // padding padding\n`;
  const originalContent = Array.from({ length: 400 }, (_, i) => line(i)).join(
    '',
  );
  const newContent = originalContent.replace('value0 = 0', 'value0 = 42');
  return {
    fileName: 'big.ts',
    filePath: '/repo/big.ts',
    fileDiff: `--- big.ts\n+++ big.ts\n@@ -1 +1 @@\n-value0 = 0\n+value0 = 42\n`,
    originalContent,
    newContent,
    diffStat: {
      model_added_lines: 1,
      model_removed_lines: 1,
      model_added_chars: 1,
      model_removed_chars: 1,
      user_added_lines: 1,
      user_removed_lines: 1,
      user_added_chars: 1,
      user_removed_chars: 1,
    },
  };
}

function largeShellDisplay(): ShellResultDisplay {
  const output = Array.from({ length: 600 }, (_, i) => `line ${i} output`).join(
    '\n',
  );
  return {
    type: 'shell_result',
    version: 1,
    text: output,
    output,
    directory: '/repo',
    exitCode: 0,
    signal: null,
    pid: 123,
    error: null,
    outcome: 'completed',
    notices: [],
    truncated: false,
    outputFiles: [],
  };
}

const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8');

// Deterministic high-entropy printable-ASCII string (SHA-256 hash chain) so
// the incompressible-payload test never depends on Math.random and is genuinely
// incompressible (a seeded LCG's low bits correlate and compress).
function highEntropyString(length: number): string {
  let out = '';
  let block = createHash('sha256').update('seed').digest();
  while (out.length < length) {
    for (const byte of block) {
      out += String.fromCharCode(33 + (byte % 94));
      if (out.length >= length) break;
    }
    block = createHash('sha256').update(block).digest();
  }
  return out;
}

describe('slimToolResultDisplay', () => {
  it('leaves a small display verbatim', () => {
    const tcr = { status: 'success' as const, resultDisplay: 'short output' };
    expect(slimToolResultDisplay(tcr)).toBe(tcr);
  });

  it('leaves an absent display verbatim', () => {
    const tcr = { status: 'success' as const, resultDisplay: undefined };
    expect(slimToolResultDisplay(tcr)).toBe(tcr);
  });

  it('envelopes a large compressible FileDiff and shrinks it', () => {
    const display = largeFileDiff();
    const tcr = { status: 'success' as const, resultDisplay: display };
    const slimmed = slimToolResultDisplay(tcr);
    expect(slimmed).not.toBe(tcr);
    expect(jsonBytes(slimmed.resultDisplay)).toBeLessThan(jsonBytes(display));
    expect(
      (slimmed.resultDisplay as unknown as Record<string, unknown>)[
        '$qwenDisplayEnvelope'
      ],
    ).toBe(1);
    // The model-facing fields and the rest of the result are untouched.
    expect(slimmed.status).toBe('success');
  });

  it('envelopes a large shell display whose text and output duplicate', () => {
    const display = largeShellDisplay();
    const tcr = { status: 'success' as const, resultDisplay: display };
    const slimmed = slimToolResultDisplay(tcr);
    expect(jsonBytes(slimmed.resultDisplay)).toBeLessThan(jsonBytes(display));
  });

  it('does not envelope an incompressible payload that would grow', () => {
    // High-entropy printable ASCII barely compresses; base64 then expands it
    // past the original, so the envelope must bail out.
    const random = highEntropyString(
      TOOL_RESULT_DISPLAY_ENVELOPE_MIN_BYTES + 2000,
    );
    const tcr = { status: 'success' as const, resultDisplay: random };
    expect(slimToolResultDisplay(tcr)).toBe(tcr);
  });

  it('does not envelope a payload above the hard ceiling', () => {
    const huge = 'x'.repeat(TOOL_RESULT_DISPLAY_ENVELOPE_MAX_BYTES + 1);
    const tcr = { status: 'success' as const, resultDisplay: huge };
    expect(slimToolResultDisplay(tcr)).toBe(tcr);
  });

  it('envelopes a payload just above the size floor', () => {
    const text = 'a'.repeat(TOOL_RESULT_DISPLAY_ENVELOPE_MIN_BYTES + 1);
    const tcr = { status: 'success' as const, resultDisplay: text };
    const slimmed = slimToolResultDisplay(tcr);
    expect(slimmed).not.toBe(tcr);
  });
});

describe('restoreToolResultDisplayEnvelope', () => {
  it('restores a FileDiff to its exact JSON representation', () => {
    const display = largeFileDiff();
    const tcr = { status: 'success' as const, resultDisplay: display };
    const slimmed = slimToolResultDisplay(tcr);
    const record = { uuid: 'u', type: 'tool_result', toolCallResult: slimmed };
    const restored = restoreToolResultDisplayEnvelope(record);
    expect(restored.toolCallResult.resultDisplay).toEqual(
      JSON.parse(JSON.stringify(display)),
    );
    expect(wasToolResultDisplayRestored(restored)).toBe(true);
  });

  it('restores a shell display to its exact JSON representation', () => {
    const display = largeShellDisplay();
    const slimmed = slimToolResultDisplay({
      status: 'success' as const,
      resultDisplay: display,
    });
    const restored = restoreToolResultDisplayEnvelope({
      toolCallResult: slimmed,
    });
    expect(restored.toolCallResult.resultDisplay).toEqual(
      JSON.parse(JSON.stringify(display)),
    );
  });

  it('restores a large string display', () => {
    const text = 'hello world\n'.repeat(2000);
    const slimmed = slimToolResultDisplay({
      status: 'success' as const,
      resultDisplay: text,
    });
    const restored = restoreToolResultDisplayEnvelope({
      toolCallResult: slimmed,
    });
    expect(restored.toolCallResult.resultDisplay).toBe(text);
  });

  it('returns the same reference when there is no envelope', () => {
    const record = {
      uuid: 'u',
      toolCallResult: { status: 'success', resultDisplay: 'plain' },
    };
    expect(restoreToolResultDisplayEnvelope(record)).toBe(record);
    const noResult = { uuid: 'u' };
    expect(restoreToolResultDisplayEnvelope(noResult)).toBe(noResult);
  });

  it('is idempotent on an already-restored record', () => {
    const slimmed = slimToolResultDisplay({
      status: 'success' as const,
      resultDisplay: largeFileDiff(),
    });
    const once = restoreToolResultDisplayEnvelope({ toolCallResult: slimmed });
    const twice = restoreToolResultDisplayEnvelope(once);
    expect(twice).toBe(once);
  });

  it('degrades a corrupt envelope to an absent display without throwing', () => {
    const record = {
      toolCallResult: {
        status: 'success',
        resultDisplay: {
          $qwenDisplayEnvelope: 1,
          enc: 'deflate',
          data: 'not-valid-base64-deflate!!!',
        },
      },
    };
    const restored = restoreToolResultDisplayEnvelope(record);
    expect(restored.toolCallResult.resultDisplay).toBeUndefined();
    expect(restored.toolCallResult.status).toBe('success');
    expect(wasToolResultDisplayRestored(restored)).toBe(false);
  });

  it('bounds inflation of an envelope that expands past the write ceiling', () => {
    const huge = JSON.stringify('x'.repeat(8 * 1024 * 1024));
    const bomb = deflateRawSync(Buffer.from(huge, 'utf8'));
    expect(bomb.length).toBeLessThan(64 * 1024);
    const errors: string[] = [];
    const record = {
      toolCallResult: {
        status: 'success',
        resultDisplay: {
          $qwenDisplayEnvelope: 1,
          enc: 'deflate',
          data: bomb.toString('base64'),
        },
      },
    };
    const restored = restoreToolResultDisplayEnvelope(record, {
      onCorruptEnvelope: (error) => errors.push(error),
    });
    expect(restored.toolCallResult.resultDisplay).toBeUndefined();
    expect(errors).toEqual([
      'inflated display payload exceeds the size ceiling',
    ]);
  });

  it('pins the ceiling+1 scratch buffer passed to fflate inflateSync', () => {
    inflateOptions.outLengths.length = 0;
    const text = 'bounded '.repeat(2000);
    const record = {
      toolCallResult: {
        resultDisplay: {
          $qwenDisplayEnvelope: 1,
          enc: 'deflate',
          data: deflateRawSync(
            Buffer.from(JSON.stringify(text), 'utf8'),
          ).toString('base64'),
        },
      },
    };
    const restored = restoreToolResultDisplayEnvelope(record);
    expect(restored.toolCallResult.resultDisplay).toBe(text);
    expect(inflateOptions.outLengths).toEqual([
      TOOL_RESULT_DISPLAY_ENVELOPE_MAX_BYTES + 1,
    ]);
  });

  it('rejects an oversized encoded payload before decoding it', () => {
    const errors: string[] = [];
    const restored = restoreToolResultDisplayEnvelope(
      {
        toolCallResult: {
          status: 'success',
          resultDisplay: {
            $qwenDisplayEnvelope: 1,
            enc: 'deflate',
            data: 'A'.repeat(6 * 1024 * 1024),
          },
        },
      },
      { onCorruptEnvelope: (error) => errors.push(error) },
    );
    expect(restored.toolCallResult.resultDisplay).toBeUndefined();
    expect(errors[0]).toContain('size ceiling');
  });

  it('reports a cached corrupt envelope on repeated passes without retrying', () => {
    const errors: string[] = [];
    const record = {
      toolCallResult: {
        status: 'success',
        resultDisplay: {
          $qwenDisplayEnvelope: 1,
          enc: 'deflate',
          data: 'not-valid-base64-deflate!!!',
        },
      },
    };
    restoreToolResultDisplayEnvelope(record, {
      onCorruptEnvelope: (error) => errors.push(error),
    });
    restoreToolResultDisplayEnvelope(record, {
      onCorruptEnvelope: (error) => errors.push(error),
    });
    expect(errors).toHaveLength(2);
    expect(errors[0]).toBe(errors[1]);
  });

  it('round-trips a display whose deflate output exceeds one base64 chunk', () => {
    // High-entropy text deflates to >32 KiB, exercising the multi-chunk
    // bytesToBase64 loop; the original stays below the 4 MiB ceiling.
    const text = highEntropyString(90000) + 'padding '.repeat(15000);
    const tcr = { status: 'success' as const, resultDisplay: text };
    const slimmed = slimToolResultDisplay(tcr);
    expect(isToolResultDisplayEnvelope(slimmed.resultDisplay)).toBe(true);
    const envelope = slimmed.resultDisplay as unknown as { data: string };
    const compressed = Buffer.from(envelope.data, 'base64');
    expect(compressed.length).toBeGreaterThan(0x8000);
    const restored = restoreToolResultDisplayEnvelope({
      toolCallResult: slimmed,
    });
    expect(restored.toolCallResult.resultDisplay).toBe(text);
  });

  it('ignores an object that merely resembles an envelope', () => {
    const record = {
      toolCallResult: {
        status: 'success',
        resultDisplay: { $qwenDisplayEnvelope: 2, enc: 'deflate', data: 'x' },
      },
    };
    expect(restoreToolResultDisplayEnvelope(record)).toBe(record);
  });

  it('memoizes restoration per envelope object across repeated passes', () => {
    const slimmed = slimToolResultDisplay({
      status: 'success' as const,
      resultDisplay: largeFileDiff(),
    });
    const record = { toolCallResult: slimmed };
    const first = restoreToolResultDisplayEnvelope(record);
    // Corrupting the stored payload after the first restore must not cause a
    // second inflate: the memo serves the already-restored display.
    (slimmed.resultDisplay as unknown as { data: string }).data = 'corrupt';
    const second = restoreToolResultDisplayEnvelope(record);
    expect(second.toolCallResult.resultDisplay).toBe(
      first.toolCallResult.resultDisplay,
    );
  });

  it('round-trips multi-byte UTF-8 string displays above the floor', () => {
    const text = '中文输出 ✅ emoji 🚀\n'.repeat(600);
    expect(Buffer.byteLength(JSON.stringify(text), 'utf8')).toBeGreaterThan(
      TOOL_RESULT_DISPLAY_ENVELOPE_MIN_BYTES,
    );
    const slimmed = slimToolResultDisplay({
      status: 'success' as const,
      resultDisplay: text,
    });
    const restored = restoreToolResultDisplayEnvelope({
      toolCallResult: slimmed,
    });
    expect(restored.toolCallResult.resultDisplay).toBe(text);
  });

  it('round-trips a FileDiff with multi-byte UTF-8 file contents', () => {
    const display: FileDiff = {
      fileName: '中文文件.ts',
      fileDiff: '--- 中文文件.ts\n+++ 中文文件.ts\n@@ -1 +1 @@\n-旧\n+新\n',
      originalContent: '旧内容行\n'.repeat(400),
      newContent: '新内容行\n'.repeat(400),
      diffStat: {
        model_added_lines: 1,
        model_removed_lines: 1,
        model_added_chars: 1,
        model_removed_chars: 1,
        user_added_lines: 1,
        user_removed_lines: 1,
        user_added_chars: 1,
        user_removed_chars: 1,
      },
    };
    const slimmed = slimToolResultDisplay({
      status: 'success' as const,
      resultDisplay: display,
    });
    expect(
      (slimmed.resultDisplay as unknown as Record<string, unknown>)[
        '$qwenDisplayEnvelope'
      ],
    ).toBe(1);
    const restored = restoreToolResultDisplayEnvelope({
      toolCallResult: slimmed,
    });
    expect(restored.toolCallResult.resultDisplay).toEqual(
      JSON.parse(JSON.stringify(display)),
    );
  });
});

describe('validateTranscriptRecord restoration wiring', () => {
  const base = {
    uuid: 'u1',
    parentUuid: null,
    sessionId: 's1',
    type: 'tool_result',
    timestamp: '2026-01-01T00:00:00.000Z',
  };

  it('restores an enveloped display through validation', () => {
    const display = largeFileDiff();
    const slimmed = slimToolResultDisplay({
      status: 'success' as const,
      resultDisplay: display,
    });
    const { record } = validateTranscriptRecord({
      ...base,
      toolCallResult: slimmed,
      message: { role: 'user', parts: [] },
    });
    expect(record?.toolCallResult).toEqual({
      status: 'success',
      resultDisplay: JSON.parse(JSON.stringify(display)),
    });
  });

  it('reports a corrupt envelope through validation diagnostics', () => {
    const { record, diagnostics } = validateTranscriptRecord({
      ...base,
      toolCallResult: {
        status: 'success',
        resultDisplay: {
          $qwenDisplayEnvelope: 1,
          enc: 'deflate',
          data: 'not-valid-base64-deflate!!!',
        },
      },
      message: { role: 'user', parts: [] },
    });
    expect(
      (record?.toolCallResult as { resultDisplay?: unknown } | undefined)
        ?.resultDisplay,
    ).toBeUndefined();
    const diagnostic = diagnostics.find(
      (item) => item.code === 'corrupt_tool_result_display',
    );
    expect(diagnostic).toMatchObject({
      severity: 'warning',
      affectsCompleteness: false,
      recordId: 'u1',
      path: 'toolCallResult.resultDisplay',
    });
    expect(diagnostic?.message).toContain('display payload');
  });

  it('leaves the envelope verbatim when restoration is opted out', () => {
    const display = largeFileDiff();
    const slimmed = slimToolResultDisplay({
      status: 'success' as const,
      resultDisplay: display,
    });
    const { record } = validateTranscriptRecord(
      {
        ...base,
        toolCallResult: slimmed,
        message: { role: 'user', parts: [] },
      },
      undefined,
      { restoreToolResultDisplay: false },
    );
    expect(
      isToolResultDisplayEnvelope(
        (record?.toolCallResult as { resultDisplay?: unknown } | undefined)
          ?.resultDisplay,
      ),
    ).toBe(true);
  });

  it('passes a legacy verbatim display through unchanged', () => {
    const display = largeFileDiff();
    const { record } = validateTranscriptRecord({
      ...base,
      toolCallResult: { status: 'success', resultDisplay: display },
      message: { role: 'user', parts: [] },
    });
    expect(record?.toolCallResult).toEqual({
      status: 'success',
      resultDisplay: display,
    });
  });
});

describe('envelope format', () => {
  it('uses raw DEFLATE so the payload is self-contained', () => {
    const display = largeFileDiff();
    const slimmed = slimToolResultDisplay({
      status: 'success' as const,
      resultDisplay: display,
    });
    const envelope = slimmed.resultDisplay as unknown as {
      enc: string;
      data: string;
    };
    expect(envelope.enc).toBe('deflate');
    const inflated = inflateRawSync(
      Buffer.from(envelope.data, 'base64'),
    ).toString('utf8');
    expect(inflated).toBe(JSON.stringify(display));
  });
});
