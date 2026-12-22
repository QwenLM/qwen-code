/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import type { Config } from '../index.js';
import type { AnyToolInvocation } from '../index.js';
import { ApprovalMode, ToolNames } from '../index.js';
import type { MessageBus } from '../confirmation-bus/message-bus.js';
import { MessageBusType } from '../confirmation-bus/types.js';
import { portableGrant } from '../extension/agent-plugins-v1/hook-protocol.js';
import * as classifier from '../permissions/classifier.js';
import { makeFakeConfig } from '../test-utils/config.js';
import {
  MOCK_TOOL_GET_CONFIRMATION_DETAILS,
  MOCK_TOOL_GET_DEFAULT_PERMISSION,
  MockTool,
} from '../test-utils/mock-tool.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { Kind, type ToolCallConfirmationDetails } from '../tools/tools.js';
import {
  CoreToolScheduler,
  type CompletedToolCall,
} from './coreToolScheduler.js';

import {
  createSessionPermissionManager,
  evaluatePermissionFlow,
  getEffectivePermissionForConfirmation,
  getToolApprovalMode,
  recordSandboxShellSelection,
  needsConfirmation,
  isPlanModeBlocked,
  isAutoEditApproved,
} from './permissionFlow.js';
import { AskUserQuestionTool } from '../tools/askUserQuestion.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import { ShellToolInvocation } from '../tools/shell.js';
import { applySkillAllowedTools } from '../tools/skill-utils.js';

// The comment fast path is Bash-only, so pin the shell type the way
// `permission-manager.test.ts` does rather than depending on the host OS.
const shellTypeMock = vi.hoisted(() => ({ value: 'bash' as const }));
vi.mock('../utils/shell-utils.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/shell-utils.js')>();
  return {
    ...actual,
    getShellConfiguration: () => ({
      ...actual.getShellConfiguration(),
      shell: shellTypeMock.value,
    }),
  };
});

const mockConfig = (overrides: Partial<Config> = {}): Config =>
  ({
    getPermissionManager: vi.fn().mockReturnValue(null),
    getTargetDir: vi.fn().mockReturnValue('/test'),
    getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
    ...overrides,
  }) as unknown as Config;

describe('getToolApprovalMode', () => {
  it.each([
    ApprovalMode.YOLO,
    ApprovalMode.AUTO,
    ApprovalMode.DEFAULT,
    ApprovalMode.AUTO_EDIT,
  ])('keeps %s for Shell and Monitor while Plan remains active', (selected) => {
    const config = mockConfig({
      getApprovalMode: () => ApprovalMode.PLAN,
      getPrePlanMode: () => selected,
      getPlanExecutionMode: () => undefined,
    });
    expect(getToolApprovalMode(config, ToolNames.SHELL)).toBe(selected);
    expect(getToolApprovalMode(config, ToolNames.MONITOR)).toBe(selected);
    for (const name of [
      ToolNames.EDIT,
      ToolNames.EXIT_PLAN_MODE,
      ToolNames.ASK_USER_QUESTION,
    ]) {
      expect(getToolApprovalMode(config, name)).toBe(ApprovalMode.PLAN);
    }
    expect(config.getApprovalMode()).toBe(ApprovalMode.PLAN);
  });

  it('uses the execution policy changed while Plan stays active', () => {
    let selected = ApprovalMode.YOLO;
    const config = mockConfig({
      getApprovalMode: () => ApprovalMode.PLAN,
      getPrePlanMode: () => ApprovalMode.DEFAULT,
      getPlanExecutionMode: () => selected,
    });
    expect(getToolApprovalMode(config, ToolNames.SHELL)).toBe(
      ApprovalMode.YOLO,
    );
    selected = ApprovalMode.AUTO;
    expect(getToolApprovalMode(config, ToolNames.SHELL)).toBe(
      ApprovalMode.AUTO,
    );
  });
});

const mockInvocation = (
  overrides: Partial<AnyToolInvocation> = {},
): AnyToolInvocation =>
  ({
    getDefaultPermission: vi.fn().mockResolvedValue('ask'),
    getConfirmationDetails: vi.fn().mockResolvedValue({
      type: 'exec',
      title: 'Test',
      command: 'echo hello',
    }),
    params: {},
    ...overrides,
  }) as unknown as AnyToolInvocation;

