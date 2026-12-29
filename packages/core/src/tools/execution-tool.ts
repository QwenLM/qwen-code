/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';
import type { PermissionDecision } from '../permissions/types.js';
import {
  stableJson,
  type ExecutionEnvironment,
  type ExecutionModification,
  type PreparedExecution,
} from '../services/execution-environment.js';
import { SchemaValidator } from '../utils/schemaValidator.js';
import { ToolNames } from './tool-names.js';
import { globPatternLeavesSearchRoots } from './file-read-permission.js';
import {
  ARTIFACT_REGISTRATION_UNAVAILABLE,
  WRITE_FILE_ARTIFACT_DESCRIPTION,
} from './artifact/workspace-auto-record.js';
import {
  isModifiableDeclarativeTool,
  type ModifyContext,
} from './modifiable-tool.js';
import {
  BaseToolInvocation,
  DeclarativeTool,
  ToolConfirmationOutcome,
  type AnyDeclarativeTool,
  type ToolCallConfirmationDetails,
  type ToolInvocation,
  type ToolLocation,
  type ToolResult,
  type ToolResultDisplay,
} from './tools.js';

const cacheGenerations = new WeakMap<
  ExecutionEnvironment,
  { generation: number; pending: Promise<void> }
>();

interface PendingModification extends ExecutionModification {
  originalParams: Record<string, unknown>;
}

async function synchronizeReadCache(
  environment: ExecutionEnvironment,
  config: Config,
): Promise<void> {
  let state = cacheGenerations.get(environment);
  if (!state) {
    state = {
      generation: config.getFileReadCache().getClearGeneration(),
      pending: Promise.resolve(),
    };
    cacheGenerations.set(environment, state);
  }
  const generation = config.getFileReadCache().getClearGeneration();
  const current = state;
  current.pending = current.pending
    .catch(() => undefined)
    .then(async () => {
      if (current.generation !== generation) {
        await environment.invalidateReadCache();
        current.generation = generation;
      }
    });
  await current.pending;
}

class ExecutionToolInvocation extends BaseToolInvocation<object, ToolResult> {
  private id = randomUUID();
  private prepared?: Promise<PreparedExecution>;
  private details?: PreparedExecution;
  /** The parameters as last prepared, to notice a later change. */
  private preparedParams?: string;
  private callId?: string;
  private released?: Promise<void>;
  private readonly preparationAbort = new AbortController();
  private modification?: PendingModification;
  private readonly abortListeners = new Map<AbortSignal, () => void>();
  private originalShellCommand?: string | null;

  constructor(
    private readonly owner: ExecutionTool,
    params: object,
  ) {
    super(params);
  }

  setCallId(callId: string): void {
    this.callId = callId;
    this.modification = this.owner.replaceInvocation(callId, this);
  }

  setOriginalShellCommand(command: string | null): void {
    if (this.owner.name === ToolNames.SHELL)
      this.originalShellCommand = command;
  }

  release(): Promise<void> {
    return (this.released ??= this.releaseOnce());
  }

  private async releaseOnce(): Promise<void> {
    for (const [signal, listener] of this.abortListeners)
      signal.removeEventListener('abort', listener);
    this.abortListeners.clear();
    this.preparationAbort.abort();
    try {
      if (this.prepared) {
        await this.prepared.catch(() => undefined);
        await this.owner.environment.release(
          this.id,
          AbortSignal.timeout(30_000),
        );
      }
    } finally {
      this.owner.finishInvocation(this.callId, this);
    }
  }

  getDescription(): string {
    return this.details?.description ?? this.owner.displayName;
  }

  override toolLocations(): ToolLocation[] {
    return this.details?.locations ?? [];
  }

  getRemoteWorkspaceRoot(): string | undefined {
    return this.owner.environment.remoteWorkspaceDirectory;
  }

  getPermissionMatchParams(): Record<string, unknown> {
    return this.params as Record<string, unknown>;
  }

  override requiresAutoReviewOnAllow(): boolean {
    if (this.owner.name !== ToolNames.GLOB) return false;
    const { pattern, path } = this.getPermissionMatchParams();
    return (
      typeof pattern === 'string' &&
      globPatternLeavesSearchRoots(
        this.owner.config,
        pattern,
        typeof path === 'string' ? path : undefined,
        this.getRemoteWorkspaceRoot(),
      )
    );
  }

