/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Part } from '@google/genai';
import type { Config } from '../config/config.js';
import { estimatePartChars } from '../services/compactionInputSlimming.js';
import type { ShellResultDisplay } from '../utils/shell-result.js';
import {
  attachToolOutputProvenance,
  getExecShellReadKey,
  getShellReadKey,
  getShellStallKeys,
  getToolOutputProvenance,
  measureToolOutput,
} from './tool-output-size.js';

describe('result-size provenance', () => {
  it('measures string, structured function responses and media without counting base64 characters', () => {
    expect(measureToolOutput('abcd')).toEqual({ chars: 4, estimatedTokens: 1 });
    expect(measureToolOutput([{ text: 'abcd' }, { text: 'efgh' }])).toEqual({
      chars: 8,
      estimatedTokens: 2,
    });
    const size = measureToolOutput([
      {
        functionResponse: {
          name: 'mcp',
          response: { output: { rows: [1, 2] } },
        },
      },
    ]);
    expect(size.chars).toBe(JSON.stringify({ rows: [1, 2] }).length);
    expect(size.estimatedTokens).toBeGreaterThan(16);
    expect(
      measureToolOutput(
        [{ inlineData: { mimeType: 'image/png', data: 'a'.repeat(100000) } }],
        100,
      ),
    ).toEqual({ chars: 0, estimatedTokens: 100 });
  });

  it('bills structured responses here, leaving the shared estimator at its wrapper floor', () => {
    const part = {
      functionResponse: { name: 'mcp', response: { output: { rows: [1, 2] } } },
    };
    // estimatePartChars backs compaction timing, tool-result retention,
    // microcompaction and /context, so this module must not widen it.
    expect(estimatePartChars(part, 100)).toBe(64);
    const size = measureToolOutput([part]);
    expect(size.chars).toBe(JSON.stringify({ rows: [1, 2] }).length);
    expect(size.estimatedTokens).toBe(Math.ceil((64 + size.chars) / 4));
  });

  it('survives responses JSON.stringify cannot serialize', () => {
    const circular: Record<string, unknown> = { output: 'abcd' };
    circular['self'] = circular;
    const circularSize = measureToolOutput([
      { functionResponse: { name: 'mcp', response: circular } },
    ]);
    // Unserializable values must not fail the measurement: the string value is
    // still billed and the wrapper floor still applies.
    expect(circularSize.chars).toBe(4);
    expect(circularSize.estimatedTokens).toBe(Math.ceil((64 + 4) / 4));
    const bigintSize = measureToolOutput([
      { functionResponse: { name: 'mcp', response: { n: BigInt(1) } } },
    ]);
    expect(bigintSize.chars).toBe(0);
    expect(bigintSize.estimatedTokens).toBe(Math.ceil(64 / 4));
  });

  it('degrades to counted chars for parts the shared estimator cannot serialize', () => {
    // A part with no text/functionResponse reaches estimatePartChars's
    // JSON.stringify fallback, which throws on a circular structure.
    const weird: Record<string, unknown> = { functionCall: { name: 'x' } };
    weird['self'] = weird;
    expect(measureToolOutput([weird as unknown as Part])).toEqual({
      chars: 0,
      estimatedTokens: 0,
    });
    // A throw mid-recursion (circular nested media part) keeps the outer
    // part's counted text as the estimate basis.
    const nested: Record<string, unknown> = {};
    nested['self'] = nested;
    const size = measureToolOutput([
      {
        functionResponse: {
          name: 'mcp',
          response: { output: 'abcd' },
          parts: [nested],
        },
      } as unknown as Part,
    ]);
    expect(size.chars).toBe(4);
    expect(size.estimatedTokens).toBe(Math.ceil(4 / 4));
  });

  it('survives live shallow copies, stays off the wire, and never invents restored raw size', () => {
    const provenance = {
      callId: 'anonymous',
      toolName: 'shell',
      promptId: 'p',
      toolType: 'native' as const,
      rawSize: { chars: 100, estimatedTokens: 25 },
      truncated: true,
    };
    const [part] = attachToolOutputProvenance(
      [
        {
          functionResponse: { name: 'shell', response: { output: 'preview' } },
        },
      ],
      provenance,
    );
    expect(getToolOutputProvenance({ ...part })).toBe(provenance);
    expect(JSON.parse(JSON.stringify(part))).toEqual({
      functionResponse: { name: 'shell', response: { output: 'preview' } },
    });
    expect(getToolOutputProvenance(structuredClone(part))).toBeUndefined();
  });
});

it('uses the same configured image estimate as compaction', () => {
  const config = {
    getChatCompression: () => ({ imageTokenEstimate: 800 }),
  } as unknown as Config;
  const part = { inlineData: { mimeType: 'image/png', data: 'base64' } };
  expect(measureToolOutput([part], config).estimatedTokens).toBe(800);
});

