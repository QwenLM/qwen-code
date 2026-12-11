/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { renderUndeliveredReceipt, type UndeliveredReceipt } from './report.js';
import type {
  ScriptCallSummary,
  ScriptImage,
  ScriptResult,
  ScriptStatus,
  ScriptUsage,
} from './types.js';
import { isMcpToolName } from '../mcp/tools/mcp-names.js';
import type { CodeModeSummary } from './host.js';
import {
  emitCodeModeGuardRejected,
  emitCodeModeScriptEvent,
  type CodeModeCancelReason,
  type CodeModeEventOrigin,
  type CodeModeWaitReason,
} from './events.js';
import type {
  QueryLifecycle,
  ToolAdmissionGuard,
  ToolUseContext,
} from '../tools/tool-types.js';
import {
  isCodeModeDisplay,
  type CodeModeChildDisplay,
  type ToolLiveOutput,
} from '../tools/tools.js';
import {
  CODE_MODE_TOOL_NAME,
  CODE_MODE_WAIT_TOOL_NAME,
} from '../tools/tool-names.js';

export interface CellCompletion {
  result: ScriptResult;
  summary: CodeModeSummary;
}

export type CellProgress = Pick<
  CodeModeSummary,
  'calls' | 'children' | 'storeError'
>;

export interface CellSlice {
  output: string[];
  images: ScriptImage[];
  completion?: CellCompletion;
  waitReason: CodeModeWaitReason;
}

/** Input that should end a wait early; the script keeps running. */
export interface CellInputWatch {
  /** Whether input this cell has not reported yet is waiting. */
  hasInput(): boolean;
  subscribe(listener: () => void): () => void;
}

/** Unread output shown live is bounded; the poll result carries all of it. */
const LIVE_OUTPUT_ITEMS = 20;
const LIVE_OUTPUT_CHARS = 4000;

/** Commits a finished script's store writes as its result is delivered; a failed commit leaves it incomplete. */
export function commitDeliveredStore({ summary }: CellCompletion): void {
  const pending = summary.pendingStore;
  if (!pending) return;
  summary.pendingStore = undefined;
  try {
    pending.commit();
    summary.storeWrites = pending.writes;
  } catch (error) {
    summary.stopReason =
      error instanceof Error ? error.message : 'Unable to commit script state';
  }
}

/** A script that returned while its scope still had to stop something did not complete. */
export function completionStatus({
  result,
  summary,
}: CellCompletion): ScriptStatus {
  return result.status === 'completed' && summary.stopReason
    ? 'incomplete'
    : result.status;
}

/**
 * One cell per session/agent, retaining the same VM, scope and permission
 * context across polls. While it lives, it owns its agent's tool execution
 * and retires when its query ends.
 */
export class CodeModeCell {
  /** The CodeMode call that started this cell; events without a poll are attributed to it. */
  origin: CodeModeEventOrigin = {};
  usage: ScriptUsage = { resultBytes: 0, lookups: 0 };
  /** Command queue revision at the last wait that returned for input, so one input ends one wait. */
  inputRevision = -1;
  readonly id = randomUUID();
  /** Child calls carry this scheduler ID; the admission guard lets them through. */
  readonly toolCallScopeId = `codemode:${this.id}`;
  readonly started = performance.now();
  readonly controller = new AbortController();
  readonly output: string[] = [];
  readonly images: ScriptImage[] = [];
  readonly hookOutputs: NonNullable<ToolUseContext['pendingHookOutputs']> = [];
  readonly hookAttachments: NonNullable<
    ToolUseContext['pendingHookAttachments']
  > = [];
  /** Set by the running script; cleared once the final summary exists. */
  getProgress?: () => CellProgress;
  private onUpdate?: ToolUseContext['updateOutput'];
  private cursor = 0;
  private imageCursor = 0;
  private readonly shownChildren = new Map<string, CodeModeChildDisplay>();
  private readonly shownCalls = new Map<string, string>();
  private hookOutputCursor = 0;
  private hookAttachmentCursor = 0;
  private polling = false;
  private completion?: CellCompletion;
  /** The completion reached a poll, whose result reports it. */
  private reported = false;
  private finished!: Promise<CellCompletion>;
  private readonly retireWithQuery = () =>
    this.retire(this.lifecycle.signal.aborted ? 'interrupt' : 'turn_end');
  private readonly guard: ToolAdmissionGuard = (request) => {
    if (
      request.name === CODE_MODE_TOOL_NAME ||
      request.name === CODE_MODE_WAIT_TOOL_NAME ||
      request.toolCallScopeId === this.toolCallScopeId
    )
      return undefined;
    emitCodeModeGuardRejected(
      {
        ...this.origin,
        promptId: request.prompt_id ?? this.origin.promptId,
        callId: request.callId,
      },
      request.name,
      isMcpToolName(request.name) ? 'mcp' : 'builtin',
    );
    return `CodeMode cell ${this.id} owns this agent's tool execution. Call ${CODE_MODE_WAIT_TOOL_NAME} with this cell_id to wait, or with cancel: true to stop it, before calling another tool.`;
  };

