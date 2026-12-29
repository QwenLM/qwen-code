/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import type { ToolResultEnvelope } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type { HostedFileHistoryState } from './hosted-file-history-protocol.js';
import {
  commitHostedFileHistory,
  HostedFileHistoryRefusedError,
  readHostedFileHistory,
} from './hosted-file-history.js';
import type { HostedHookSession } from './hosted-hook-session.js';
import type { HostedMcpSession } from './hosted-mcp-session.js';
import {
  HostedWorkspaceBrokerRejection,
  isHostedFileHistoryRefusal,
  isRestartedWorkerRefusal,
  RUNTIME_UNREACHABLE,
  type HostedWorkspaceBroker,
} from './hosted-workspace-broker.js';
import { writeStderrLineSafe } from './support/utils/stdioHelpers.js';

/**
 * An External worker can restart in place while a Turn waits or runs, and then
 * holds nothing of the Session. This prepares the worker again inside the Turn.
 */
export class HostedWorkerRestart {
  /** The worker may have restarted since the Turn last prepared it. */
  due = false;

  constructor(
    private readonly turn: {
      readonly session: ManagedSession;
      readonly promptId: string;
      readonly broker: () => HostedWorkspaceBroker;
      readonly acquired: () => boolean;
      readonly mcp?: HostedMcpSession;
      readonly hooks?: HostedHookSession;
      readonly restorePackages?: () => Promise<void>;
      readonly registerPublisher: () => Promise<void>;
    },
  ) {}

  private get external(): boolean {
    return this.turn.broker().provisionerKind === 'external-workspace';
  }

  async loadPackages(): Promise<void> {
    if (this.external) await this.turn.restorePackages?.();
  }

  /**
   * Acquiring again installs the context and changes nothing on a worker that
   * did not restart. A failure is only logged: a worker without the context
   * refuses each call before it starts.
   */
  async restore(): Promise<void> {
    if (!this.due || !this.turn.acquired() || !this.external) return;
    const { mcp, hooks } = this.turn;
    try {
      await this.loadPackages();
      if (mcp) await mcp.acquireOwner();
      else if (hooks) {
        hooks.workerRestarted();
        await hooks.acquire();
      } else await this.turn.broker().acquire();
      await this.turn.registerPublisher();
      this.due = false;
    } catch (cause) {
      writeStderrLineSafe(
        `qwen serve: Hosted Harness turn ${this.turn.promptId} could not prepare its worker again: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }

  noteRefusal(
    result: Pick<ToolResultEnvelope, 'executionStatus' | 'error'>,
  ): void {
    if (
      result.executionStatus === 'not_started' &&
      ['managed_context_unavailable', RUNTIME_UNREACHABLE].includes(
        result.error?.type ?? '',
      )
    )
      this.due = true;
  }

  async bindFileHistory(): Promise<void> {
    const saved = await readHostedFileHistory(this.turn.session);
    if (saved?.pendingUndo || saved?.pendingTurn)
      throw new Error('Hosted file history requires recovery.');
    const broker = this.turn.broker();
    const bind = (state: HostedFileHistoryState | null) =>
      broker.fileHistory({ kind: 'raw-file-history', action: 'bind', state });
    try {
      await bind(saved?.state ?? null);
    } catch (cause) {
      const runtimeBindingId = broker.runtime?.bindingId;
      if (
        !saved ||
        !this.external ||
        !isHostedFileHistoryRefusal(cause) ||
        !saved.runtimeBindingId ||
        !runtimeBindingId ||
        saved.runtimeBindingId === runtimeBindingId
      )
        throw cause;
      // The backups are gone with the container that made them. The changes of
      // earlier Turns can no longer be undone, but the Session can go on.
      await commitHostedFileHistory(this.turn.session, {
        schemaVersion: 1,
        state: await bind(null),
        runtimeBindingId,
        pendingTurn: null,
        pendingUndo: null,
        undoReceipts: [],
      });
    }
  }

  async prepareFileHistory(paths: string[]): Promise<HostedFileHistoryState> {
    const prepare = () =>
      this.turn.broker().fileHistory({
        kind: 'raw-file-history',
        action: 'prepare',
        promptId: this.turn.promptId,
        paths,
      });
    try {
      return await prepare();
    } catch (cause) {
      if (!this.external) throw cause;
      const unreachable =
        cause instanceof HostedWorkspaceBrokerRejection &&
        cause.code === RUNTIME_UNREACHABLE;
      if (!unreachable && !isRestartedWorkerRefusal(cause)) throw cause;
      this.due = true;
      if (!unreachable) await this.restore();
      if (this.due)
        throw new HostedFileHistoryRefusedError(
          'the Runtime worker restarted or is not reachable.',
        );
      await this.bindFileHistory();
      return prepare();
    }
  }
}
