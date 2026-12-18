/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ApprovalMode, type Config } from '@qwen-code/qwen-code-core';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import {
  clearTurnToolsAfterProposal,
  syncTurnToolsBeforePrompt,
} from './turn-tools-sync.js';

interface HarnessOptions {
  hasAsyncTools?: boolean;
  hasChatToolsRef?: boolean;
  approvalMode?: ApprovalMode;
  toolMode?: string;
  memoryRecallMode?: 'legacy' | 'structured';
  model?: string;
}

function createHarness(options: HarnessOptions = {}) {
  let waiter: ((signal: AbortSignal) => Promise<boolean>) | undefined;
  let approvalMode = options.approvalMode ?? ApprovalMode.DEFAULT;
  let toolMode = options.toolMode ?? 'direct';
  let memoryRecallMode = options.memoryRecallMode ?? 'legacy';
  let model = options.model ?? 'qwen3-coder';
  const toolNames = new Set<string>(
    options.hasAsyncTools === false
      ? [ToolNames.ASK_USER_QUESTION]
      : [
          ToolNames.ASK_USER_QUESTION,
          ToolNames.ASK_USER_QUESTION_ASYNC,
          ToolNames.WAIT_FOR_USER_INPUT,
        ],
  );
  const unwarmedTools = new Set<string>();
  const hiddenTools = new Set<string>();
  let codeModeSession: object | undefined;
  const deferredTools: Array<{
    name: string;
    serverName?: string;
    revealed: boolean;
  }> = [];
  const mcpInstructions = new Map<string, string>();

  const toolInstances = new Map<
    string,
    { name: string; description: string; parameterSchema: { v: number } }
  >();
  for (const name of toolNames) {
    toolInstances.set(name, {
      name,
      description: `desc:${name}`,
      parameterSchema: { v: 1 },
    });
  }

  let currentToolsRef: unknown =
    options.hasChatToolsRef === false
      ? undefined
      : [{ functionDeclarations: [] }];
  let chat: { getGenerationConfig?: () => { tools?: unknown } } =
    options.hasChatToolsRef === false
      ? {}
      : {
          getGenerationConfig: () => ({ tools: currentToolsRef }),
        };

  const setTools = vi.fn(async () => {
    unwarmedTools.clear();
    if (options.hasChatToolsRef !== false) {
      currentToolsRef = [{ functionDeclarations: [...toolNames] }];
    }
  });

  const config = {
    getLlmClient: () => ({
      setTools,
      getChat: () => chat,
    }),
    getToolRegistry: () => ({
      getAllToolNames: () => [...toolNames],
      getTool: (name: string) =>
        toolNames.has(name) && !unwarmedTools.has(name)
          ? toolInstances.get(name)
          : undefined,
      isToolDeclared: (name: string) => !hiddenTools.has(name),
      getDeferredToolSummary: () =>
        deferredTools.map((d) => ({ name: d.name, serverName: d.serverName })),
      isDeferredToolRevealed: (name: string) =>
        deferredTools.some((d) => d.name === name && d.revealed),
      getMcpServerInstructions: () => mcpInstructions,
    }),
    getAsyncUserQuestionWaiter: () =>
      approvalMode === ApprovalMode.PLAN ? undefined : waiter,
    getApprovalMode: () => approvalMode,
    getToolMode: () => toolMode,
    getCodeModeSession: () => codeModeSession,
    getMemoryRecallMode: () => memoryRecallMode,
    getModel: () => model,
  } as unknown as Config;

  return {
    session: {},
    config,
    setTools,
    setWaiter: (next: typeof waiter) => {
      waiter = next;
    },
    setApprovalMode: (next: ApprovalMode) => {
      approvalMode = next;
    },
    setToolMode: (next: string) => {
      toolMode = next;
    },
    setMemoryRecallMode: (next: 'legacy' | 'structured') => {
      memoryRecallMode = next;
    },
    setModel: (next: string) => {
      model = next;
    },
    setToolHidden: (name: string, hidden: boolean) => {
      if (hidden) hiddenTools.add(name);
      else hiddenTools.delete(name);
    },
    setCodeModeSession: (active: boolean) => {
      codeModeSession = active ? {} : undefined;
    },
    addTool: (name: string, unwarmed = false) => {
      toolNames.add(name);
      toolInstances.set(name, {
        name,
        description: `desc:${name}`,
        parameterSchema: { v: 1 },
      });
      if (unwarmed) unwarmedTools.add(name);
    },
    markUnwarmed: (name: string) => {
      unwarmedTools.add(name);
    },
    replaceToolInstance: (name: string, description: string) => {
      toolInstances.set(name, {
        name,
        description,
        parameterSchema: { v: 2 },
      });
    },
    replaceToolSchemaInPlace: (name: string, version: number) => {
      const existing = toolInstances.get(name);
      if (existing) {
        existing.parameterSchema = { v: version };
      }
    },
    setDeferred: (name: string, revealed: boolean, serverName?: string) => {
      const existing = deferredTools.find((d) => d.name === name);
      if (existing) {
        existing.revealed = revealed;
      } else {
        deferredTools.push({ name, revealed, serverName });
      }
    },
    setMcpInstruction: (server: string, text: string) => {
      mcpInstructions.set(server, text);
    },
    replaceChat: () => {
      chat = {
        getGenerationConfig: () => ({ tools: currentToolsRef }),
      };
    },
    simulateExternalSetTools: () => {
      currentToolsRef = [{ functionDeclarations: ['external-refresh'] }];
    },
  };
}