// A permission-manager stub with relevant rules that evaluates to `verdict`;
// it has `findMatchingDenyRule` only when `denyRule` is given.
const mockPm = (verdict: string, denyRule?: string, askRule = false) => ({
  hasRelevantRules: vi.fn().mockReturnValue(true),
  evaluate: vi.fn().mockResolvedValue(verdict),
  ...(denyRule !== undefined
    ? { findMatchingDenyRule: vi.fn().mockReturnValue(denyRule) }
    : {}),
  hasMatchingAskRule: vi.fn().mockReturnValue(askRule),
});

// evaluatePermissionFlow under a config whose permission manager is `pm`.
const flowWithPm = (
  pm: unknown,
  toolName: string,
  params: Record<string, unknown>,
  invocation = mockInvocation(),
) =>
  evaluatePermissionFlow(
    mockConfig({ getPermissionManager: vi.fn().mockReturnValue(pm) }),
    invocation,
    toolName,
    params,
  );

const mockConfirmationDetails = (type: string): ToolCallConfirmationDetails =>
  ({ type }) as unknown as ToolCallConfirmationDetails;

describe('evaluatePermissionFlow', () => {
  it('passes caller cancellation to intrinsic permission evaluation', async () => {
    const invocation = mockInvocation();
    const controller = new AbortController();
    await evaluatePermissionFlow(
      mockConfig(),
      invocation,
      'Read',
      {},
      controller.signal,
    );
    expect(invocation.getDefaultPermission).toHaveBeenCalledWith(
      controller.signal,
    );
  });

  it('should return deny result with correct message when defaultPermission is deny', async () => {
    const invocation = mockInvocation({
      getDefaultPermission: vi.fn().mockResolvedValue('deny'),
    });

    const result = await evaluatePermissionFlow(
      mockConfig(),
      invocation,
      'shell',
      { command: 'rm -rf /' },
    );

    expect(result.finalPermission).toBe('deny');
    expect(result.denyMessage).toContain("tool's default permission is 'deny'");
    expect(result.pmCtx).toBeDefined();
  });

  it('should return deny result with PM rule info when PM denies', async () => {
    const result = await flowWithPm(mockPm('deny', 'deny rm -rf *'), 'shell', {
      command: 'rm -rf /',
    });

    expect(result.finalPermission).toBe('deny');
    expect(result.denyMessage).toContain('denied by permission rules');
    expect(result.denyMessage).toContain('Matching deny rule');
  });

  it('frames a specifier-scoped deny as invocation-scoped, not tool-scoped', async () => {
    const result = await flowWithPm(
      mockPm('deny', 'Bash(npm view *)'),
      'shell',
      { command: 'npm view foo' },
    );

    expect(result.finalPermission).toBe('deny');
    // The message must read as "this call was blocked", not "the tool is gone"
    // (issue #11405), and must reassure the model the tool is still usable.
    expect(result.denyMessage).toContain('invocation was denied');
    expect(result.denyMessage).toContain('Bash(npm view *)');
    expect(result.denyMessage).toContain(
      'Other uses of this tool are still permitted',
    );
  });

  it('does not reassure for tool-wide catch-all deny rules (#11405)', async () => {
    for (const raw of ['Bash(*)', 'Read(//**)', 'WebFetch(*)']) {
      const result = await flowWithPm(mockPm('deny', raw), 'shell', {
        command: 'echo hello',
      });

      // The rule is still cited …
      expect(result.denyMessage).toContain(`Matching deny rule: "${raw}"`);
      // … but a fully-blocked tool must not be told it can try other uses.
      expect(result.denyMessage).not.toContain(
        'Other uses of this tool are still permitted',
      );
    }
  });

  it('should return ask permission when PM has no relevant rules', async () => {
    const pm = { hasRelevantRules: vi.fn().mockReturnValue(false) };

    const result = await flowWithPm(pm, 'shell', { command: 'echo hello' });

    expect(result.finalPermission).toBe('ask');
    expect(result.denyMessage).toBeUndefined();
  });

  it('should set pmForcedAsk when PM has matching ask rule', async () => {
    const result = await flowWithPm(mockPm('ask', undefined, true), 'shell', {
      command: 'echo hello',
    });

    expect(result.finalPermission).toBe('ask');
    expect(result.pmForcedAsk).toBe(true);
  });

  it('passes invocation permission aliases to the permission manager', async () => {
    const legacyName = 'mcp__server__legacy_name';
    const pm = mockPm('allow');

    await flowWithPm(
      pm,
      'mcp__server__provider_safe_name',
      {},
      mockInvocation({ permissionAliases: [legacyName] }),
    );

    expect(pm.hasRelevantRules).toHaveBeenCalledWith(
      expect.objectContaining({ toolAliases: [legacyName] }),
    );
  });

  // A rule pinned to a derived value (the Workflow tool's script digest) must
  // be checked against the value the invocation computed, never a same-named
  // parameter the model supplied.
  it('matches rules against the parameters the invocation derives', async () => {
    const pm = mockPm('allow');
    const order: string[] = [];
    const modelParams = { name: 'audit', sha256: 'model-chosen' };
    const invocation = mockInvocation({
      params: modelParams,
      getDefaultPermission: vi.fn(async () => {
        order.push('default');
        return 'ask' as const;
      }),
      getPermissionMatchParams: vi.fn(() => {
        order.push('match');
        return { name: 'audit', sha256: 'derived' };
      }),
    });

    await flowWithPm(pm, ToolNames.WORKFLOW, modelParams, invocation);

    // Derived after the L3 check, which is where the value is computed.
    expect(order).toEqual(['default', 'match']);
    expect(pm.evaluate).toHaveBeenCalledWith(
      expect.objectContaining({
        toolParams: { name: 'audit', sha256: 'derived' },
      }),
    );
  });

  it('forces interaction even when PM allows the tool', async () => {
    const result = await flowWithPm(
      mockPm('allow'),
      ToolNames.EXIT_PLAN_MODE,
      { plan: 'Plan' },
      mockInvocation({
        requiresUserInteraction: vi.fn().mockReturnValue(true),
      }),
    );

    expect(result.finalPermission).toBe('ask');
    expect(result.requiresUserInteraction).toBe(true);
  });

  it('preserves an intrinsic deny for an interaction-required tool', async () => {
    const invocation = mockInvocation({
      getDefaultPermission: vi.fn().mockResolvedValue('deny'),
      requiresUserInteraction: vi.fn().mockReturnValue(true),
    });

    const result = await evaluatePermissionFlow(
      mockConfig(),
      invocation,
      ToolNames.EXIT_PLAN_MODE,
      { plan: 'Plan' },
    );

    expect(result.finalPermission).toBe('deny');
  });

  it('preserves a permission-rule deny for an interaction-required tool', async () => {
    const result = await flowWithPm(
      mockPm('deny', 'deny exit_plan_mode'),
      ToolNames.EXIT_PLAN_MODE,
      { plan: 'Plan' },
      mockInvocation({
        requiresUserInteraction: vi.fn().mockReturnValue(true),
      }),
    );

    expect(result.finalPermission).toBe('deny');
    expect(result.denyMessage).toContain('denied by permission rules');
  });

  // The deny-only criterion in docs/design/safe-bash-comment-splitting.md is
  // pinned one layer below where production decides it: `evaluatePermissionRules`
  // calls `pm.evaluate()` only when `pm.hasRelevantRules()` is true, and the
  // comment fast path makes that false for a comment-bearing command, so the
  // shipped verdict is L3's `ShellToolInvocation.getDefaultPermission()`. It
  // gates substitution on the raw command but classifies
  // `stripShellWrapper(command)`, which for a wrapper shape discards the comment
  // too: `bash -c "ls" # ; rm -rf /tmp/x` strips to `ls`, read-only, so L3
  // returns `allow` where the merge base returned `deny` citing `Bash(rm *)`.
  // Not a bypass (Bash never executes the post-`#` text), but this layer
  // decides and `pm.evaluate` structurally cannot observe it. Reverting
  // `splitCommandForRules` to `splitCompoundCommand` restores `deny` and reds
  // this test.
  it('collapses a wrapper-shaped commented command to the L3 read-only allow under a deny rule', async () => {
    const command = 'bash -c "ls" # ; rm -rf /tmp/x';
    const pm = new PermissionManager({
      getPermissionsAllow: () => undefined,
      getPermissionsAsk: () => undefined,
      getPermissionsDeny: () => ['Bash(rm *)'],
    });
    pm.initialize();

    // What the design doc's criterion describes, and all this layer can see.
    expect(await pm.evaluate({ toolName: ToolNames.SHELL, command })).toBe(
      'ask',
    );

    const config = mockConfig({
      getPermissionManager: vi.fn().mockReturnValue(pm),
    });
    const result = await evaluatePermissionFlow(
      config,
      new ShellToolInvocation(config, { command, is_background: false }),
      ToolNames.SHELL,
      { command },
    );

    expect(result.defaultPermission).toBe('allow');
    expect(result.finalPermission).toBe('allow');
  });
});