  constructor(
    private readonly lifecycle: QueryLifecycle,
    private readonly releaseOwner: () => void,
    /** Keeps a receipt for the agent's next turn. */
    private readonly keepReceipt?: (receipt: string) => void,
  ) {
    lifecycle.cleanups.add(this.retireWithQuery);
    lifecycle.admissionGuards.add(this.guard);
  }

  start(run: (cell: CodeModeCell) => Promise<CellCompletion>): void {
    const signal = this.lifecycle.signal;
    const abort = () => this.controller.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    this.finished = Promise.resolve()
      .then(() => run(this))
      .catch(
        (error: unknown): CellCompletion => ({
          result: {
            status: 'error',
            output: this.output,
            errorKind: 'runtime_start',
            error:
              error instanceof Error ? error.message : 'Unable to start cell',
          },
          summary: { calls: [], endsTurn: false, newMessages: [] },
        }),
      )
      .then((completion) => {
        this.output.splice(0, this.output.length, ...completion.result.output);
        if (completion.result.images)
          this.images.splice(
            0,
            this.images.length,
            ...completion.result.images,
          );
        this.completion = completion;
        // The summary is final; release the scope and its original tool results.
        this.getProgress = undefined;
        signal.removeEventListener('abort', abort);
        return completion;
      });
  }

  /** Forwards live progress to the current poller, omitting children it has already shown. */
  publish(output: ToolLiveOutput): void {
    const { onUpdate } = this;
    if (!onUpdate) return;
    if (!isCodeModeDisplay(output)) {
      onUpdate(output);
      return;
    }
    // Output the poller has not returned yet, so a waiting user sees it as it is printed.
    // Items are cut before joining so one large print is not copied on every update.
    const unread = this.output
      .slice(Math.max(this.cursor, this.output.length - LIVE_OUTPUT_ITEMS))
      .map((item) => item.slice(-LIVE_OUTPUT_CHARS))
      .join('\n')
      .slice(-LIVE_OUTPUT_CHARS);
    onUpdate({
      ...output,
      children: output.children.filter(
        (child) => this.shownChildren.get(child.callId) !== child,
      ),
      totalCalls: output.children.length,
      ...(unread ? { summary: unread } : {}),
    });
  }

  /** Records one script output item and shows it to a waiting poller. */
  print(text: string): void {
    this.output.push(text);
    if (!this.onUpdate) return;
    this.publish({
      isCodeModeDisplay: true,
      status: 'running',
      children: this.getProgress?.().children ?? [],
    });
  }

  /** One receipt feeds both transcript children and the returned display. */
  callReceipt(calls: ScriptCallSummary[], children: CodeModeChildDisplay[]) {
    const displays = new Map(children.map((child) => [child.callId, child]));
    const changed = calls.flatMap((call) => {
      const child = displays.get(call.callId);
      const displayStatus = child?.status;
      const snapshot = {
        ...call,
        ...(displayStatus ? { displayStatus } : {}),
        ...(child?.hostResult ? { hostResult: child.hostResult } : {}),
      };
      // Child displays are replaced on update, so their identity tracks native result changes.
      const fingerprint = JSON.stringify(call);
      return (child && this.shownChildren.get(call.callId) !== child) ||
        this.shownCalls.get(call.callId) !== fingerprint
        ? [{ snapshot, fingerprint }]
        : [];
    });
    const ids = new Set(changed.map(({ snapshot }) => snapshot.callId));
    return {
      calls: changed.map(({ snapshot }) => snapshot),
      children: children.filter((child) => ids.has(child.callId)),
      commit: () => {
        for (const { snapshot, fingerprint } of changed)
          this.shownCalls.set(snapshot.callId, fingerprint);
        for (const child of children) this.shownChildren.set(child.callId, child);
      },
    };
  }

