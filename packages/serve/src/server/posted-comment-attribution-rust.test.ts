/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn as realSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  resetSessionScannerCacheForTesting,
  resolveSessionScanner,
} from '@qwen-code/qwen-code-core/services/session-scanner.js';
import {
  getSessionScannerWorkerStatsForTesting,
  resetSessionScannerWorkersForTesting,
} from '@qwen-code/qwen-code-core/services/session-scanner-worker.js';
import { setSessionTranscriptMaxLineBytesForTest } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearPostedCommentScanCache,
  issueCommentKey,
  postedCommentIdsForTranscript,
  scanTranscriptLines,
  setPostedCommentRustScanTestHooksForTesting,
  type PostedCommentRustSpawn,
} from './posted-comment-attribution.js';

const hasRustScanner = resolveSessionScanner() !== undefined;

function shellResult(
  command: string,
  output: string,
  text = `Command: ${command}\nDirectory: (root)\nOutput (stdout and stderr combined): ${output}\nExecution Error: (none)\nExit Code: 0\n`,
): unknown {
  return {
    type: 'tool_result',
    message: {
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'run_shell_command',
            response: { output: text },
          },
        },
      ],
    },
  };
}

function shellCall(id: string, command: string) {
  return {
    type: 'assistant',
    message: {
      role: 'model',
      parts: [
        {
          functionCall: {
            id,
            name: 'run_shell_command',
            args: { command },
          },
        },
      ],
    },
  };
}

function compactShellResult(id: string, commentId: number) {
  return {
    type: 'tool_result',
    message: {
      role: 'user',
      parts: [
        {
          functionResponse: {
            id,
            name: 'run_shell_command',
            response: {
              output: `Directory: (root)\nOutput (stdout and stderr combined): https://github.com/o/r/pull/1#issuecomment-${commentId}\nExecution Error: (none)\nExit Code: 0\nSignal: (none)\nProcess Group PGID: 42`,
            },
          },
        },
      ],
    },
  };
}

interface ScanResult {
  lines: string[];
  consumed: number;
}

async function withRustDisabled<T>(fn: () => Promise<T>): Promise<T> {
  vi.stubEnv('QWEN_SESSION_SCAN_DISABLE', '1');
  try {
    return await fn();
  } finally {
    vi.unstubAllEnvs();
  }
}

async function scanArm(
  path: string,
  start: number,
  end: number,
  rust: boolean,
  options?: { expectNative?: boolean },
): Promise<ScanResult> {
  const expectNative = options?.expectNative ?? (rust && end > start);
  const run = async (): Promise<ScanResult> => {
    const lines: string[] = [];
    const readStreamSpy = expectNative
      ? vi.spyOn(fs, 'createReadStream')
      : undefined;
    try {
      const consumed = await scanTranscriptLines(
        path,
        start,
        end,
        (line) => lines.push(line),
        () => {
          lines.length = 0;
        },
      );
      if (readStreamSpy) {
        expect(readStreamSpy).not.toHaveBeenCalled();
      }
      return { lines, consumed };
    } finally {
      readStreamSpy?.mockRestore();
    }
  };
  return rust ? run() : withRustDisabled(run);
}

async function idsArm(path: string, rust: boolean): Promise<string[]> {
  const run = async () => {
    clearPostedCommentScanCache();
    return [...(await postedCommentIdsForTranscript(path))].sort();
  };
  return rust ? run() : withRustDisabled(run);
}

type FakeChild = EventEmitter & {
  stdout: PassThrough;
  stderr: PassThrough;
  kill: (signal?: NodeJS.Signals | number) => boolean;
};

function makeFakeChild(
  handler: (proc: FakeChild) => void,
): ReturnType<PostedCommentRustSpawn> {
  const proc = new EventEmitter() as FakeChild;
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.kill = vi.fn(() => true);
  queueMicrotask(() => handler(proc));
  return proc as unknown as ReturnType<PostedCommentRustSpawn>;
}

