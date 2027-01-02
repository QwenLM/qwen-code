/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../../config/config.js';
import type { SubagentExecutorSpec } from '../../subagents/types.js';
import type { RuntimeContentGeneratorView } from './agent-context.js';
import type { AgentEventEmitter, AgentHooks } from './agent-events.js';
import type { ContextState } from './agent-headless.js';
import type { AgentStatsSummary } from './agent-statistics.js';
import type {
  AgentExternalInput,
  AgentTerminateMode,
  ModelConfig,
  PromptConfig,
  RunConfig,
  ToolConfig,
} from './agent-types.js';

export interface SubagentExecutorCore {
  getEventEmitter(): AgentEventEmitter;
  readonly modelConfig: ModelConfig;
  readonly runtimeView?: RuntimeContentGeneratorView;
}

export interface SubagentExecutor {
  readonly continuationBlockedReason?: string;
  /** True only while an in-process reasoning loop can take queued input. */
  readonly isReasoning?: boolean;

  execute(
    context: ContextState,
    externalSignal?: AbortSignal,
    options?: {
      resetStats?: boolean;
      /**
       * Internal: enforce the agent time limit during retry backoff sleeps
       * (see `ReasoningLoopOptions.enforceTimeLimitDuringRetryWait`). Set by
       * workflow dispatches only.
       */
      enforceTimeLimitDuringRetryWait?: boolean;
    },
  ): Promise<void>;

  executeExternalInputs(
    inputs: AgentExternalInput[],
    externalSignal?: AbortSignal,
    options?: { resetStats?: boolean },
  ): Promise<void>;

  getFinalText(): string;
  getTerminateMode(): AgentTerminateMode;
  /**
   * Best-effort message of the failure that ended the run. May be `undefined`
   * even when `getTerminateMode()` is ERROR — not every ERROR route records one
   * — and is never present on external executors (ACP, Codex), which own their
   * own failure reporting and do not implement this.
   */
  getLastError?(): string | undefined;
  getExecutionSummary(): AgentStatsSummary;
  getCore(): SubagentExecutorCore;

  setExternalMessageProvider(provider: () => AgentExternalInput[]): void;
  setExternalMessageWaiter?(
    waiter: (signal: AbortSignal) => Promise<AgentExternalInput[]>,
  ): void;
  setExternalMessageWaitPredicate?(predicate: () => boolean): void;

  /** Resolves after owned resources have been released. */
  dispose?(): void | Promise<void>;
}

export interface ExternalAgentExecutorParams {
  spec: SubagentExecutorSpec;
  name: string;
  approvalMode?: string;
  permissionMode?: string;
  promptConfig: PromptConfig;
  modelConfig: ModelConfig;
  runConfig: RunConfig;
  toolConfig?: ToolConfig;
  eventEmitter?: AgentEventEmitter;
  hooks?: AgentHooks;
  taskName?: string;
  subagentId?: string;
  runtimeContext: Config;
}

export interface ExternalAgentExecutor {
  create(params: ExternalAgentExecutorParams): Promise<SubagentExecutor>;
}