describe('evaluatePermissionFlow with ask_user_question', () => {
  const questions = [
    {
      question: 'Which check defines success?',
      header: 'Check',
      options: [
        { label: 'npm test', description: 'exit code 0' },
        { label: 'npm run lint', description: 'no warnings' },
      ],
      multiSelect: false,
    },
  ];

  const askConfig = (interactive: boolean) =>
    ({
      isInteractive: vi.fn().mockReturnValue(interactive),
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getTargetDir: vi.fn().mockReturnValue('/test'),
      getExperimentalZedIntegration: vi.fn().mockReturnValue(false),
      getInputFormat: vi.fn().mockReturnValue(undefined),
    }) as unknown as Config;

  const newPm = (deny: string[]) => {
    const pm = new PermissionManager({
      getPermissionsAllow: () => [],
      getPermissionsAsk: () => [],
      getPermissionsDeny: () => [...deny],
      getApprovalMode: () => ApprovalMode.DEFAULT,
    });
    pm.initialize();
    return pm;
  };

  const pmWithSkillGrant = () => {
    const pm = newPm([]);
    // Exactly what loading a skill whose SKILL.md lists
    // `allowedTools: [ask_user_question]` does to the session.
    applySkillAllowedTools(pm, [ToolNames.ASK_USER_QUESTION]);
    return pm;
  };

  // Runs the flow for a built ask_user_question invocation under `pm`.
  const flowForAsk = (interactive: boolean, pm: PermissionManager) => {
    const config = askConfig(interactive);
    const invocation = new AskUserQuestionTool(config).build({ questions });
    return evaluatePermissionFlow(
      { ...config, getPermissionManager: () => pm } as unknown as Config,
      invocation,
      ToolNames.ASK_USER_QUESTION,
      { questions },
    );
  };

  it("keeps the dialog when a skill's allowedTools grant would otherwise allow the tool", async () => {
    const pm = pmWithSkillGrant();
    const result = await flowForAsk(true, pm);

    // The grant did override the 'ask' default at L4 …
    expect(result.defaultPermission).toBe('ask');
    expect(await pm.evaluate(result.pmCtx)).toBe('allow');
    // … but the invocation still reaches the user, in every approval mode.
    expect(result.requiresUserInteraction).toBe(true);
    expect(result.finalPermission).toBe('ask');
    expect(
      needsConfirmation(
        result.finalPermission,
        ApprovalMode.YOLO,
        ToolNames.ASK_USER_QUESTION,
        result.requiresUserInteraction,
      ),
    ).toBe(true);
  });

  it('still lets headless runs skip the tool, where nothing can prompt', async () => {
    const result = await flowForAsk(false, pmWithSkillGrant());

    expect(result.requiresUserInteraction).toBe(false);
    expect(result.finalPermission).toBe('allow');
  });

  it('preserves an explicit deny rule for ask_user_question', async () => {
    const pm = newPm([ToolNames.ASK_USER_QUESTION]);
    const result = await flowForAsk(true, pm);

    expect(result.finalPermission).toBe('deny');
  });
});