describe('getShellReadKey', () => {
  function completedRead(directory: string): ShellResultDisplay {
    return {
      type: 'shell_result',
      version: 1,
      text: 'ready',
      output: 'ready',
      directory,
      exitCode: 0,
      signal: null,
      pid: 7,
      error: null,
      outcome: 'completed',
      notices: [],
      truncated: false,
      outputFiles: [],
    };
  }

  it('asks the directory that ran the command whether it is read-only', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'shell-read-key-'));
    const result = { returnDisplay: completedRead(dir) };
    try {
      execFileSync('git', ['init', '-q', dir]);
      execFileSync('git', ['-C', dir, 'config', 'diff.external', './driver']);
      // The ladder forces compaction and then a tool-free answer on the
      // premise that the command had no effects, and here git diff runs the
      // external driver. A command no local git config can reach stays eligible.
      await expect(
        getShellReadKey({ command: 'git diff' }, result),
      ).resolves.toBeUndefined();
      await expect(
        getShellReadKey({ command: 'cat fixture.txt' }, result),
      ).resolves.toBeDefined();
      await expect(
        getShellStallKeys(
          { command: "cat fixture.json | jq -r '.writer.table'" },
          result,
        ),
      ).resolves.toEqual({ shellReadKey: expect.any(String) });
      // Unsafe jq flags or environment disclosure stay unknown, never read-only.
      for (const unsafeJq of [
        "cat fixture.json | jq 'env'",
        "cat fixture.json | jq '$ENV'",
        'jq -f filter.jq fixture.json',
        'jq --argfile extra secret.json . fixture.json',
        'jq \'import "mod" as m; .\' fixture.json',
      ]) {
        await expect(
          getShellStallKeys({ command: unsafeJq }, result),
        ).resolves.toEqual({ shellUnknownKey: expect.any(String) });
      }
      // Custom CLI + inline parser stays unknown (never read-only), writes get neither key.
      await expect(
        getShellStallKeys(
          {
            command:
              'my-cli get-resource --id 123 2>/dev/null | python3 -c "import sys; print(sys.stdin.read())"',
          },
          result,
        ),
      ).resolves.toEqual({ shellUnknownKey: expect.any(String) });
      await expect(
        getShellStallKeys({ command: 'cat fixture.txt >> log' }, result),
      ).resolves.toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('getExecShellReadKey', () => {
  it('returns undefined for empty reads or oversized output', () => {
    expect(getExecShellReadKey([], 'ready')).toBeUndefined();
    expect(
      getExecShellReadKey(
        [{ callId: 'exec-1:code:1', key: 'k1' }],
        'x'.repeat(256_001),
      ),
    ).toBeUndefined();
  });

  it('separates ordered command identities from nested and script outputs', () => {
    const parts = (keys: string[], output = 'ready') => {
      const key = getExecShellReadKey(
        keys.map((key, index) => ({ key, callId: 'id-' + index })),
        output,
      );
      expect(key).toMatch(/^[a-f0-9]{64}:[a-f0-9]{64}$/);
      return key!.split(':');
    };
    const [commands, results] = parts(['a:x', 'b:y']);
    const [sameCommands, changedResults] = parts(['a:x', 'b:z']);
    expect(sameCommands).toBe(commands);
    expect(changedResults).not.toBe(results);
    expect(parts(['a:x', 'b:y'], 'changed')[0]).toBe(commands);
    expect(parts(['b:y', 'a:x'])[0]).not.toBe(commands);
    expect(parts(['a:x'])[0]).not.toBe(commands);
    const [changedCommands, sameResults] = parts(['a:x', 'c:y']);
    expect(changedCommands).not.toBe(commands);
    expect(sameResults).toBe(results);
  });

  it('normalizes per-call nested callIds including prefix-overlapping IDs and separates changed outputs', () => {
    const first = getExecShellReadKey(
      [
        { callId: 'exec-1:code:1', key: 'k1' },
        { callId: 'exec-1:code:10', key: 'k2' },
      ],
      '{"a":"exec-1:code:1","b":"exec-1:code:10","output":"ready"}',
    );
    const second = getExecShellReadKey(
      [
        { callId: 'exec-2:code:1', key: 'k1' },
        { callId: 'exec-2:code:10', key: 'k2' },
      ],
      '{"a":"exec-2:code:1","b":"exec-2:code:10","output":"ready"}',
    );
    const changedOutput = getExecShellReadKey(
      [
        { callId: 'exec-3:code:1', key: 'k1' },
        { callId: 'exec-3:code:10', key: 'k2' },
      ],
      '{"a":"exec-3:code:1","b":"exec-3:code:10","output":"updated"}',
    );
    const changedRead = getExecShellReadKey(
      [
        { callId: 'exec-4:code:1', key: 'k1' },
        { callId: 'exec-4:code:10', key: 'k3' },
      ],
      '{"a":"exec-4:code:1","b":"exec-4:code:10","output":"ready"}',
    );
    expect(first).toBeDefined();
    expect(second).toBe(first);
    expect(changedOutput).not.toBe(first);
    expect(changedRead).not.toBe(first);
  });
});