  private async prepare(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    this.preparationAbort.signal.throwIfAborted();
    await synchronizeReadCache(this.owner.environment, this.owner.config);
    signal.throwIfAborted();
    this.preparationAbort.signal.throwIfAborted();
    if (!this.abortListeners.has(signal)) {
      const listener = () => {
        void this.release().catch(() => undefined);
      };
      this.abortListeners.set(signal, listener);
      signal.addEventListener('abort', listener, { once: true });
    }
    // Parameters changed after they were prepared, as a permission hook's
    // updated input or a plan-mode directory changes them, are prepared
    // again, so what the environment confirms and runs is what the host
    // approved.
    if (
      this.preparedParams !== undefined &&
      stableJson(this.params) !== this.preparedParams
    ) {
      const previous = this.id;
      this.id = randomUUID();
      this.prepared = undefined;
      this.preparedParams = undefined;
      this.modification = undefined;
      await this.owner.environment
        .release(previous, AbortSignal.timeout(30_000))
        .catch(() => undefined);
    }
    const fresh = this.prepared === undefined;
    this.prepared ??= this.owner.environment.prepare(
      {
        id: this.id,
        toolName: this.owner.name,
        params:
          this.modification?.originalParams ??
          (this.params as Record<string, unknown>),
        ...(this.modification
          ? {
              modification: {
                oldContent: this.modification.oldContent,
                newContent: this.modification.newContent,
              },
            }
          : {}),
        ...(this.callId === undefined ? {} : { callId: this.callId }),
      },
      AbortSignal.any([signal, this.preparationAbort.signal]),
    );
    const details = await this.prepared;
    if (fresh) {
      this.details = details;
      Object.assign(this.params, details.params);
      this.preparedParams = stableJson(this.params);
    }
  }

  override async getDefaultPermission(
    signal = this.preparationAbort.signal,
  ): Promise<PermissionDecision> {
    try {
      await this.prepare(signal);
      const permission = await this.owner.environment.permission(
        this.id,
        AbortSignal.any([signal, this.preparationAbort.signal]),
      );
      if (permission === 'deny') await this.release();
      return permission;
    } catch (error) {
      await this.release().catch(() => undefined);
      throw error;
    }
  }

  override async getConfirmationDetails(
    signal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    let details;
    try {
      await this.prepare(signal);
      details = await this.owner.environment.confirmation(this.id, signal);
    } catch (error) {
      await this.release().catch(() => undefined);
      throw error;
    }
    return {
      ...details,
      onConfirm: async (outcome, payload) => {
        const current = this.owner.currentInvocation(this.callId);
        if (current && current !== this) {
          const confirmation = await current.getConfirmationDetails(signal);
          await confirmation.onConfirm(outcome, payload);
          return;
        }
        if (outcome === ToolConfirmationOutcome.Cancel) {
          await this.release().catch(() => undefined);
          return;
        }
        await this.owner.environment.confirm(this.id, outcome, payload, signal);
        if (
          outcome === ToolConfirmationOutcome.ProceedAlways &&
          details.type === 'edit'
        ) {
          this.owner.config.setApprovalMode(ApprovalMode.AUTO_EDIT);
        }
      },
    };
  }

  async execute(
    signal: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
  ): Promise<ToolResult> {
    try {
      await this.prepare(signal);
      const effectiveCommand = (this.params as Record<string, unknown>)[
        'command'
      ];
      const result = await this.owner.environment.execute(
        this.id,
        signal,
        updateOutput,
        effectiveCommand === this.originalShellCommand
          ? undefined
          : this.originalShellCommand,
      );
      // Worker paths belong to its filesystem, never to host artifact storage.
      return {
        llmContent: result.llmContent,
        returnDisplay: result.returnDisplay,
        ...(result.outputBudgetApplied === true
          ? { outputBudgetApplied: true }
          : {}),
        ...(result.error ? { error: result.error } : {}),
        // The environment hands back what the producer declared, including an
        // explicit `null` for "unknown"; dropping it makes the scheduler infer
        // a raw size from the already-bounded body (#13652 R4-4).
        ...(result.rawOutputSize === undefined
          ? {}
          : { rawOutputSize: result.rawOutputSize }),
        ...(result.truncatedByProducer === true
          ? { truncatedByProducer: true }
          : {}),
        persistedOutputFiles: [],
        resultFilePaths: [],
      };
    } finally {
      await this.release().catch(() => undefined);
    }
  }
}