describe('needsConfirmation', () => {
  it('should return false for YOLO mode non-ask_user_question tools', () => {
    expect(needsConfirmation('ask', ApprovalMode.YOLO, 'shell')).toBe(false);
    expect(needsConfirmation('default', ApprovalMode.YOLO, 'read_file')).toBe(
      false,
    );
  });

  it('should return true for ask_user_question in YOLO mode', () => {
    expect(
      needsConfirmation('ask', ApprovalMode.YOLO, ToolNames.ASK_USER_QUESTION),
    ).toBe(true);
  });

  it('requires confirmation in YOLO when the invocation requires interaction', () => {
    expect(needsConfirmation('ask', ApprovalMode.YOLO, 'shell', true)).toBe(
      true,
    );
  });

  it('never requests confirmation for a hard deny', () => {
    expect(needsConfirmation('deny', ApprovalMode.YOLO, 'shell', true)).toBe(
      false,
    );
  });

  it('should return true when finalPermission is ask or default', () => {
    expect(needsConfirmation('ask', ApprovalMode.DEFAULT, 'shell')).toBe(true);
    expect(needsConfirmation('default', ApprovalMode.DEFAULT, 'shell')).toBe(
      true,
    );
  });

  it('should return false when finalPermission is allow or deny', () => {
    expect(needsConfirmation('allow', ApprovalMode.DEFAULT, 'shell')).toBe(
      false,
    );
    expect(needsConfirmation('deny', ApprovalMode.DEFAULT, 'shell')).toBe(
      false,
    );
  });
});

