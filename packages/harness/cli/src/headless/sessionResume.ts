/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Headless 会话自己的恢复解析：`--continue` / `--resume` / fork 在 open 之前完成，
 * 不依赖入口 Config，也不再经过启动路由。读取会话历史用的是进程级 transcript 存储。
 */

import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { ThreadOpenRequest } from '../thread-manager/threadManager.js';
import { SessionPhaseLog } from '../thread-manager/thread-session/telemetry/sessionPhaseLog.js';
import {
  type BackgroundWindDownPolicy,
  coreEvents,
  ExitCodes,
  resolveLatestSameRepoTranscriptSession,
  resolveSameRepoTranscriptSession,
  sessionId as generatedSessionId,
  sessionLogger,
  TranscriptSessionError,
  TranscriptStore,
  type SessionResumeData,
} from '@qwen-code/core';
import type { CliArgs } from '../config/config.js';
import { runExitCleanupWithTimeout } from '../utils/cleanup.js';
import { buildResumedSessionData } from '../utils/resumeSessionData.js';

export interface HeadlessResumeInput {
  readonly cliArgs: CliArgs;
  readonly workspaceRoot: string;
}

export async function resolveHeadlessResume(
  input: HeadlessResumeInput,
): Promise<SessionResumeData | undefined> {
  const { cliArgs, workspaceRoot } = input;
  if (cliArgs.remoteSession) {
    coreEvents.emitFeedback(
      'error',
      '--remote-session currently requires interactive mode.',
    );
    await exitOnResumeError(
      '--remote-session requires interactive mode',
      'gemini.remoteSession',
    );
  }

  if (!cliArgs.continue && cliArgs.resume === undefined) return undefined;
  const selector = cliArgs.resume?.trim() ?? '';
  if (!cliArgs.continue && !selector) {
    const message =
      '--resume requires a session identifier outside interactive mode';
    coreEvents.emitFeedback('error', `Error resuming session: ${message}.`);
    return exitOnResumeError(message, 'gemini.resume');
  }

  const currentSessionId = cliArgs.sessionId ?? generatedSessionId;
  let resolved:
    | Awaited<ReturnType<typeof resolveSameRepoTranscriptSession>>
    | undefined;
  try {
    resolved = cliArgs.continue
      ? await resolveLatestSameRepoTranscriptSession(
          workspaceRoot,
          currentSessionId,
        )
      : await resolveSameRepoTranscriptSession(
          workspaceRoot,
          selector,
          currentSessionId,
        );
    return await buildResumedSessionData(
      {
        transcriptStore: new TranscriptStore(),
        sessionId: currentSessionId,
        sessionArtifactProjectRoot: workspaceRoot,
      },
      resolved,
      {
        forkSession: cliArgs.forkSession,
        sessionMirror: cliArgs.sessionMirror,
        targetSessionId: cliArgs.sessionId,
        ...(!cliArgs.continue && {
          resumeSessionAt: cliArgs.resumeSessionAt,
          resumeDropsTurn: cliArgs.resumeDropsTurn,
        }),
      },
    );
  } catch (error) {
    // Successful reads transfer ownership to openSession. A failed projection
    // must release its admission before exit cleanup can start another read.
    resolved?.resumeAttempt?.finish();
    const message = cliArgs.continue
      ? error instanceof TranscriptSessionError &&
        error.code === 'NO_SESSIONS_FOUND'
        ? 'No conversation found to continue'
        : `Error continuing session: ${describeError(error)}`
      : `Error resuming session: ${describeError(error)}`;
    coreEvents.emitFeedback('error', message);
    return exitOnResumeError(message, 'gemini.resume', error);
  }
}

/** A normal resume borrows the bounded candidate; a fork already owns its copy. */
export function buildHeadlessOpenRequest(
  { cliArgs, workspaceRoot }: HeadlessResumeInput,
  resumed: SessionResumeData | undefined,
  backgroundWindDownPolicy: BackgroundWindDownPolicy,
): ThreadOpenRequest {
  const sessionId = cliArgs.sessionId ?? resumed?.sessionId;
  const request: ThreadOpenRequest = {
    cwd: workspaceRoot,
    startupMode: 'headless',
    backgroundWindDownPolicy,
    forked: cliArgs.forkSession === true,
    cliArgs:
      resumed && cliArgs.resume !== undefined
        ? { ...cliArgs, resume: resumed.sessionId }
        : cliArgs,
    ...(sessionId !== undefined && {
      sessionId,
      phaseLog: new SessionPhaseLog(sessionId),
    }),
    ...(resumed?.sessionPath && { resumeTranscriptPath: resumed.sessionPath }),
  };
  if (resumed?.forkTranscriptPath && resumed.transcriptReadState) {
    return {
      ...request,
      resumeData: {
        ...resumed,
        resumeState: resumed.transcriptReadState,
        sourceSessionId: resumed.sourceSessionId ?? resumed.sessionId,
        fileHistorySnapshots: resumed.fileHistorySnapshots ?? [],
      },
    };
  }
  return resumed?.resumeCandidate
    ? { ...request, resumeCandidate: resumed.resumeCandidate }
    : request;
}

/** Probe append access before init without recreating a vanished transcript. */
export async function assertResumeTranscriptWritable(
  filePath: string,
): Promise<void> {
  const handle = await open(filePath, constants.O_WRONLY | constants.O_APPEND);
  await handle.close();
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error';
}

async function exitOnResumeError(
  message: string,
  source: string,
  cause?: unknown,
): Promise<never> {
  await runExitCleanupWithTimeout();
  sessionLogger.setExitContext({
    reason: 'input_error',
    exit_code: ExitCodes.FATAL_INPUT_ERROR,
    message,
    source,
    error_name: cause instanceof Error ? cause.name : undefined,
    error_stack: cause instanceof Error ? cause.stack : undefined,
  });
  return process.exit(ExitCodes.FATAL_INPUT_ERROR);
}
