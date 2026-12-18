/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';

interface RegistrySnapshot {
  readonly fingerprint: string;
  readonly toolRefs: readonly unknown[];
  readonly toolParameterSchemaRefs: readonly unknown[];
}

interface CleanTurnToolsSnapshot {
  readonly dirty: false;
  readonly chat: object;
  readonly toolsRef: unknown;
  readonly asyncUserQuestionsDeclared: boolean;
  readonly approvalMode: unknown;
  readonly toolMode: unknown;
  readonly codeModeSessionActive: boolean;
  readonly memoryRecallMode: unknown;
  readonly model: unknown;
  readonly registry: RegistrySnapshot;
}

interface DirtyTurnToolsSnapshot {
  readonly dirty: true;
  readonly asyncUserQuestionsDeclared: boolean;
}

type TurnToolsSyncState = CleanTurnToolsSnapshot | DirtyTurnToolsSnapshot;

const turnToolsSyncStates = new WeakMap<object, TurnToolsSyncState>();

function computeRegistrySnapshot(config: Config): RegistrySnapshot | undefined {
  const toolRegistry = config.getToolRegistry?.();
  if (
    !toolRegistry ||
    typeof toolRegistry.getAllToolNames !== 'function' ||
    typeof toolRegistry.getTool !== 'function'
  ) {
    return undefined;
  }

  const allNames = toolRegistry.getAllToolNames();
  const hasIsToolDeclared = typeof toolRegistry.isToolDeclared === 'function';
  const toolEntries: string[] = [];
  const toolRefs: unknown[] = [];
  const toolParameterSchemaRefs: unknown[] = [];
  for (const name of allNames) {
    // Unwarmed lazy factory requires `setTools()` -> `warmAll()`.
    const tool = toolRegistry.getTool(name);
    if (tool === undefined) {
      return undefined;
    }
    const declared = hasIsToolDeclared
      ? toolRegistry.isToolDeclared(name)
      : true;
    const toolObj =
      typeof tool === 'object' && tool !== null
        ? (tool as {
            description?: unknown;
            parameterSchema?: unknown;
            schema?: { description?: unknown };
          })
        : undefined;
    const description =
      typeof toolObj?.description === 'string' ? toolObj.description : '';
    let schemaDescription = '';
    try {
      const candidate = toolObj?.schema?.description;
      if (typeof candidate === 'string') {
        schemaDescription = candidate;
      }
    } catch {
      schemaDescription = '\x00schema-error';
    }
    toolEntries.push(
      `${name}:${declared ? '1' : '0'}:${description.length}:${description}:${schemaDescription.length}:${schemaDescription}`,
    );
    toolRefs.push(tool);
    toolParameterSchemaRefs.push(toolObj?.parameterSchema);
  }

  const deferredParts: string[] = [];
  if (typeof toolRegistry.getDeferredToolSummary === 'function') {
    for (const item of toolRegistry.getDeferredToolSummary()) {
      const revealed =
        typeof toolRegistry.isDeferredToolRevealed === 'function'
          ? toolRegistry.isDeferredToolRevealed(item.name)
          : false;
      deferredParts.push(
        `${item.name}:${item.serverName ?? ''}:${revealed ? '1' : '0'}`,
      );
    }
  }

  const mcpInstructionParts: string[] = [];
  if (typeof toolRegistry.getMcpServerInstructions === 'function') {
    for (const [serverName, text] of toolRegistry.getMcpServerInstructions()) {
      mcpInstructionParts.push(`${serverName}:${text}`);
    }
  }

  const now = new Date();
  const monthKey = `${now.getFullYear()}-${now.getMonth()}`;

  return {
    fingerprint: [
      monthKey,
      toolEntries.join('\0'),
      deferredParts.join('\0'),
      mcpInstructionParts.join('\0'),
    ].join('\x01'),
    toolRefs,
    toolParameterSchemaRefs,
  };
}

function captureCleanSnapshot(
  config: Config,
  asyncUserQuestionsDeclared: boolean,
): CleanTurnToolsSnapshot | undefined {
  const llmClient = config.getLlmClient?.();
  const chat =
    typeof llmClient?.getChat === 'function' ? llmClient.getChat() : undefined;
  if (!chat || typeof chat !== 'object') {
    return undefined;
  }
  const toolsRef =
    typeof chat.getGenerationConfig === 'function'
      ? chat.getGenerationConfig()?.tools
      : undefined;
  if (toolsRef === undefined) {
    return undefined;
  }
  const registry = computeRegistrySnapshot(config);
  if (registry === undefined) {
    return undefined;
  }
  return {
    dirty: false,
    chat,
    toolsRef,
    asyncUserQuestionsDeclared,
    approvalMode: config.getApprovalMode?.(),
    toolMode: config.getToolMode?.(),
    codeModeSessionActive: Boolean(config.getCodeModeSession?.()),
    memoryRecallMode: config.getMemoryRecallMode?.(),
    model: config.getModel?.(),
    registry,
  };
}