describe('getEffectivePermissionForConfirmation', () => {
  it('forces protected allow-rule fallback through manual confirmation', () => {
    expect(getEffectivePermissionForConfirmation('allow', true)).toBe('ask');
  });

  it('preserves ordinary permission decisions', () => {
    expect(getEffectivePermissionForConfirmation('allow', false)).toBe('allow');
    expect(getEffectivePermissionForConfirmation('ask', true)).toBe('ask');
    expect(getEffectivePermissionForConfirmation('default', true)).toBe(
      'default',
    );
    expect(getEffectivePermissionForConfirmation('deny', true)).toBe('deny');
  });
});

describe('isPlanModeBlocked', () => {
  // isPlanModeBlocked(planMode, exitPlanTool, askUserTool, details(type), enterPlanTool).
  const blocked = (
    planMode: boolean,
    exitPlan: boolean,
    askUser: boolean,
    type: string,
    enterPlan?: boolean,
  ) =>
    isPlanModeBlocked(
      planMode,
      exitPlan,
      askUser,
      mockConfirmationDetails(type),
      enterPlan,
    );

  it('should block non-info tools in plan mode', () => {
    expect(blocked(true, false, false, 'exec')).toBe(true);

    expect(blocked(true, false, false, 'edit')).toBe(true);
  });

  it('should not block info-type tools in plan mode', () => {
    expect(blocked(true, false, false, 'info')).toBe(false);
  });

  it('should not block exit_plan_mode tool', () => {
    expect(blocked(true, true, false, 'exec')).toBe(false);
  });

  it('should not block ask_user_question tool', () => {
    expect(blocked(true, false, true, 'exec')).toBe(false);
  });

  it('should not block enter_plan_mode tool', () => {
    expect(blocked(true, false, false, 'exec', true)).toBe(false);
  });

  it('should not block when not in plan mode', () => {
    expect(blocked(false, false, false, 'exec')).toBe(false);
  });
});

describe('isAutoEditApproved', () => {
  const approved = (mode: ApprovalMode, type: string) =>
    isAutoEditApproved(mode, mockConfirmationDetails(type));

  it('should auto-approve edit-type tools in AUTO_EDIT mode', () => {
    expect(approved(ApprovalMode.AUTO_EDIT, 'edit')).toBe(true);
  });

  it('should auto-approve info-type tools in AUTO_EDIT mode', () => {
    expect(approved(ApprovalMode.AUTO_EDIT, 'info')).toBe(true);
  });

  it('should not auto-approve exec-type tools in AUTO_EDIT mode', () => {
    expect(approved(ApprovalMode.AUTO_EDIT, 'exec')).toBe(false);
  });

  it('should not auto-approve in non-AUTO_EDIT mode', () => {
    expect(approved(ApprovalMode.DEFAULT, 'edit')).toBe(false);
  });
});