describe('turn-tools-sync dirty check', () => {
  it('calls setTools on first async-question turn, skips steady-state repeats, and clears on non-async turn', async () => {
    const h = createHarness();

    // Turn 1: arms asyncUserQuestions -> must call setTools once.
    h.setWaiter(async () => true);
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(1);
    // Turn 1 finally clears waiter without eagerly calling setTools.
    h.setWaiter(undefined);

    // Turn 2 & Turn 3: same steady-state asyncUserQuestions -> skipped.
    for (let i = 0; i < 2; i++) {
      h.setWaiter(async () => true);
      await syncTurnToolsBeforePrompt(h.session, h.config, {
        revealProposal: false,
        asyncUserQuestionsArmed: true,
      });
      h.setWaiter(undefined);
    }
    expect(h.setTools).toHaveBeenCalledTimes(1);

    // Turn 4: non-async turn -> must call setTools to remove async tools.
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: false,
    });
    expect(h.setTools).toHaveBeenCalledTimes(2);

    // Turn 5: another non-async turn -> stays skipped.
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: false,
    });
    expect(h.setTools).toHaveBeenCalledTimes(2);
  });

  it('re-runs setTools whenever chat, toolsRef, registry, deferred reveal, MCP instructions, or config modes change', async () => {
    const h = createHarness();
    h.setWaiter(async () => true);
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(1);

    // 1. External setTools changed chat.generationConfig.tools ref
    h.simulateExternalSetTools();
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(2);

    // 2. Chat instance replaced (/clear / resetChat)
    h.replaceChat();
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(3);

    // 3. New unwarmed lazy factory added to toolRegistry
    h.addTool('mcp__demo__run', true);
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(4);

    // 4. Deferred tool reveal state flips
    h.setDeferred('mcp__demo__run', false, 'demo');
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(5);
    h.setDeferred('mcp__demo__run', true, 'demo');
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(6);

    // 5. MCP server instructions change
    h.setMcpInstruction('demo', 'use wisely');
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(7);

    // 6. Approval mode switches to PLAN (disables async question availability)
    h.setApprovalMode(ApprovalMode.PLAN);
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(8);

    // 7. Back to DEFAULT -> re-enables async questions
    h.setApprovalMode(ApprovalMode.DEFAULT);
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(9);

    // 8. ToolMode / MemoryRecallMode / Model changes
    h.setToolMode('code_mode');
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(10);

    h.setMemoryRecallMode('structured');
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(11);

    h.setModel('qwen3-max');
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(12);

    // 9. isToolDeclared change (e.g., media policy) & code-mode session flip
    h.setToolHidden(ToolNames.ASK_USER_QUESTION, true);
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(13);

    h.setCodeModeSession(true);
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(14);
  });

  it('always runs setTools for goal proposals and preserves dirty state if proposal cleanup fails', async () => {
    const h = createHarness();
    h.setWaiter(async () => true);

    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: true,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(1);

    h.setWaiter(undefined);
    await clearTurnToolsAfterProposal(h.session, h.config);
    expect(h.setTools).toHaveBeenCalledTimes(2);

    // Next normal async turn must re-declare async tools because proposal cleanup cleared them.
    h.setWaiter(async () => true);
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(3);

    // If proposal cleanup throws, the following non-async turn must still run setTools to clear stale declarations.
    h.setWaiter(undefined);
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: true,
      asyncUserQuestionsArmed: false,
    });
    expect(h.setTools).toHaveBeenCalledTimes(4);

    h.setWaiter(undefined);
    h.setTools.mockRejectedValueOnce(new Error('cleanup failed'));
    await expect(
      clearTurnToolsAfterProposal(h.session, h.config),
    ).rejects.toThrow('cleanup failed');
    expect(h.setTools).toHaveBeenCalledTimes(5);

    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: false,
    });
    expect(h.setTools).toHaveBeenCalledTimes(6);
  });

  it('does not cache clean state when setTools fails or when chat tools ref is unavailable', async () => {
    const failing = createHarness();
    failing.setWaiter(async () => true);
    failing.setTools.mockRejectedValueOnce(new Error('transient failure'));

    await expect(
      syncTurnToolsBeforePrompt(failing.session, failing.config, {
        revealProposal: false,
        asyncUserQuestionsArmed: true,
      }),
    ).rejects.toThrow('transient failure');

    // Retry must invoke setTools again rather than skipping.
    await syncTurnToolsBeforePrompt(failing.session, failing.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(failing.setTools).toHaveBeenCalledTimes(2);

    // Conservative fallback when mock chat lacks getGenerationConfig().tools:
    // never skips async turns and still clears on a subsequent non-async turn.
    const minimal = createHarness({ hasChatToolsRef: false });
    minimal.setWaiter(async () => true);
    await syncTurnToolsBeforePrompt(minimal.session, minimal.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    await syncTurnToolsBeforePrompt(minimal.session, minimal.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(minimal.setTools).toHaveBeenCalledTimes(2);

    minimal.setWaiter(undefined);
    await syncTurnToolsBeforePrompt(minimal.session, minimal.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: false,
    });
    expect(minimal.setTools).toHaveBeenCalledTimes(3);
  });

  it('skips setTools from the start when async tools are unavailable (PLAN or unregistered)', async () => {
    const plan = createHarness({ approvalMode: ApprovalMode.PLAN });
    plan.setWaiter(async () => true);
    await syncTurnToolsBeforePrompt(plan.session, plan.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(plan.setTools).not.toHaveBeenCalled();

    const sandbox = createHarness({ hasAsyncTools: false });
    sandbox.setWaiter(async () => true);
    await syncTurnToolsBeforePrompt(sandbox.session, sandbox.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(sandbox.setTools).not.toHaveBeenCalled();
  });

  it('re-runs setTools when a registered tool instance or schema is replaced in place under the same name', async () => {
    const h = createHarness();
    h.setWaiter(async () => true);
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(1);

    // Steady repeat skips.
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(1);

    // Replacing tool instance (e.g. MCP server reconnect with same tool name) must refresh.
    h.replaceToolInstance(ToolNames.ASK_USER_QUESTION, 'updated-instance');
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(2);

    // Replacing parameterSchema on an existing tool instance must also refresh.
    h.replaceToolSchemaInPlace(ToolNames.ASK_USER_QUESTION, 3);
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(3);
  });

  it('independently pins !asyncUserQuestionsArmed, approvalMode, unwarmed getTool, session WeakMap isolation, and month rollover', async () => {
    // 1. asyncUserQuestionsArmed: false with a waiter still installed must clear tools once.
    const h1 = createHarness();
    h1.setWaiter(async () => true);
    await syncTurnToolsBeforePrompt(h1.session, h1.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h1.setTools).toHaveBeenCalledTimes(1);

    await syncTurnToolsBeforePrompt(h1.session, h1.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: false,
    });
    expect(h1.setTools).toHaveBeenCalledTimes(2);

    // 2. Switching DEFAULT -> AUTO_EDIT while waiter remains defined must refresh.
    await syncTurnToolsBeforePrompt(h1.session, h1.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h1.setTools).toHaveBeenCalledTimes(3);

    h1.setApprovalMode(ApprovalMode.AUTO_EDIT);
    await syncTurnToolsBeforePrompt(h1.session, h1.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h1.setTools).toHaveBeenCalledTimes(4);

    // 3. Unwarming an existing tool name (same getAllToolNames list) must refresh.
    h1.markUnwarmed(ToolNames.ASK_USER_QUESTION);
    await syncTurnToolsBeforePrompt(h1.session, h1.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h1.setTools).toHaveBeenCalledTimes(5);

    // 4. Two sessions sharing the module maintain independent WeakMap states.
    const h2 = createHarness();
    h2.setWaiter(async () => true);
    await syncTurnToolsBeforePrompt(h2.session, h2.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h2.setTools).toHaveBeenCalledTimes(1);
    // Driving h2 must not invalidate h1's clean snapshot.
    await syncTurnToolsBeforePrompt(h1.session, h1.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h1.setTools).toHaveBeenCalledTimes(5);

    // 5. Crossing a calendar month boundary refreshes month-granular schemas (e.g. web_search).
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 10, 30, 23, 59, 0)); // Nov 2026
      const hm = createHarness();
      hm.setWaiter(async () => true);
      await syncTurnToolsBeforePrompt(hm.session, hm.config, {
        revealProposal: false,
        asyncUserQuestionsArmed: true,
      });
      expect(hm.setTools).toHaveBeenCalledTimes(1);

      // Same month skips.
      vi.setSystemTime(new Date(2026, 10, 30, 23, 59, 30));
      await syncTurnToolsBeforePrompt(hm.session, hm.config, {
        revealProposal: false,
        asyncUserQuestionsArmed: true,
      });
      expect(hm.setTools).toHaveBeenCalledTimes(1);

      // Rolling into Dec 2026 refreshes.
      vi.setSystemTime(new Date(2026, 11, 1, 0, 1, 0));
      await syncTurnToolsBeforePrompt(hm.session, hm.config, {
        revealProposal: false,
        asyncUserQuestionsArmed: true,
      });
      expect(hm.setTools).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }

    // 6. Dynamic schema getter changing only schema.description (without mutating
    // tool.description or parameterSchema ref) refreshes setTools immediately.
    let dynamicSchemaDesc = 'schema-desc-v1';
    const hd = createHarness();
    hd.setWaiter(async () => true);
    const dynamicTool = {
      name: ToolNames.ASK_USER_QUESTION,
      description: 'static-desc',
      parameterSchema: { v: 1 },
      get schema() {
        return {
          name: ToolNames.ASK_USER_QUESTION,
          description: dynamicSchemaDesc,
          parametersJsonSchema: this.parameterSchema,
        };
      },
    };
    const reg = hd.config.getToolRegistry();
    const origGetTool = reg.getTool;
    reg.getTool = (name: string) =>
      name === ToolNames.ASK_USER_QUESTION
        ? (dynamicTool as never)
        : origGetTool(name);
    (hd.config as { getToolRegistry: () => typeof reg }).getToolRegistry = () =>
      reg;

    await syncTurnToolsBeforePrompt(hd.session, hd.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(hd.setTools).toHaveBeenCalledTimes(1);

    // Same dynamic schema.description skips even though getter allocates a new object.
    await syncTurnToolsBeforePrompt(hd.session, hd.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(hd.setTools).toHaveBeenCalledTimes(1);

    // Changing only schema.description triggers a refresh.
    dynamicSchemaDesc = 'schema-desc-v2';
    await syncTurnToolsBeforePrompt(hd.session, hd.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(hd.setTools).toHaveBeenCalledTimes(2);
  });

  it('refreshes when only a tool description text changes in place', async () => {
    const h = createHarness();
    h.setWaiter(async () => true);
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(1);

    const tool = h.config
      .getToolRegistry()
      .getTool(ToolNames.ASK_USER_QUESTION) as { description: string };
    tool.description = 'rewritten description';

    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(2);
  });

  it('keeps the dirty marker when setTools fails so reverting the model still refreshes', async () => {
    const h = createHarness();
    h.setWaiter(async () => true);
    const originalModel = h.config.getModel();
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(1);

    h.setModel('model-b');
    h.setTools.mockRejectedValueOnce(new Error('setTools failed'));
    await expect(
      syncTurnToolsBeforePrompt(h.session, h.config, {
        revealProposal: false,
        asyncUserQuestionsArmed: true,
      }),
    ).rejects.toThrow('setTools failed');
    expect(h.setTools).toHaveBeenCalledTimes(2);

    // Reverting to the original model must NOT be treated as a clean snapshot hit.
    h.setModel(originalModel);
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(3);
  });

  it('drops cached state after a turn with no snapshot so the next non-async turn stays skipped', async () => {
    const h = createHarness();
    h.setWaiter(async () => true);
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: true,
    });
    expect(h.setTools).toHaveBeenCalledTimes(1);

    // Non-async turn whose chat exposes no tools ref -> no clean snapshot.
    h.setWaiter(undefined);
    const chat = h.config.getLlmClient().getChat() as {
      getGenerationConfig: () => unknown;
    };
    const originalGetGenerationConfig = chat.getGenerationConfig;
    chat.getGenerationConfig = () => ({});
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: false,
    });
    expect(h.setTools).toHaveBeenCalledTimes(2);

    chat.getGenerationConfig = originalGetGenerationConfig;
    await syncTurnToolsBeforePrompt(h.session, h.config, {
      revealProposal: false,
      asyncUserQuestionsArmed: false,
    });
    expect(h.setTools).toHaveBeenCalledTimes(2);
  });

  it('still syncs when a tool schema getter throws', async () => {
    const h = createHarness();
    h.setWaiter(async () => true);
    const reg = h.config.getToolRegistry();
    const originalGetTool = reg.getTool;
    reg.getTool = (name: string) => {
      if (name !== ToolNames.ASK_USER_QUESTION) return originalGetTool(name);
      return {
        name,
        description: 'static',
        parameterSchema: { v: 1 },
        get schema(): never {
          throw new Error('schema unavailable');
        },
      } as never;
    };
    (h.config as { getToolRegistry: () => typeof reg }).getToolRegistry = () =>
      reg;

    await expect(
      syncTurnToolsBeforePrompt(h.session, h.config, {
        revealProposal: false,
        asyncUserQuestionsArmed: true,
      }),
    ).resolves.toBeUndefined();
    expect(h.setTools).toHaveBeenCalledTimes(1);
  });
});
