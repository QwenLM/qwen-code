/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  STREAM_CHUNK_BYTES,
  extractPrCommandPromptFromLine,
  extractPrCommandPromptsStreaming,
  scanPrCommandsWithRust,
} from './pr-command-scanner.js';
import { resolveSessionScanner } from './session-scanner.js';

const HAS_RUST_BINARY = resolveSessionScanner() !== undefined;

describe('pr-command-scanner /autofix-pr extraction', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-pr-cmd-autofix-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('line extractor accepts /autofix-pr user and slash records', () => {
    expect(
      extractPrCommandPromptFromLine(
        JSON.stringify({
          type: 'system',
          subtype: 'slash_command',
          systemPayload: { phase: 'invocation', rawCommand: '/autofix-pr 77' },
        }),
      ),
    ).toBe('/autofix-pr 77');
    expect(
      extractPrCommandPromptFromLine(
        JSON.stringify({
          type: 'user',
          message: { parts: [{ text: '  /autofix-pr resume 88' }] },
        }),
      ),
    ).toBe('  /autofix-pr resume 88');
    expect(
      extractPrCommandPromptFromLine(
        JSON.stringify({
          type: 'assistant',
          message: { parts: [{ text: '/autofix-pr 99' }] },
        }),
      ),
    ).toBeUndefined();
    expect(
      extractPrCommandPromptFromLine(
        JSON.stringify({
          type: 'user',
          message: { parts: [{ text: 'run /autofix-pr 99 now' }] },
        }),
      ),
    ).toBeUndefined();
  });

  it('streaming extractor finds autofix-pr prompts including split markers', async () => {
    const filePath = path.join(tmpDir, 'session.jsonl');
    const lines = [
      JSON.stringify({
        type: 'user',
        message: { parts: [{ text: '/autofix-pr 77' }] },
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'slash_command',
        systemPayload: {
          phase: 'invocation',
          rawCommand: '/autofix-pr resume 88',
        },
      }),
      JSON.stringify({
        type: 'user',
        message: { parts: [{ text: '/verify-pr 99' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { parts: [{ text: '/autofix-pr 55' }] },
      }),
    ];
    fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
    expect(await extractPrCommandPromptsStreaming(filePath)).toEqual([
      '/autofix-pr 77',
      '/autofix-pr resume 88',
      '/verify-pr 99',
    ]);

    const splitPath = path.join(tmpDir, 'split.jsonl');
    const marker = '/autofix-pr';
    const cut = 5;
    const cmd = '/autofix-pr 701';
    const splitCmdLine = `${JSON.stringify({
      type: 'user',
      message: { parts: [{ text: cmd }] },
    })}\n`;
    const markerOffsetInLine = splitCmdLine.indexOf(marker);
    expect(markerOffsetInLine).toBeGreaterThan(0);
    const padLineLen = STREAM_CHUNK_BYTES - markerOffsetInLine - cut;
    const padLine = `${'a'.repeat(padLineLen - 1)}\n`;
    const chunk2Spacer = `${'s'.repeat(STREAM_CHUNK_BYTES)}\n`;
    fs.writeFileSync(splitPath, padLine + splitCmdLine + chunk2Spacer, 'utf8');
    expect(await extractPrCommandPromptsStreaming(splitPath)).toEqual([cmd]);
  });

  it('Rust helper extracts /autofix-pr prompts for parity', async () => {
    const filePath = path.join(tmpDir, 'rust-session.jsonl');
    const lines = [
      JSON.stringify({
        type: 'system',
        subtype: 'slash_command',
        systemPayload: { phase: 'invocation', rawCommand: '/autofix-pr 77' },
      }),
      JSON.stringify({
        type: 'user',
        message: { parts: [{ text: '/autofix-pr resume 88' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { parts: [{ text: '/autofix-pr 99' }] },
      }),
    ];
    fs.writeFileSync(filePath, lines.join('\n'), 'utf8');

    const rustMap = await scanPrCommandsWithRust([filePath]);
    if (!HAS_RUST_BINARY) {
      expect(rustMap).toBeNull();
      return;
    }
    expect(rustMap?.get(filePath)).toEqual({
      status: 'ok',
      prompts: ['/autofix-pr 77', '/autofix-pr resume 88'],
    });
  });
});