describe('tools that run only when allowed outright', () => {
  const invocation = (permission: string) =>
    ({
      getDefaultPermission: async () => permission,
    }) as unknown as AnyToolInvocation;
  const run = (mode: ApprovalMode, permission: string, toolName: string) =>
    evaluatePermissionFlow(
      mockConfig({
        getApprovalMode: () => mode,
        permissionsAllowOnly: [ToolNames.EDIT],
      }),
      invocation(permission),
      toolName,
      { file_path: '/test/a.ts' },
    );

  // The session's own mode is not enough: a subagent can run in auto-edit
  // or yolo under a default-mode session.
  it.each(Object.values(ApprovalMode))(
    'refuses a call that would ask in %s',
    async (mode) => {
      const flow = await run(mode, 'ask', ToolNames.EDIT);
      expect(flow.finalPermission).toBe('deny');
      expect(flow.denyMessage).toContain('was not run');
    },
  );

  it('keeps a call the tool itself allows', async () => {
    const flow = await run(ApprovalMode.DEFAULT, 'allow', ToolNames.EDIT);
    expect(flow.finalPermission).toBe('allow');
  });

  it('leaves other tools alone', async () => {
    const flow = await run(ApprovalMode.DEFAULT, 'ask', ToolNames.WEB_FETCH);
    expect(flow.finalPermission).toBe('ask');
  });
});