describe.skipIf(!hasRustScanner)(
  'posted-comment attribution (Rust dual track)',
  () => {
    let dir: string | undefined;

    afterEach(async () => {
      await resetSessionScannerWorkersForTesting();
      setSessionTranscriptMaxLineBytesForTest(undefined);
      setPostedCommentRustScanTestHooksForTesting();
      vi.unstubAllEnvs();
      resetSessionScannerCacheForTesting();
      clearPostedCommentScanCache();
      if (dir) await rm(dir, { recursive: true, force: true });
      dir = undefined;
    });

    async function makeFixture(content: string | Buffer): Promise<string> {
      dir = await mkdtemp(join(tmpdir(), 'posted-comments-rust-'));
      const path = join(dir, 'session.jsonl');
      await writeFile(path, content);
      return path;
    }

    it('matches on marker-free noise and emits zero candidates', async () => {
      const lines = Array.from({ length: 20 }, (_, i) =>
        JSON.stringify({ type: 'ui_telemetry', seq: i, note: 'plain prose' }),
      );
      const content = `${lines.join('\n')}\n`;
      const path = await makeFixture(content);
      const rust = await scanArm(path, 0, Buffer.byteLength(content), true);
      const js = await scanArm(path, 0, Buffer.byteLength(content), false);
      expect(rust).toEqual(js);
      expect(rust.consumed).toBe(Buffer.byteLength(content));
      expect(rust.lines).toEqual([]);
      expect(await idsArm(path, true)).toEqual([]);
      expect(await idsArm(path, false)).toEqual([]);
    });

    it('matches on creation pairs including unicode-escaped part keys', async () => {
      const escapedCallLine = JSON.stringify(
        shellCall('escaped', 'gh pr comment 1 --body a'),
      ).replace('"functionCall"', '"\\u0066unctionCall"');
      expect(escapedCallLine).toContain('\\u0066unctionCall');
      const lines = [
        JSON.stringify({ type: 'ui_telemetry' }),
        JSON.stringify(shellCall('plain', 'gh pr comment 1 --body a')),
        escapedCallLine,
        JSON.stringify(compactShellResult('plain', 30)),
        JSON.stringify(compactShellResult('escaped', 31)),
        JSON.stringify({
          type: 'assistant',
          message: { parts: [{ text: 'x' }] },
        }),
      ];
      const content = `${lines.join('\n')}\n`;
      const path = await makeFixture(content);
      const rust = await scanArm(path, 0, Buffer.byteLength(content), true);
      const js = await scanArm(path, 0, Buffer.byteLength(content), false);
      expect(rust).toEqual(js);
      expect(rust.consumed).toBe(Buffer.byteLength(content));
      expect(rust.lines).toHaveLength(4);
      expect(await idsArm(path, true)).toEqual([
        issueCommentKey(30),
        issueCommentKey(31),
      ]);
      expect(await idsArm(path, true)).toEqual(await idsArm(path, false));
    });

    it('finds a marker straddling the 256 KiB chunk boundary', async () => {
      const line = JSON.stringify(
        shellResult(
          'gh pr comment 1 --body a',
          'https://github.com/o/r/pull/1#issuecomment-30',
        ),
      );
      const markerIndex = line.indexOf('functionResponse');
      expect(markerIndex).toBeGreaterThan(0);
      expect(line).not.toContain('functionCall');
      expect(line).not.toContain('\\u');
      const chunkBytes = 256 * 1024;
      const noiseBase =
        Buffer.byteLength(JSON.stringify({ type: 'ui_telemetry', pad: '' })) +
        1;
      const padLen =
        (chunkBytes - 5 - markerIndex - noiseBase + chunkBytes) % chunkBytes;
      const noise = `${JSON.stringify({
        type: 'ui_telemetry',
        pad: 'a'.repeat(padLen),
      })}\n`;
      expect((Buffer.byteLength(noise) + markerIndex) % chunkBytes).toBe(
        chunkBytes - 5,
      );
      const content = `${noise}${line}\n`;
      const path = await makeFixture(content);
      const rust = await scanArm(path, 0, Buffer.byteLength(content), true);
      const js = await scanArm(path, 0, Buffer.byteLength(content), false);
      expect(rust).toEqual(js);
      expect(rust.lines).toHaveLength(1);
      expect(await idsArm(path, true)).toEqual([issueCommentKey(30)]);
    });

    it('leaves a trailing partial line unconsumed and handles empty/out-of-range scans', async () => {
      const complete = `${JSON.stringify(
        shellResult(
          'gh pr comment 1 --body a',
          'https://github.com/o/r/pull/1#issuecomment-40',
        ),
      )}\n`;
      const partial = JSON.stringify(compactShellResult('deferred', 41));
      const content = `${complete}${partial}`;
      const size = Buffer.byteLength(content);
      const path = await makeFixture(content);
      for (const [start, end] of [
        [0, size],
        [0, 0],
        [size, size],
        [size + 10, size],
        [Buffer.byteLength(complete), size],
      ] as const) {
        const rust = await scanArm(path, start, end, true);
        const js = await scanArm(path, start, end, false);
        expect(rust).toEqual(js);
      }
      const cold = await scanArm(path, 0, size, true);
      expect(cold.consumed).toBe(Buffer.byteLength(complete));
      expect(cold.lines).toHaveLength(1);
    });

    it('skips oversized records but counts them, then attributes later pairs', async () => {
      const cap = 4 * 1024;
      setSessionTranscriptMaxLineBytesForTest(cap);
      const before = JSON.stringify(
        shellResult(
          'gh pr comment 1 --body a',
          'https://github.com/o/r/pull/1#issuecomment-50',
        ),
      );
      const oversized = JSON.stringify(
        shellResult(
          'gh pr comment 1 --body over',
          `${'x'.repeat(cap + 1024)}\nhttps://github.com/o/r/pull/1#issuecomment-51`,
        ),
      );
      const after = JSON.stringify(
        shellResult(
          'gh pr comment 1 --body b',
          'https://github.com/o/r/pull/1#issuecomment-52',
        ),
      );
      const content = `${before}\n${oversized}\n${after}\n`;
      const path = await makeFixture(content);
      const rust = await scanArm(path, 0, Buffer.byteLength(content), true);
      const js = await scanArm(path, 0, Buffer.byteLength(content), false);
      expect(rust).toEqual(js);
      expect(rust.consumed).toBe(Buffer.byteLength(content));
      expect(rust.lines.some((line) => line.includes('issuecomment-51'))).toBe(
        false,
      );
      expect(await idsArm(path, true)).toEqual([
        issueCommentKey(50),
        issueCommentKey(52),
      ]);
      expect(await idsArm(path, true)).toEqual(await idsArm(path, false));
    });

    it('matches on invalid UTF-8 bytes using the same replacement characters', async () => {
      const prefix =
        '{"type":"tool_result","message":{"role":"user","parts":[{"functionResponse":{"name":"run_shell_command","response":{"output":"Command: gh pr comment 1 --body a\\nDirectory: (root)\\nOutput (stdout and stderr combined): ';
      const suffix =
        'https://github.com/o/r/pull/1#issuecomment-60\\nExecution Error: (none)\\nExit Code: 0\\n"}}]}}';
      const invalid = Buffer.from([0xff, 0xfe, 0xe4, 0xb8]);
      const line = Buffer.concat([
        Buffer.from(prefix),
        invalid,
        Buffer.from(suffix),
        Buffer.from('\n'),
      ]);
      const path = await makeFixture(line);
      const rust = await scanArm(path, 0, line.length, true);
      const js = await scanArm(path, 0, line.length, false);
      expect(rust).toEqual(js);
      expect(rust.lines).toHaveLength(1);
      expect(rust.lines[0]).toContain('\uFFFD');
      expect(await idsArm(path, true)).toEqual(await idsArm(path, false));
    });

    it('pairs calls and results across an incremental append in both arms', async () => {
      const calls = `${JSON.stringify(
        shellCall('deferred', 'gh pr comment 1 --body a'),
      )}\n`;
      const results = `${JSON.stringify(compactShellResult('deferred', 70))}\n`;
      const appendDir = await mkdtemp(join(tmpdir(), 'posted-comments-rust-'));
      dir = appendDir;
      const rustPath = join(appendDir, 'rust.jsonl');
      const jsPath = join(appendDir, 'js.jsonl');
      await writeFile(rustPath, calls);
      await writeFile(jsPath, calls);
      expect(await idsArm(rustPath, true)).toEqual([]);
      expect(await idsArm(jsPath, false)).toEqual([]);
      await writeFile(rustPath, `${calls}${results}`);
      await writeFile(jsPath, `${calls}${results}`);
      expect(await idsArm(rustPath, true)).toEqual([issueCommentKey(70)]);
      expect(await idsArm(jsPath, false)).toEqual([issueCommentKey(70)]);
    });

    it('rescans from zero after shrink/replace in both arms', async () => {
      const big = `${JSON.stringify(
        shellResult(
          'gh pr comment 1 --body a',
          'https://github.com/o/r/pull/1#issuecomment-80',
        ),
      )}\n`;
      const small = `${JSON.stringify(
        shellResult(
          'gh pr comment 1 --body b',
          'https://github.com/o/r/pull/1#issuecomment-81',
        ),
      )}\n`;
      for (const rust of [true, false]) {
        const path = await makeFixture(big);
        expect(await idsArm(path, rust)).toEqual([issueCommentKey(80)]);
        await writeFile(path, small);
        expect(await idsArm(path, rust)).toEqual([issueCommentKey(81)]);
        if (dir) await rm(dir, { recursive: true, force: true });
        dir = undefined;
      }
    });

    it('fails open identically for missing, unreadable, or non-regular files', async () => {
      const missing = join(tmpdir(), `no-such-${Date.now()}.jsonl`);
      for (const rust of [true, false]) {
        expect(await idsArm(missing, rust)).toEqual([]);
      }
      dir = await mkdtemp(join(tmpdir(), 'posted-comments-rust-'));
      for (const rust of [true, false]) {
        expect(await idsArm(dir, rust)).toEqual([]);
      }
      if (process.platform !== 'win32') {
        const unreadable = join(dir, 'unreadable.jsonl');
        await writeFile(
          unreadable,
          `${JSON.stringify(
            shellResult(
              'gh pr comment 1 --body a',
              'https://github.com/o/r/pull/1#issuecomment-82',
            ),
          )}\n`,
        );
        await chmod(unreadable, 0o000);
        try {
          for (const rust of [true, false]) {
            expect(await idsArm(unreadable, rust)).toEqual([]);
          }
        } finally {
          await chmod(unreadable, 0o644);
        }
      }
    });

    it('spawns the native helper with the range and lowered cap', async () => {
      const cap = 8 * 1024;
      setSessionTranscriptMaxLineBytesForTest(cap);
      const content = `${JSON.stringify(
        shellResult(
          'gh pr comment 1 --body a',
          'https://github.com/o/r/pull/1#issuecomment-90',
        ),
      )}\n`;
      const path = await makeFixture(content);
      const invoked: unknown[][] = [];
      const wrapper = ((...args: Parameters<PostedCommentRustSpawn>) => {
        invoked.push(args);
        return realSpawn(...args);
      }) as PostedCommentRustSpawn;
      setPostedCommentRustScanTestHooksForTesting({ spawn: wrapper });
      const rust = await scanArm(path, 0, Buffer.byteLength(content), true);
      expect(invoked).toHaveLength(1);
      const spawnArgs = invoked[0]?.[1] as string[];
      expect(spawnArgs.slice(0, 2)).toEqual(['scan-posted-comments', path]);
      expect(spawnArgs).toContain('--offset');
      expect(spawnArgs).toContain('--max-line-bytes');
      expect(spawnArgs[spawnArgs.indexOf('--max-line-bytes') + 1]).toBe(
        String(cap),
      );
      expect(rust.lines).toHaveLength(1);
      expect(await idsArm(path, true)).toEqual([issueCommentKey(90)]);

      setPostedCommentRustScanTestHooksForTesting({ spawn: wrapper });
      invoked.length = 0;
      await scanArm(path, 0, Buffer.byteLength(content), false);
      expect(invoked).toHaveLength(0);
    });

    it('matches the one-shot arm through the persistent worker op', async () => {
      const content = `${JSON.stringify({ type: 'ui_telemetry' })}\n${JSON.stringify(
        shellResult(
          'gh pr comment 1 --body a',
          'https://github.com/o/r/pull/1#issuecomment-95',
        ),
      )}\n`;
      const path = await makeFixture(content);
      const js = await scanArm(path, 0, Buffer.byteLength(content), false);
      vi.stubEnv('QWEN_SESSION_SCAN_WORKER', '1');
      const rust = await scanArm(path, 0, Buffer.byteLength(content), true);
      expect(rust).toEqual(js);
      expect(rust.lines).toHaveLength(1);
      const binary = resolveSessionScanner();
      expect(binary).toBeDefined();
      const stats = getSessionScannerWorkerStatsForTesting(binary!) as
        | {
            completedRequests: number;
            capabilities: readonly string[];
          }
        | undefined;
      expect(stats?.completedRequests).toBeGreaterThanOrEqual(1);
      expect(stats?.capabilities).toContain('scan-posted-comments');
    });

    it('rolls back partially applied ids when the helper aborts mid-stream', async () => {
      const content = `${JSON.stringify(
        shellResult(
          'gh pr comment 1 --body a',
          'https://github.com/o/r/pull/1#issuecomment-96',
        ),
      )}\n`;
      const path = await makeFixture(content);
      const fakeLine = JSON.stringify(
        shellResult(
          'gh pr comment 1 --body fake',
          'https://github.com/o/r/pull/1#issuecomment-999',
        ),
      );
      const realBinary = resolveSessionScanner();
      expect(realBinary).toBeDefined();
      vi.stubEnv('QWEN_SESSION_SCAN_BIN', realBinary!);
      resetSessionScannerCacheForTesting();
      setPostedCommentRustScanTestHooksForTesting({
        spawn: ((...args: Parameters<PostedCommentRustSpawn>) => {
          void args;
          return makeFakeChild((proc) => {
            proc.stdout.once('end', () => {
              proc.stderr.end();
              proc.emit('close', 0, null);
            });
            proc.stdout.write(
              '{"version":1,"type":"header"}\n' +
                JSON.stringify({ type: 'line', text: fakeLine }) +
                '\nnot-json\n',
            );
            proc.stdout.end();
          });
        }) as PostedCommentRustSpawn,
      });
      clearPostedCommentScanCache();
      expect([...(await postedCommentIdsForTranscript(path))]).toEqual([
        issueCommentKey(96),
      ]);
    });

    it('falls back to JS on missing helper, non-zero exit, protocol abort, and timeout', async () => {
      const content = `${JSON.stringify(
        shellResult(
          'gh pr comment 1 --body a',
          'https://github.com/o/r/pull/1#issuecomment-100',
        ),
      )}\n`;
      const path = await makeFixture(content);
      const expectedLines = (
        await scanArm(path, 0, Buffer.byteLength(content), false)
      ).lines;
      const expectedConsumed = Buffer.byteLength(content);

      const realBinary = resolveSessionScanner();
      expect(realBinary).toBeDefined();

      vi.stubEnv('QWEN_SESSION_SCAN_BIN', join(tmpdir(), 'missing-helper-bin'));
      resetSessionScannerCacheForTesting();
      let spawnCalls = 0;
      const countingWrapper = ((
        ...args: Parameters<PostedCommentRustSpawn>
      ) => {
        spawnCalls += 1;
        return realSpawn(...args);
      }) as PostedCommentRustSpawn;
      setPostedCommentRustScanTestHooksForTesting({
        spawn: countingWrapper,
      });
      const missingResult = await scanArm(path, 0, expectedConsumed, true, {
        expectNative: false,
      });
      expect(spawnCalls).toBe(0);
      expect(missingResult).toEqual({
        lines: expectedLines,
        consumed: expectedConsumed,
      });

      for (const scenario of [
        'exit1',
        'protocol',
        'partial-abort',
        'bad-consumed',
        'timeout',
      ] as const) {
        vi.stubEnv('QWEN_SESSION_SCAN_BIN', realBinary!);
        resetSessionScannerCacheForTesting();
        const calls: unknown[][] = [];
        const fakeSpawn = ((...args: Parameters<PostedCommentRustSpawn>) => {
          calls.push(args);
          return makeFakeChild((proc) => {
            const closeAfterStdout = (
              code: number | null,
              signal: NodeJS.Signals | null,
            ): void => {
              proc.stdout.once('end', () => {
                proc.stderr.end();
                proc.emit('close', code, signal);
              });
            };
            if (scenario === 'exit1') {
              closeAfterStdout(1, null);
              proc.stdout.write('{"version":1,"type":"header"}\n');
              proc.stdout.end();
            } else if (scenario === 'protocol') {
              closeAfterStdout(0, null);
              proc.stdout.write('{"version":1,"type":"header"}\nnot-json\n');
              proc.stdout.end();
            } else if (scenario === 'partial-abort') {
              closeAfterStdout(0, null);
              proc.stdout.write(
                '{"version":1,"type":"header"}\n' +
                  JSON.stringify({
                    type: 'line',
                    text: expectedLines[0],
                  }) +
                  '\nnot-json\n',
              );
              proc.stdout.end();
            } else if (scenario === 'bad-consumed') {
              closeAfterStdout(0, null);
              proc.stdout.write(
                `{"version":1,"type":"header"}\n{"type":"done","consumed":${expectedConsumed + 1}}\n`,
              );
              proc.stdout.end();
            } else {
              proc.stdout.write('{"version":1,"type":"header"}\n');
              const timer = setTimeout(() => {
                proc.stdout.end();
                proc.stderr.end();
                proc.emit('close', null, 'SIGKILL');
              }, 200);
              timer.unref();
            }
          });
        }) as PostedCommentRustSpawn;
        setPostedCommentRustScanTestHooksForTesting({
          spawn: fakeSpawn,
          inactivityTimeoutMs: scenario === 'timeout' ? 25 : undefined,
        });
        const result = await scanArm(path, 0, expectedConsumed, true, {
          expectNative: false,
        });
        expect(calls).toHaveLength(1);
        expect(result).toEqual({
          lines: expectedLines,
          consumed: expectedConsumed,
        });
      }
    });

    it('retires the shared scanner binary on no-stdout exit 2/126/127 without respawning', async () => {
      const content = `${JSON.stringify(
        shellResult(
          'gh pr comment 1 --body a',
          'https://github.com/o/r/pull/1#issuecomment-101',
        ),
      )}\n`;
      const path = await makeFixture(content);
      const expectedConsumed = Buffer.byteLength(content);
      const expectedLines = (await scanArm(path, 0, expectedConsumed, false))
        .lines;
      const realBinary = resolveSessionScanner();
      expect(realBinary).toBeDefined();

      for (const exitCode of [2, 126, 127] as const) {
        vi.stubEnv('QWEN_SESSION_SCAN_BIN', realBinary!);
        resetSessionScannerCacheForTesting();
        let spawnCalls = 0;
        const fakeSpawn = ((...args: Parameters<PostedCommentRustSpawn>) => {
          void args;
          spawnCalls += 1;
          return makeFakeChild((proc) => {
            proc.stdout.once('end', () => {
              proc.stderr.end();
              proc.emit('close', exitCode, null);
            });
            proc.stderr.write(`unknown subcommand (exit ${exitCode})\n`);
            proc.stdout.end();
          });
        }) as PostedCommentRustSpawn;
        setPostedCommentRustScanTestHooksForTesting({ spawn: fakeSpawn });

        const first = await scanArm(path, 0, expectedConsumed, true, {
          expectNative: false,
        });
        expect(first).toEqual({
          lines: expectedLines,
          consumed: expectedConsumed,
        });
        expect(spawnCalls).toBe(1);
        expect(resolveSessionScanner()).toBeUndefined();

        const second = await scanArm(path, 0, expectedConsumed, true, {
          expectNative: false,
        });
        expect(second).toEqual({
          lines: expectedLines,
          consumed: expectedConsumed,
        });
        expect(spawnCalls).toBe(1);
      }
    });

    it('retires the shared scanner binary after consecutive empty SIGKILL exits', async () => {
      const content = `${JSON.stringify(
        shellResult(
          'gh pr comment 1 --body a',
          'https://github.com/o/r/pull/1#issuecomment-102',
        ),
      )}\n`;
      const path = await makeFixture(content);
      const expectedConsumed = Buffer.byteLength(content);
      const expectedLines = (await scanArm(path, 0, expectedConsumed, false))
        .lines;
      const realBinary = resolveSessionScanner();
      expect(realBinary).toBeDefined();
      vi.stubEnv('QWEN_SESSION_SCAN_BIN', realBinary!);
      resetSessionScannerCacheForTesting();

      let spawnCalls = 0;
      const fakeSpawn = ((...args: Parameters<PostedCommentRustSpawn>) => {
        void args;
        spawnCalls += 1;
        return makeFakeChild((proc) => {
          proc.stdout.once('end', () => {
            proc.stderr.end();
            proc.emit('close', null, 'SIGKILL');
          });
          proc.stdout.end();
        });
      }) as PostedCommentRustSpawn;
      setPostedCommentRustScanTestHooksForTesting({ spawn: fakeSpawn });

      const first = await scanArm(path, 0, expectedConsumed, true, {
        expectNative: false,
      });
      expect(first).toEqual({
        lines: expectedLines,
        consumed: expectedConsumed,
      });
      expect(spawnCalls).toBe(1);
      expect(resolveSessionScanner()).toBe(realBinary);

      const second = await scanArm(path, 0, expectedConsumed, true, {
        expectNative: false,
      });
      expect(second).toEqual({
        lines: expectedLines,
        consumed: expectedConsumed,
      });
      expect(spawnCalls).toBe(2);
      expect(resolveSessionScanner()).toBeUndefined();

      const third = await scanArm(path, 0, expectedConsumed, true, {
        expectNative: false,
      });
      expect(third).toEqual({
        lines: expectedLines,
        consumed: expectedConsumed,
      });
      expect(spawnCalls).toBe(2);
    });

    it('retires the shared scanner binary when the persistent worker returns exit code 2', async () => {
      const content = `${JSON.stringify(
        shellResult(
          'gh pr comment 1 --body a',
          'https://github.com/o/r/pull/1#issuecomment-103',
        ),
      )}\n`;
      const path = await makeFixture(content);
      const expectedConsumed = Buffer.byteLength(content);
      const expectedLines = (await scanArm(path, 0, expectedConsumed, false))
        .lines;
      const stubBin = join(dir!, 'fake-worker-exit2.mjs');
      await writeFile(
        stubBin,
        `#!${process.execPath}
import readline from 'node:readline';
if (process.argv[2] === 'worker') {
  process.stdout.write(JSON.stringify({ id: 0, type: 'ready', version: 1, sourceSha256: 'stub', poolThreads: 1, capabilities: ['scan-posted-comments'] }) + '\\n');
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    try {
      const req = JSON.parse(line);
      if (req.op === 'scan-posted-comments') {
        process.stdout.write(JSON.stringify({ id: req.id, type: 'error', code: 'usage', exitCode: 2, message: 'unsupported op' }) + '\\n');
      }
    } catch {}
  });
} else {
  process.exit(2);
}
`,
      );
      await chmod(stubBin, 0o755);
      vi.stubEnv('QWEN_SESSION_SCAN_BIN', stubBin);
      vi.stubEnv('QWEN_SESSION_SCAN_WORKER', '1');
      resetSessionScannerCacheForTesting();
      await resetSessionScannerWorkersForTesting();

      const res = await scanArm(path, 0, expectedConsumed, true, {
        expectNative: false,
      });
      expect(res).toEqual({
        lines: expectedLines,
        consumed: expectedConsumed,
      });
      expect(resolveSessionScanner()).toBeUndefined();
    });

    it('falls through to one-shot spawn when the worker lacks the op capability', async () => {
      const content = `${JSON.stringify(
        shellResult(
          'gh pr comment 1 --body a',
          'https://github.com/o/r/pull/1#issuecomment-104',
        ),
      )}\n`;
      const path = await makeFixture(content);
      const expectedConsumed = Buffer.byteLength(content);
      const expectedLines = (await scanArm(path, 0, expectedConsumed, false))
        .lines;
      const stubBin = join(dir!, 'fake-worker-unsupported.mjs');
      await writeFile(
        stubBin,
        `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'worker') {
  process.stdout.write(JSON.stringify({ id: 0, type: 'ready', version: 1, sourceSha256: 'stub', poolThreads: 1, capabilities: [] }) + '\\n');
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
} else if (args[0] === 'scan-posted-comments') {
  const file = args[1];
  const offset = Number(args[args.indexOf('--offset') + 1]);
  const maxLine = Number(args[args.indexOf('--max-line-bytes') + 1]);
  const buf = fs.readFileSync(file);
  process.stdout.write('{"version":1,"type":"header"}\\n');
  let cursor = offset;
  let consumed = 0;
  while (cursor < buf.length) {
    const nl = buf.indexOf(10, cursor);
    if (nl === -1) break;
    const lineBuf = buf.subarray(cursor, nl);
    const line = lineBuf.toString('utf8');
    if (
      lineBuf.length <= maxLine &&
      (line.includes('functionCall') ||
        line.includes('functionResponse') ||
        line.includes(String.fromCharCode(92, 117)))
    ) {
      process.stdout.write(JSON.stringify({ type: 'line', text: line }) + '\\n');
    }
    consumed += nl + 1 - cursor;
    cursor = nl + 1;
  }
  process.stdout.write(JSON.stringify({ type: 'done', consumed }) + '\\n');
} else {
  process.exit(2);
}
`,
      );
      await chmod(stubBin, 0o755);
      vi.stubEnv('QWEN_SESSION_SCAN_BIN', stubBin);
      vi.stubEnv('QWEN_SESSION_SCAN_WORKER', '1');
      resetSessionScannerCacheForTesting();
      await resetSessionScannerWorkersForTesting();

      const res = await scanArm(path, 0, expectedConsumed, true);
      expect(res).toEqual({
        lines: expectedLines,
        consumed: expectedConsumed,
      });
      const binary = resolveSessionScanner();
      expect(binary).toBeDefined();
      const stats = getSessionScannerWorkerStatsForTesting(binary!) as
        | {
            ready: boolean;
            capabilities: readonly string[];
          }
        | undefined;
      expect(stats?.ready).toBe(true);
      expect(stats?.capabilities).not.toContain('scan-posted-comments');
    });
  },
);