class ExecutionTool extends DeclarativeTool<object, ToolResult> {
  override readonly alwaysListsWhenToUse?: boolean;
  private readonly modifications = new Map<string, PendingModification>();
  private readonly invocations = new Map<string, ExecutionToolInvocation>();

  constructor(
    private readonly original: AnyDeclarativeTool,
    readonly environment: ExecutionEnvironment,
    readonly config: Config,
  ) {
    const properties = (
      original.parameterSchema as { properties?: object } | undefined
    )?.properties;
    let description = original.description;
    if (properties && Object.hasOwn(properties, 'record_as_artifact')) {
      description = description.replace(
        `\n\n${WRITE_FILE_ARTIFACT_DESCRIPTION}`,
        '',
      );
      description += `\n\n${ARTIFACT_REGISTRATION_UNAVAILABLE}`;
    }
    super(
      original.name,
      original.displayName,
      description,
      original.kind,
      original.parameterSchema,
      original.isOutputMarkdown,
      original.canUpdateOutput,
      original.shouldDefer,
      original.alwaysLoad,
      original.searchHint,
    );
    this.alwaysListsWhenToUse = original.alwaysListsWhenToUse;
    if (isModifiableDeclarativeTool(original)) {
      Object.defineProperty(this, 'getModifyContext', {
        value: (
          signal: AbortSignal,
          callId?: string,
        ): ModifyContext<object> => {
          if (!callId || !this.invocations.has(callId))
            throw new Error('Container edits require an active tool call.');
          const originalContext = original.getModifyContext(signal);
          const snapshots = new Map<
            string,
            Promise<{ current: string; proposed: string }>
          >();
          const content = (params: object) => {
            const key = JSON.stringify(params);
            let snapshot = snapshots.get(key);
            if (!snapshot) {
              snapshot = environment.modificationContent(
                original.name,
                params as Record<string, unknown>,
                signal,
              );
              snapshots.set(key, snapshot);
            }
            return snapshot;
          };
          return {
            getFilePath: originalContext.getFilePath,
            getCurrentContent: async (params) =>
              (await content(params)).current,
            getProposedContent: async (params) =>
              (await content(params)).proposed,
            createUpdatedParams: (oldContent, newContent, params) => {
              signal.throwIfAborted();
              if (!this.invocations.has(callId))
                throw new Error('The tool call is no longer active.');
              const updated =
                original.name === ToolNames.NOTEBOOK_EDIT
                  ? { ...params }
                  : originalContext.createUpdatedParams(
                      oldContent,
                      newContent,
                      params,
                    );
              this.modifications.set(callId, {
                oldContent,
                newContent,
                originalParams: structuredClone(params) as Record<
                  string,
                  unknown
                >,
              });
              return updated;
            },
          };
        },
      });
    }
  }

  override get schema() {
    return this.description !== this.original.description
      ? { ...this.original.schema, description: this.description }
      : this.original.schema;
  }
  override get maxOutputChars() {
    return this.original.maxOutputChars;
  }
  override get truncateKeep() {
    return this.original.truncateKeep;
  }
  override toAutoClassifierInput(params: object) {
    return this.original.toAutoClassifierInput(params);
  }

  replaceInvocation(
    callId: string,
    invocation: ExecutionToolInvocation,
  ): PendingModification | undefined {
    const modification = this.modifications.get(callId);
    this.modifications.delete(callId);
    const previous = this.invocations.get(callId);
    this.invocations.set(callId, invocation);
    if (previous && previous !== invocation)
      void previous.release().catch(() => undefined);
    return modification;
  }

  currentInvocation(callId?: string): ExecutionToolInvocation | undefined {
    return callId ? this.invocations.get(callId) : undefined;
  }

  finishInvocation(
    callId: string | undefined,
    invocation: ExecutionToolInvocation,
  ): void {
    if (callId && this.invocations.get(callId) === invocation) {
      this.invocations.delete(callId);
      this.modifications.delete(callId);
    }
  }

  override validateToolParams(params: object): string | null {
    return SchemaValidator.validate(this.schema.parametersJsonSchema, params);
  }

  build(params: object): ToolInvocation<object, ToolResult> {
    const error = this.validateToolParams(params);
    if (error) throw new Error(error);
    return new ExecutionToolInvocation(this, params);
  }
}

export function wrapExecutionTool(
  original: AnyDeclarativeTool,
  environment: ExecutionEnvironment,
  config: Config,
): AnyDeclarativeTool {
  return new ExecutionTool(original, environment, config);
}