  deliverHooks(ctx: ToolUseContext): void {
    // Keep the original queues intact: the scope still inspects stop attachments
    // when a child completes after an earlier poll delivered its hook output.
    ctx.pendingHookOutputs?.push(
      ...this.hookOutputs.slice(this.hookOutputCursor),
    );
    ctx.pendingHookAttachments?.push(
      ...this.hookAttachments.slice(this.hookAttachmentCursor),
    );
    this.hookOutputCursor = this.hookOutputs.length;
    this.hookAttachmentCursor = this.hookAttachments.length;
  }

  get done(): boolean {
    return this.completion !== undefined;
  }

  /** `reason` names who stopped a cell that no poll saw finish. */
  async retire(
    reason: Exclude<CodeModeCancelReason, 'explicit'> = 'turn_end',
  ): Promise<void> {
    await this.cancel();
    this.releaseOwner();
    this.lifecycle.cleanups.delete(this.retireWithQuery);
    this.lifecycle.admissionGuards.delete(this.guard);
    if (this.reported || !this.completion) return;
    this.reported = true;
    const { result, summary } = this.completion;
    const status = completionStatus(this.completion);
    emitCodeModeScriptEvent(this.origin, {
      cellId: this.id,
      status,
      errorKind: result.errorKind,
      calls: summary.calls,
      pendingCalls: result.pendingCalls?.length ?? 0,
      durationMs: performance.now() - this.started,
      outputBytes: 0,
      truncated: false,
      ...this.usage,
      search: summary.search,
      cancelReason: reason,
      undelivered: true,
    });
    if (reason !== 'session_reset') this.leaveReceipt(reason);
  }

  /** Records what the script did for the next turn, when the model will not see this result. */
  leaveReceipt(reason: UndeliveredReceipt['reason']): void {
    if (!this.completion) return;
    const { result, summary } = this.completion;
    this.keepReceipt?.(
      renderUndeliveredReceipt({
        cellId: this.id,
        status: completionStatus(this.completion),
        reason,
        error: result.error ?? summary.stopReason,
        calls: summary.calls,
        pendingCalls: result.pendingCalls,
        durationMs: performance.now() - this.started,
        storeWrites: summary.storeWrites,
        discardedStoreWrites: summary.pendingStore?.writes,
        fence: randomBytes(8).toString('hex'),
      }),
    );
  }

  async cancel(): Promise<void> {
    this.controller.abort('CodeMode cell cancelled');
    await this.finished;
  }

  async poll(options: {
    yieldMs: number;
    signal: AbortSignal;
    onUpdate?: ToolUseContext['updateOutput'];
    /** Stop the script first and wait for its scope to settle. */
    cancel?: boolean;
    input?: CellInputWatch;
  }): Promise<CellSlice> {
    const { yieldMs, signal, input } = options;
    if (this.polling)
      throw new Error('This CodeMode cell already has a pending wait');
    this.polling = true;
    this.onUpdate = options.onUpdate;
    const abort = () => this.controller.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: (() => void) | undefined;
    let woken = false;
    try {
      if (options.cancel) await this.cancel();
      if (!this.done && yieldMs > 0)
        await Promise.race([
          this.finished,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, yieldMs);
            if (!input) return;
            const check = () => {
              if (!input.hasInput()) return;
              woken = true;
              resolve();
            };
            unsubscribe = input.subscribe(check);
            // Input queued before the wait started ends it at once.
            check();
          }),
        ]);
      // Cancellation must settle the scope before its owner continues.
      if (signal.aborted) await this.finished;
      const output = this.output.slice(this.cursor);
      this.cursor = this.output.length;
      const images = this.images.slice(this.imageCursor);
      this.imageCursor = this.images.length;
      if (!this.completion)
        return { output, images, waitReason: woken ? 'input' : 'timer' };
      this.reported = true;
      return {
        output,
        images,
        completion: this.completion,
        waitReason: 'completed',
      };
    } finally {
      clearTimeout(timer);
      unsubscribe?.();
      signal.removeEventListener('abort', abort);
      this.onUpdate = undefined;
      this.polling = false;
    }
  }
}
