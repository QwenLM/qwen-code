/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BRAND_CLI_BIN } from '@qwen-code/core';
import { renderHook } from '../../test-utils/render.js';
import {
  captureProgramResumeToken,
  clearProgramResumeOnUserQuit,
  notifyProgramResumeTranscriptPersisted,
  resetProgramResumeForTesting,
} from '../../ink/program-resume.js';
import { OSC7577_TOKEN_ENV } from '../../ink/termio/programResume.js';
import {
  useProgramResume,
  type UseProgramResumeOptions,
} from './useProgramResume.js';

const mockStdout = vi.hoisted(() => ({
  isTTY: true,
  writable: true,
  destroyed: false,
  write: vi.fn(),
}));

vi.mock('ink', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ink')>();
  return {
    ...actual,
    useStdout: () => ({ stdout: mockStdout }),
  };
});

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

describe('useProgramResume', () => {
  let tempDir: string;

  beforeEach(() => {
    resetProgramResumeForTesting();
    mockStdout.isTTY = true;
    mockStdout.writable = true;
    mockStdout.destroyed = false;
    mockStdout.write.mockReset();
    tempDir = mkdtempSync(join(tmpdir(), 'osc7577-hook-'));
  });

  afterEach(() => {
    resetProgramResumeForTesting();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('reports bare CLI for unpersisted sessions, upgrades once transcript exists, handles /clear & SIGCONT, and never clears on unmount', async () => {
    captureProgramResumeToken({ [OSC7577_TOKEN_ENV]: 'secret-token' });
    const transcriptA = join(tempDir, 'sess-a.jsonl');
    const transcriptB = join(tempDir, 'sess-b.jsonl');

    const { rerender, unmount } = await renderHook(
      (props: UseProgramResumeOptions) => {
        useProgramResume(props);
      },
      {
        initialProps: {
          sessionId: 'sess-a',
          transcriptPath: transcriptA,
          cwd: '/repo',
          revision: '0:idle',
        },
      },
    );

    // Unpersisted empty session -> reports bare CLI binary + cwd.
    await vi.waitFor(() => {
      expect(mockStdout.write).toHaveBeenCalledTimes(1);
    });
    const first = String(mockStdout.write.mock.calls[0]?.[0]);
    expect(first).toContain(`argv=${b64(BRAND_CLI_BIN)}:`);
    expect(first).toContain(`cwd=${b64('/repo')}:`);

    // Unrelated re-render -> no duplicate write.
    act(() => {
      rerender({
        sessionId: 'sess-a',
        transcriptPath: transcriptA,
        cwd: '/repo',
        revision: '0:idle',
      });
    });
    expect(mockStdout.write).toHaveBeenCalledTimes(1);

    // First message persists transcript on disk -> upgrades to --resume sess-a.
    writeFileSync(transcriptA, '{"type":"user"}\n', 'utf8');
    act(() => {
      rerender({
        sessionId: 'sess-a',
        transcriptPath: transcriptA,
        cwd: '/repo',
        revision: '1:responding',
      });
    });
    await vi.waitFor(() => {
      expect(mockStdout.write).toHaveBeenCalledTimes(2);
    });
    const second = String(mockStdout.write.mock.calls[1]?.[0]);
    expect(second).toContain(
      `argv=${b64(BRAND_CLI_BIN)},${b64('--resume')},${b64('sess-a')}:`,
    );

    // /clear switches to fresh unpersisted sess-b -> reverts to bare CLI binary.
    act(() => {
      rerender({
        sessionId: 'sess-b',
        transcriptPath: transcriptB,
        cwd: '/repo',
        revision: '0:idle',
      });
    });
    await vi.waitFor(() => {
      expect(mockStdout.write).toHaveBeenCalledTimes(3);
    });
    const third = String(mockStdout.write.mock.calls[2]?.[0]);
    expect(third).toContain(`argv=${b64(BRAND_CLI_BIN)}:`);

    // SIGCONT forces re-emit with fresh timestamp/mac.
    act(() => {
      process.emit('SIGCONT');
    });
    await vi.waitFor(() => {
      expect(mockStdout.write).toHaveBeenCalledTimes(4);
    });

    // Unmount (SIGTERM/SIGHUP/project rebuild) must NOT emit clear=1.
    act(() => {
      unmount();
    });
    expect(mockStdout.write).toHaveBeenCalledTimes(4);

    // Intentional user quit still knows a report was emitted and writes clear=1.
    const quitWrite = vi.fn();
    expect(clearProgramResumeOnUserQuit(quitWrite)).toBe(true);
    expect(quitWrite).toHaveBeenCalledTimes(1);
    expect(quitWrite.mock.calls[0]?.[0]).toContain(':clear=1:');
  });

  it('writes nothing when disabled, without token, or when stdout is not a TTY', async () => {
    const noToken = await renderHook(() => {
      useProgramResume({ sessionId: 'sess-1', cwd: '/repo' });
    });
    expect(mockStdout.write).not.toHaveBeenCalled();
    act(() => {
      noToken.unmount();
    });

    captureProgramResumeToken({ [OSC7577_TOKEN_ENV]: 'secret-token' });

    const disabledHook = await renderHook(() => {
      useProgramResume({ sessionId: 'sess-1', cwd: '/repo', disabled: true });
    });
    expect(mockStdout.write).not.toHaveBeenCalled();
    act(() => {
      disabledHook.unmount();
    });

    mockStdout.isTTY = false;
    const nonTty = await renderHook(() => {
      useProgramResume({ sessionId: 'sess-1', cwd: '/repo' });
    });
    expect(mockStdout.write).not.toHaveBeenCalled();
    act(() => {
      nonTty.unmount();
    });
  });

  it('ignores stale transcriptPath belonging to a previous session during /clear', async () => {
    captureProgramResumeToken({ [OSC7577_TOKEN_ENV]: 'secret-token' });
    const transcriptA = join(tempDir, 'sess-a.jsonl');
    const transcriptB = join(tempDir, 'sess-b.jsonl');
    writeFileSync(transcriptA, '{"type":"user"}\n', 'utf8');

    const { rerender, unmount } = await renderHook(
      (props: UseProgramResumeOptions) => {
        useProgramResume(props);
      },
      {
        initialProps: {
          sessionId: 'sess-a',
          transcriptPath: transcriptA,
          cwd: '/repo',
          revision: '1:idle',
        },
      },
    );

    await vi.waitFor(() => {
      expect(mockStdout.write).toHaveBeenCalledTimes(1);
    });
    expect(String(mockStdout.write.mock.calls[0]?.[0])).toContain(
      `argv=${b64(BRAND_CLI_BIN)},${b64('--resume')},${b64('sess-a')}:`,
    );

    // First render after `/clear`: sessionId already switched to sess-b while
    // the runtime binding still returns the outgoing sess-a transcript path.
    act(() => {
      rerender({
        sessionId: 'sess-b',
        transcriptPath: transcriptA,
        cwd: '/repo',
        revision: '1:idle',
      });
    });

    await vi.waitFor(() => {
      expect(mockStdout.write).toHaveBeenCalledTimes(2);
    });
    const afterClear = String(mockStdout.write.mock.calls[1]?.[0]);
    expect(afterClear).toContain(`argv=${b64(BRAND_CLI_BIN)}:`);
    expect(afterClear).not.toContain(b64('sess-b'));

    // Writer swap completes with unpersisted sess-b.jsonl -> stays on bare CLI.
    act(() => {
      rerender({
        sessionId: 'sess-b',
        transcriptPath: transcriptB,
        cwd: '/repo',
        revision: '0:idle',
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockStdout.write).toHaveBeenCalledTimes(2);

    act(() => {
      unmount();
    });
  });

  it('upgrades to --resume immediately on transcript persistence notification without a re-render', async () => {
    captureProgramResumeToken({ [OSC7577_TOKEN_ENV]: 'secret-token' });
    const transcriptA = join(tempDir, 'sess-a.jsonl');

    const { unmount } = await renderHook(() => {
      useProgramResume({
        sessionId: 'sess-a',
        transcriptPath: transcriptA,
        cwd: '/repo',
        revision: '1:responding',
      });
    });

    await vi.waitFor(() => {
      expect(mockStdout.write).toHaveBeenCalledTimes(1);
    });
    expect(String(mockStdout.write.mock.calls[0]?.[0])).toContain(
      `argv=${b64(BRAND_CLI_BIN)}:`,
    );

    // First turn finishes writing transcript to disk while history length &
    // streamingState stay unchanged (still '1:responding').
    writeFileSync(transcriptA, '{"type":"user"}\n', 'utf8');
    notifyProgramResumeTranscriptPersisted();

    await vi.waitFor(() => {
      expect(mockStdout.write).toHaveBeenCalledTimes(2);
    });
    expect(String(mockStdout.write.mock.calls[1]?.[0])).toContain(
      `argv=${b64(BRAND_CLI_BIN)},${b64('--resume')},${b64('sess-a')}:`,
    );

    // Subsequent notifications after upgrade must not re-emit.
    notifyProgramResumeTranscriptPersisted();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockStdout.write).toHaveBeenCalledTimes(2);

    act(() => {
      unmount();
    });
  });

  it('swallows stdout write errors and skips non-writable streams without marking reported', async () => {
    captureProgramResumeToken({ [OSC7577_TOKEN_ENV]: 'secret-token' });
    mockStdout.write.mockImplementationOnce(() => {
      throw new Error('EIO');
    });

    const { rerender, unmount } = await renderHook(
      (props: UseProgramResumeOptions) => {
        useProgramResume(props);
      },
      {
        initialProps: {
          sessionId: 'sess-err',
          cwd: '/repo',
          revision: '0:idle',
        },
      },
    );

    expect(mockStdout.write).toHaveBeenCalledTimes(1);
    // Failed write must NOT mark reported or poison dedup cache.
    const quitWrite = vi.fn();
    mockStdout.writable = false;
    act(() => {
      rerender({
        sessionId: 'sess-err',
        cwd: '/repo',
        revision: '1:idle',
      });
    });
    expect(mockStdout.write).toHaveBeenCalledTimes(1);

    // Once writable again, the report can succeed.
    mockStdout.writable = true;
    act(() => {
      rerender({
        sessionId: 'sess-err',
        cwd: '/repo',
        revision: '2:idle',
      });
    });
    expect(mockStdout.write).toHaveBeenCalledTimes(2);
    expect(clearProgramResumeOnUserQuit(quitWrite)).toBe(true);
    expect(quitWrite).toHaveBeenCalledTimes(1);

    act(() => {
      unmount();
    });
  });
});