describe('unattended shell permissions', () => {
  const restricted = [
    ToolNames.SHELL,
    ToolNames.EDIT,
    ToolNames.NOTEBOOK_EDIT,
    ToolNames.WRITE_FILE,
  ];
  afterEach(() => vi.restoreAllMocks());

  function session(
    allow: string[],
    allowOnly = restricted,
    options: {
      coreTools?: string[];
      ask?: string[];
      deny?: string[];
      mode?: ApprovalMode;
      hooks?: boolean;
      sandbox?: boolean;
    } = {},
  ) {
    const { coreTools, ask, deny, mode, hooks } = options;
    const config = makeFakeConfig({
      cwd: '/tmp',
      targetDir: '/tmp',
      interactive: false,
      chatRecording: false,
      usageStatisticsEnabled: false,
      approvalMode: mode ?? ApprovalMode.DEFAULT,
      coreTools,
      permissions: { allow, ask, deny, allowOnly },
      disableAllHooks: !hooks,
    });
    if (options.sandbox) {
      vi.spyOn(config, 'getShellExecutionSandbox').mockReturnValue({
        workspace: '/tmp',
        installation: '/app',
        state: '/state',
        filesystem: 'read-only',
        network: 'closed',
      });
      vi.spyOn(config, 'getCoreTools').mockReturnValue([ToolNames.SHELL]);
      recordSandboxShellSelection(config, coreTools ?? []);
    }
    const pm = createSessionPermissionManager(config);
    pm.initialize();
    vi.spyOn(config, 'getPermissionManager').mockReturnValue(pm);
    return { config, pm };
  }

  async function scheduleShell(
    command: string,
    options: {
      allow?: string[];
      coreTools?: string[];
      ask?: string[];
      deny?: string[];
      block?: boolean;
      portable?: boolean;
      interaction?: boolean;
      sandbox?: boolean;
    },
  ) {
    const { allow, block, portable, interaction, ...rules } = options;
    const { config } = session(allow ?? [], restricted, {
      ...rules,
      mode: portable === undefined ? ApprovalMode.AUTO : ApprovalMode.DEFAULT,
      hooks: portable !== undefined,
    });
    const classify = vi.spyOn(classifier, 'classifyAction').mockResolvedValue({
      shouldBlock: block ?? false,
      reason: 'mock decision',
      model: 'mock',
      stage: 'fast',
      durationMs: 1,
    });
    config.getLlmClient = () =>
      ({ getHistoryTail: () => [] }) as unknown as ReturnType<
        Config['getLlmClient']
      >;
    if (portable !== undefined) {
      config.setMessageBus({
        request: async ({ eventName }: { eventName: string }) => ({
          type: MessageBusType.HOOK_EXECUTION_RESPONSE,
          correlationId: eventName,
          success: true,
          output:
            eventName === 'PreToolUse' && portable
              ? { hookSpecificOutput: { [portableGrant]: true } }
              : {},
        }),
      } as unknown as MessageBus);
    }
    const execute = vi.fn(async () => ({
      llmContent: 'ok',
      returnDisplay: 'ok',
    }));
    const registry = new ToolRegistry(config);
    registry.registerTool(
      new MockTool({
        name: ToolNames.SHELL,
        kind: Kind.Execute,
        getDefaultPermission: MOCK_TOOL_GET_DEFAULT_PERMISSION,
        getConfirmationDetails: MOCK_TOOL_GET_CONFIRMATION_DETAILS,
        requiresUserInteraction: () => interaction ?? false,
        execute,
      }),
    );
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
    const completed = vi.fn<(calls: CompletedToolCall[]) => Promise<void>>();
    const scheduler = new CoreToolScheduler({
      config,
      onAllToolCallsComplete: completed,
      getPreferredEditor: () => undefined,
      onEditorClose: vi.fn(),
    });
    await scheduler.schedule(
      {
        callId: 'shell',
        name: ToolNames.SHELL,
        args: { command },
        isClientInitiated: false,
        prompt_id: 'headless',
      },
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
    return { classify, execute, status: completed.mock.calls[0][0][0].status };
  }

  it.each([
    { command: 'node -p 42', allow: ['Shell'] },
    { command: 'node -p 42', allow: ['Shell(node *)'] },
    { command: 'npm run x', allow: ['Shell(npm run *)'] },
    { command: 'node -p 42', coreTools: [ToolNames.SHELL] },
  ])('lets Auto review %j', async ({ command, ...options }) => {
    const { classify, execute, status } = await scheduleShell(command, options);
    expect(classify).toHaveBeenCalledOnce();
    expect(classify.mock.calls[0][0].toolParams).toEqual({ command });
    expect(status).toBe('success');
    expect(execute).toHaveBeenCalledOnce();
  });

  it('respects the Auto classifier denial even with a whole-tool grant', async () => {
    const result = await scheduleShell('node -p 42', {
      allow: ['Shell'],
      block: true,
    });
    expect(result.classify).toHaveBeenCalledOnce();
    expect(result.status).toBe('error');
    expect(result.execute).not.toHaveBeenCalled();
  });

  const compound = 'npm test && npm run build';
  const mixedRules = ['Shell(npm test)', 'Shell(npm run *)'];

  it.each([false, true])(
    'reviews a compound call covered by active and suspended rules once (block=%s)',
    async (block) => {
      const result = await scheduleShell(compound, {
        allow: mixedRules,
        block,
      });
      expect(result.classify).toHaveBeenCalledOnce();
      expect(result.classify.mock.calls[0][0].toolParams).toEqual({
        command: compound,
      });
      expect(result.execute).toHaveBeenCalledTimes(block ? 0 : 1);
      expect(result.status).toBe(block ? 'error' : 'success');
    },
  );

  it('keeps the wildcard suspended after checking the full command', async () => {
    const { config, pm } = session(mixedRules, restricted, {
      mode: ApprovalMode.AUTO,
    });
    const result = await evaluatePermissionFlow(
      config,
      mockInvocation(),
      ToolNames.SHELL,
      { command: compound },
    );
    expect(result.finalPermission).toBe('ask');
    expect(pm.getAllowRawStrings()).toEqual(['Shell(npm test)']);
  });

  it.each([
    { allow: ['Shell(npm run *)'] },
    { allow: ['Shell(npm test)'] },
    { allow: mixedRules, ask: ['Shell(npm test)'] },
    { allow: mixedRules, deny: ['Shell(npm run build)'] },
  ])('keeps a compound call out of Auto review with %j', async (options) => {
    const result = await scheduleShell(compound, options);
    expect(result.classify).not.toHaveBeenCalled();
    expect(result.execute).not.toHaveBeenCalled();
    expect(result.status).toBe('error');
  });

  it.each([
    { coreTools: ['Shell'], block: false, reviews: 1, runs: 1 },
    { coreTools: ['Shell'], block: true, reviews: 1, runs: 0 },
    { reviews: 0, runs: 0 },
    { coreTools: ['Shell'], ask: ['Shell'], reviews: 0, runs: 0 },
    { coreTools: ['Shell'], deny: ['Shell'], reviews: 0, runs: 0 },
    { coreTools: ['Shell'], allow: ['Shell(npm test)'], reviews: 0, runs: 0 },
  ])('keeps sandboxed Shell review scoped with %j', async (scenario) => {
    const { reviews, runs, ...options } = scenario;
    const result = await scheduleShell('date +%Y', {
      ...options,
      sandbox: true,
    });
    expect(result.classify).toHaveBeenCalledTimes(reviews);
    expect(result.execute).toHaveBeenCalledTimes(runs);
    expect(result.status).toBe(runs ? 'success' : 'error');
  });

  it.each([
    {},
    { allow: ['Shell(date +%Y)'] },
    { allow: ['Shell(node *)'] },
    { coreTools: ['Shell'], allow: ['Shell(date +%Y)'] },
    { allow: ['Shell'], ask: ['Shell'] },
    { allow: ['Shell'], deny: ['Shell'] },
    { allow: ['Shell'], interaction: true },
  ])('declines before Auto review with %j', async (options) => {
    const result = await scheduleShell('date +%m', options);
    expect(result.classify).not.toHaveBeenCalled();
    expect(result.status).toBe('error');
    expect(result.execute).not.toHaveBeenCalled();
  });

  it('honors a portable approval for the same input in Default', async () => {
    const result = await scheduleShell('date +%Y', {
      coreTools: ['Shell'],
      portable: true,
    });
    expect(result.classify).not.toHaveBeenCalled();
    expect(result.status).toBe('success');
    expect(result.execute).toHaveBeenCalledOnce();
  });

  it.each([
    { coreTools: ['Shell'], portable: false },
    { portable: true },
    { coreTools: ['Shell'], portable: true, ask: ['Shell'] },
    { coreTools: ['Shell'], portable: true, deny: ['Shell'] },
    { coreTools: ['Shell'], portable: true, interaction: true },
  ])('keeps Default restrictions with %j', async (options) => {
    const result = await scheduleShell('date +%Y', options);
    expect(result.status).toBe('error');
    expect(result.execute).not.toHaveBeenCalled();
  });

  it('does not let an Auto subagent review a Default session ask', async () => {
    const { config } = session([], restricted, { coreTools: ['Shell'] });
    vi.spyOn(config, 'getSessionApprovalMode').mockReturnValue(
      ApprovalMode.DEFAULT,
    );
    vi.spyOn(config, 'getApprovalMode').mockReturnValue(ApprovalMode.AUTO);
    const result = await evaluatePermissionFlow(
      config,
      mockInvocation(),
      ToolNames.SHELL,
      { command: 'date +%Y' },
    );
    expect(result.finalPermission).toBe('deny');
  });

  it('checks the command before refusing calls that need approval', async () => {
    const { config, pm } = session(['Shell(npm test)']);
    const decide = (command: string) =>
      evaluatePermissionFlow(
        config,
        new ShellToolInvocation(config, { command, is_background: false }),
        ToolNames.SHELL,
        { command },
      );
    expect(await pm.isToolEnabled(ToolNames.SHELL)).toBe(true);
    expect((await decide('pwd')).finalPermission).toBe('allow');
    expect((await decide('npm test')).finalPermission).toBe('allow');
    expect((await decide('npm run build')).finalPermission).toBe('deny');
    expect((await decide('echo test > notes.txt')).finalPermission).toBe(
      'deny',
    );
  });

  it.each([ToolNames.SHELL, ToolNames.MONITOR])(
    'keeps reads allowed and writes denied inside an allowed %s',
    async (toolName) => {
      const { config } = session([toolName]);
      const decide = (command: string) =>
        evaluatePermissionFlow(config, mockInvocation(), toolName, { command });
      expect((await decide('cat notes.txt')).finalPermission).toBe('allow');
      expect((await decide('touch notes.txt')).finalPermission).toBe('deny');
    },
  );

  it('only applies the implicit deny inside commands', async () => {
    const { pm } = session([]);
    const ctx = { toolName: ToolNames.SHELL, command: 'touch notes.txt' };
    expect(pm.hasRelevantRules(ctx)).toBe(true);
    expect(pm.findMatchingDenyRule(ctx)).toBe(ToolNames.EDIT);
    expect(await pm.isCommandAllowed(ctx.command)).toBe('deny');
    expect(await pm.isToolEnabled(ToolNames.WRITE_FILE)).toBe(true);
  });

  it('allows writes when the command and both file tools are allowed', async () => {
    const { pm } = session(
      [ToolNames.SHELL, ToolNames.EDIT, ToolNames.WRITE_FILE],
      [ToolNames.SHELL],
    );
    expect(await pm.isCommandAllowed('touch notes.txt')).toBe('allow');
  });
});
