/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { setTimeout as delay } from 'node:timers/promises';
import type { Part } from '@google/genai';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import {
  isBrokerContention,
  isBrokerTransportFailure,
  type HostedWorkspaceBrokerOptions,
} from '../hosted-workspace-broker.js';
import {
  canSettleHostedFileHistory,
  type HostedFileHistoryRecord,
} from '../hosted-file-history.js';
import {
  HostedRecoveryQuiescingError,
  recoverHostedRuntimeTurn,
} from '../hosted-runtime-recovery.js';
import { writeStderrLineSafe } from '../support/utils/stdioHelpers.js';
import { noteSessionActivity } from './lifecycle-routes.js';
import { blockRecovery } from './runtime-ownership.js';
import type { HostedSession } from './session-state.js';
import { startHostedRecoveredTurn } from './turn.js';

/** How long to wait for each tool: the limit a live Harness gives its longest. */
const WAIT_LIMIT_MS = 630_000;

/** Whether the Turn waits for tools its Harness had handed to the Runtime. */
export async function parkedOnRuntime(
  managed: ManagedSession,
  promptId: string,
): Promise<boolean> {
  const verdict = await managed.authority.harnessRunAuthorization();
  return (
    verdict.status === 'runnable' &&
    verdict.checkpoint.identity.turnId === promptId &&
    verdict.checkpoint.continuation.phase === 'await_runtime'
  );
}

/** The round to resume from when every tool of the Turn has a saved result. */
export async function savedToolResults(
  managed: ManagedSession,
  promptId: string,
  authorization: Awaited<
    ReturnType<ManagedSession['authority']['harnessRunAuthorization']>
  >,
  /** The projected records of this Turn. */
  current: ChatRecord[],
  fileHistory: HostedFileHistoryRecord | null | undefined,
): Promise<{ promptId: string; text: string; parts: Part[] } | undefined> {
  const lastAssistant = current.findLastIndex(
    (item) => item.type === 'assistant',
  );
  const tail = current.slice(lastAssistant + 1);
  const text = current
    .find((item) => item.type === 'user')
    ?.message?.parts?.filter((part) => typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
  const parts = tail.flatMap((item) => item.message?.parts ?? []);
  if (
    authorization.status !== 'runnable' ||
    authorization.checkpoint.continuation.phase !== 'results_ready' ||
    !authorization.checkpoint.tools?.items.every(
      (item) => item.state === 'settled',
    ) ||
    lastAssistant < 0 ||
    !tail.every((item) => item.type === 'tool_result') ||
    !text ||
    parts.length === 0 ||
    (fileHistory &&
      (await canSettleHostedFileHistory(managed, {
        ...fileHistory,
        pendingTurn: promptId,
        pendingMessageId: current[lastAssistant]!.uuid,
      })) !== null)
  )
    return undefined;
  return { promptId, text, parts };
}

/**
 * Waits for the tools a lost Harness left running, then resumes the Turn from
 * their results. The Session is attached meanwhile, so a cancel reaches the
 * tool. An outcome nobody can prove blocks the Session, as it always did.
 */
export function startHostedToolRecovery(
  session: HostedSession,
  sessionId: string,
  cwd: string,
  promptId: string,
  brokerOptions: HostedWorkspaceBrokerOptions,
  fileHistory: HostedFileHistoryRecord | null | undefined,
): void {
  const abort = new AbortController();
  const active = { promptId, digest: '', abort };
  session.active = active;
  // An eviction aborts the Turn too, but its successor waits for the same
  // tool, so only a cancel or the Turn's deadline may stop it.
  const stop = new AbortController();
  let cancelled = false;
  abort.signal.addEventListener('abort', () => {
    if (session.mcpClosing) return;
    cancelled = true;
    stop.abort();
  });
  const deadline = session.managed.authority
    .eventsInSequenceRange(1, session.managed.authority.committedSequence)
    .find(
      (event) =>
        event.kind === 'input.accepted' && event.payload['turnId'] === promptId,
    )?.payload['deadline'];
  // The resumed Turn sees the same deadline and settles with it.
  const timer =
    typeof deadline === 'number'
      ? setTimeout(() => stop.abort(), Math.max(0, deadline - Date.now()))
      : undefined;
  timer?.unref();
  session.deadlineTimer = timer;
  const end = Date.now() + WAIT_LIMIT_MS;
  const recover = async () => {
    for (;;) {
      try {
        return await recoverHostedRuntimeTurn({
          session: session.managed,
          canStart: session.poolAccepting,
          sessionId,
          cwd,
          promptId,
          brokerOptions,
          passive: false,
          leaseAlreadyHeld: true,
          wait: {
            signal: stop.signal,
            // A retry only gets what is left.
            limitMs: end - Date.now(),
            shell: session.shell,
          },
        });
      } catch (cause) {
        // A Broker that restarts together with the lost Harness comes back.
        if (
          !(isBrokerTransportFailure(cause) || isBrokerContention(cause)) ||
          session.mcpClosing ||
          session.poolAccepting?.() === false ||
          Date.now() > end
        )
          throw cause;
        await delay(1_000);
      }
    }
  };
  let draining: ReturnType<typeof setInterval> | undefined;
  void (async () => {
    // A Harness that stops leaves the wait to the next one.
    await Promise.race([
      recover(),
      new Promise<never>((_, reject) => {
        draining = setInterval(() => {
          if (session.poolAccepting?.() === false)
            reject(
              new HostedRecoveryQuiescingError('The Harness is quiescing.'),
            );
        }, 250);
        draining.unref();
      }),
    ]);
    const resume = await savedToolResults(
      session.managed,
      promptId,
      await session.managed.authority.harnessRunAuthorization(),
      (await session.managed.sink.project()).filter(
        (item) => item.daemonPromptId === promptId,
      ),
      fileHistory,
    );
    if (!resume)
      throw new Error('The results of the interrupted tools are incomplete.');
    await startHostedRecoveredTurn(
      session,
      sessionId,
      cwd,
      resume,
      brokerOptions,
      undefined,
      undefined,
      // The cancel route aborts before its request is in the journal.
      cancelled,
    );
  })()
    .catch((cause: unknown) => {
      if (session.active === active) session.active = undefined;
      const left = cause instanceof HostedRecoveryQuiescingError;
      if (!left) blockRecovery(session, undefined);
      noteSessionActivity(session);
      writeStderrLineSafe(
        `qwen serve: Hosted Harness tool recovery of session ${sessionId} ${left ? 'was left to the next Harness' : 'remained blocked'}: ${String(cause)}`,
      );
    })
    .finally(() => {
      clearInterval(draining);
      clearTimeout(timer);
      if (session.deadlineTimer === timer) session.deadlineTimer = undefined;
    });
}