function sameRefList(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function snapshotsMatch(
  prev: CleanTurnToolsSnapshot,
  next: CleanTurnToolsSnapshot,
): boolean {
  return (
    prev.chat === next.chat &&
    prev.toolsRef === next.toolsRef &&
    prev.asyncUserQuestionsDeclared === next.asyncUserQuestionsDeclared &&
    prev.approvalMode === next.approvalMode &&
    prev.toolMode === next.toolMode &&
    prev.codeModeSessionActive === next.codeModeSessionActive &&
    prev.memoryRecallMode === next.memoryRecallMode &&
    prev.model === next.model &&
    prev.registry.fingerprint === next.registry.fingerprint &&
    sameRefList(prev.registry.toolRefs, next.registry.toolRefs) &&
    sameRefList(
      prev.registry.toolParameterSchemaRefs,
      next.registry.toolParameterSchemaRefs,
    )
  );
}

function isAsyncUserQuestionDeclarationActive(
  config: Config,
  asyncUserQuestionsArmed: boolean,
): boolean {
  if (!asyncUserQuestionsArmed) {
    return false;
  }
  const toolRegistry = config.getToolRegistry?.();
  if (typeof toolRegistry?.getAllToolNames === 'function') {
    const names = toolRegistry.getAllToolNames();
    const hasAsyncTool = names.some(
      (name) =>
        name === ToolNames.ASK_USER_QUESTION_ASYNC ||
        name === ToolNames.WAIT_FOR_USER_INPUT,
    );
    if (!hasAsyncTool) {
      return false;
    }
  }
  if (typeof config.getAsyncUserQuestionWaiter === 'function') {
    return config.getAsyncUserQuestionWaiter() !== undefined;
  }
  return true;
}

/**
 * Synchronizes turn-scoped tool declarations before starting a prompt while
 * skipping redundant `LlmClient.setTools()` calls when consecutive turns carry
 * the same effective async-user-question availability and nothing affecting
 * tool declarations has changed.
 */
export async function syncTurnToolsBeforePrompt(
  session: object,
  config: Config,
  options: {
    revealProposal: boolean;
    asyncUserQuestionsArmed: boolean;
  },
): Promise<void> {
  const asyncEffective = isAsyncUserQuestionDeclarationActive(
    config,
    options.asyncUserQuestionsArmed,
  );
  const prev = turnToolsSyncStates.get(session);

  if (
    !options.revealProposal &&
    !asyncEffective &&
    !prev?.asyncUserQuestionsDeclared
  ) {
    return;
  }

  if (
    !options.revealProposal &&
    prev &&
    !prev.dirty &&
    prev.asyncUserQuestionsDeclared === asyncEffective
  ) {
    const current = captureCleanSnapshot(config, asyncEffective);
    if (current && snapshotsMatch(prev, current)) {
      return;
    }
  }

  // Mark dirty before awaiting so a failed `setTools()` never leaves a stale
  // clean snapshot behind and a subsequent non-async turn still clears tools.
  // Reaching this point guarantees at least one of revealProposal,
  // prev?.asyncUserQuestionsDeclared, or asyncEffective is true.
  turnToolsSyncStates.set(session, {
    dirty: true,
    asyncUserQuestionsDeclared: true,
  });

  await config.getLlmClient().setTools();

  if (options.revealProposal) {
    // Keep dirty until `clearTurnToolsAfterProposal` succeeds in `finally`,
    // so a failed cleanup still forces the next turn to refresh declarations.
    return;
  }

  const after = captureCleanSnapshot(config, asyncEffective);
  if (after) {
    turnToolsSyncStates.set(session, after);
  } else if (asyncEffective) {
    turnToolsSyncStates.set(session, {
      dirty: true,
      asyncUserQuestionsDeclared: true,
    });
  } else {
    turnToolsSyncStates.delete(session);
  }
}

/**
 * Clears cached turn-tool state and refreshes declarations after a goal
 * proposal turn unreveals `propose_goal` (and clears the waiter).
 */
export async function clearTurnToolsAfterProposal(
  session: object,
  config: Config,
): Promise<void> {
  turnToolsSyncStates.set(session, {
    dirty: true,
    asyncUserQuestionsDeclared: true,
  });
  await config.getLlmClient().setTools();
  turnToolsSyncStates.delete(session);
}
