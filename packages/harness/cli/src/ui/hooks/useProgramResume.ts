/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Writes OSC 7577 program resume reports for this interactive session.
 *
 * Uses the session's transcript file on disk as the single source of truth:
 * - Persisted session (transcript exists): `[BRAND_CLI_BIN, '--resume', sessionId]`
 * - Fresh / cleared empty session: `[BRAND_CLI_BIN]`
 *
 * Deduplicates identical `(argv, cwd)` reports so unrelated renders write
 * nothing and avoid repeat disk checks once `--resume` is reported. After
 * SIGCONT, the dedup cache is cleared and the current command is re-emitted
 * with a fresh `time` and `mac`.
 *
 * Intentionally does NOT emit `clear=1` on React unmount: unmount also runs
 * during SIGTERM/SIGHUP/crash shutdown and cross-project `/resume` rebuilds.
 * Clearing on intentional user quit is owned by `cleanup.ts` (`user_quit`).
 */

import { access } from 'node:fs/promises';
import { basename } from 'node:path';
import { useEffect, useReducer, useRef } from 'react';
import { useStdout } from 'ink';
import { BRAND_CLI_BIN } from '@qwen-code/core';
import {
  buildProgramResumeSequence,
  isProgramResumeEnabled,
  markProgramResumeReported,
  subscribeProgramResumeTranscriptPersisted,
} from '../../ink/program-resume.js';

export interface UseProgramResumeOptions {
  readonly sessionId: string;
  readonly transcriptPath?: string;
  readonly cwd?: string;
  /** True for externally bound remote sessions that cannot use local `--resume`. */
  readonly disabled?: boolean;
  /** Re-checks pending transcript persistence when conversation state advances. */
  readonly revision?: string | number;
}

function commandKey(argv: readonly string[], cwd?: string): string {
  return `${cwd ?? ''}\0${argv.join('\0')}`;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export function useProgramResume(options: UseProgramResumeOptions): void {
  const { stdout } = useStdout();
  const lastSentKeyRef = useRef<string | null>(null);
  const [epoch, bumpEpoch] = useReducer((n: number) => n + 1, 0);

  const sessionId = options.sessionId.trim();
  const transcriptPath = options.transcriptPath?.trim() || undefined;
  const cwd = options.cwd?.trim() || undefined;
  const disabled = Boolean(options.disabled);
  const revision = options.revision;

  useEffect(() => {
    const onContinue = () => {
      lastSentKeyRef.current = null;
      bumpEpoch();
    };
    process.on('SIGCONT', onContinue);
    return () => {
      process.off('SIGCONT', onContinue);
    };
  }, []);

  useEffect(() => {
    if (disabled) return;
    if (!isProgramResumeEnabled(process.env, Boolean(stdout.isTTY))) return;

    const emitIfChanged = (argv: readonly string[]) => {
      const key = commandKey(argv, cwd);
      if (lastSentKeyRef.current === key) return;
      if (stdout.destroyed || stdout.writable === false) return;
      const seq = buildProgramResumeSequence({ argv, cwd });
      if (!seq) return;
      try {
        stdout.write(seq);
      } catch {
        return;
      }
      lastSentKeyRef.current = key;
      markProgramResumeReported(true);
    };

    const bareArgv = [BRAND_CLI_BIN];
    // Ignore stale transcript paths from a previous session while writer rebuild
    // is in flight (e.g. first render after `/clear` before the new writer swaps in).
    const transcriptMatchesSession =
      transcriptPath !== undefined &&
      basename(transcriptPath, '.jsonl') === sessionId;
    if (!sessionId || !transcriptMatchesSession) {
      emitIfChanged(bareArgv);
      return;
    }

    const resumeArgv = [BRAND_CLI_BIN, '--resume', sessionId];
    const resumeKey = commandKey(resumeArgv, cwd);
    // Already reported `--resume` for this session and cwd; skip repeat stat.
    if (lastSentKeyRef.current === resumeKey) return;

    let cancelled = false;
    let checkSeq = 0;
    let unsubscribe: (() => void) | undefined;

    const checkAndEmit = () => {
      if (cancelled) return;
      if (lastSentKeyRef.current === resumeKey) {
        unsubscribe?.();
        unsubscribe = undefined;
        return;
      }
      const seq = ++checkSeq;
      void fileExists(transcriptPath).then((exists) => {
        if (cancelled || seq !== checkSeq) return;
        emitIfChanged(exists ? resumeArgv : bareArgv);
        if (exists && lastSentKeyRef.current === resumeKey) {
          unsubscribe?.();
          unsubscribe = undefined;
        }
      });
    };

    unsubscribe = subscribeProgramResumeTranscriptPersisted(checkAndEmit);
    checkAndEmit();

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [sessionId, transcriptPath, cwd, disabled, revision, epoch, stdout]);
}
