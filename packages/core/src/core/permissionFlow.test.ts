/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Config } from '../index.js';
import type { AnyToolInvocation } from '../index.js';
import { ApprovalMode, ToolNames } from '../index.js';
import {
  deriveAgentConfig,
  deriveWorktreeConfig,
} from '../config/config-derive.js';
import type { ToolCallConfirmationDetails } from '../tools/tools.js';

import {
  canUsePortableApproval,
  createSessionPermissionManager,
  evaluatePermissionFlow,
  getEffectivePermissionForConfirmation,
  getToolApprovalMode,
  needsConfirmation,
  isPlanModeBlocked,
  isAutoEditApproved,
} from './permissionFlow.js';
import { AskUserQuestionTool } from '../tools/askUserQuestion.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import { MonitorTool } from '../tools/monitor.js';
import { ShellToolInvocation } from '../tools/shell.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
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
    getSessionApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
    ...overrides,
  }) as unknown as Config;

/** Only `root` can be read without approval. */
const readableIn = (root: string): Partial<Config> => ({
  getTargetDir: () => root,
  getWorkspaceContext: () => createMockWorkspaceContext(root),
  getPlansDir: () => '/state/plans',
  storage: {
    getUserSkillsDirs: () => [],
    getProjectTempDir: () => '/state/tmp',
    getProjectDir: () => '/state/project',
    getWorkflowRunsDir: () => '/state/workflows',
  } as unknown as Config['storage'],
});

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
  describe('local and web reads during Plan', () => {
    const planRead = (
      toolName: string,
      config: Partial<Config> = {},
      invocation: Partial<AnyToolInvocation> = {},
    ) =>
      evaluatePermissionFlow(
        mockConfig({
          getApprovalMode: () => ApprovalMode.PLAN,
          getPlanExecutionMode: () => ApprovalMode.YOLO,
          ...config,
        }),
        mockInvocation(invocation),
        toolName,
        { file_path: '/outside/image.png' },
      );

    it.each([
      ToolNames.READ_FILE,
      ToolNames.ZOOM_IMAGE,
      ToolNames.LS,
      ToolNames.GLOB,
      ToolNames.GREP,
      ToolNames.WEB_SEARCH,
      ToolNames.WEB_FETCH,
    ])('allows %s with explicit or inherited full access', async (name) => {
      const expected = { defaultPermission: 'ask', finalPermission: 'allow' };
      expect(await planRead(name)).toMatchObject(expected);
      const inherited = await planRead(name, {
        getPlanExecutionMode: () => undefined,
        getPrePlanMode: () => ApprovalMode.YOLO,
      });
      expect(inherited).toMatchObject(expected);
    });

    it('keeps the read prompt without a selected or previous policy', async () => {
      const flow = await planRead(ToolNames.READ_FILE, {
        getPlanExecutionMode: () => undefined,
      });
      expect(flow.finalPermission).toBe('ask');
    });

    it.each([ApprovalMode.DEFAULT, ApprovalMode.AUTO, ApprovalMode.AUTO_EDIT])(
      'keeps the read prompt with execution policy %s even after YOLO',
      async (policy) => {
        const flow = await planRead(ToolNames.READ_FILE, {
          getPrePlanMode: () => ApprovalMode.YOLO,
          getPlanExecutionMode: () => policy,
        });
        expect(flow.finalPermission).toBe('ask');
      },
    );

    it.each(['ask', 'deny'])('respects an explicit %s rule', async (rule) => {
      const flow = await planRead(ToolNames.READ_FILE, {
        getPermissionManager: vi
          .fn()
          .mockReturnValue(mockPm(rule, 'Read', true)),
      });
      expect(flow.finalPermission).toBe(rule);
      expect(flow.pmForcedAsk).toBe(rule === 'ask');
    });

    it.each([
      [ToolNames.WEB_SEARCH, { query: 'example' }, 'WebSearch'],
      [
        ToolNames.WEB_FETCH,
        { url: 'https://example.org/page' },
        'WebFetch(example.org)',
      ],
    ] as const)(
      'keeps explicit rules and the default prompt for %s',
      async (name, params, rule) => {
        for (const decision of ['ask', 'deny'] as const) {
          const pm = new PermissionManager({
            getPermissionsAllow: () => [],
            getPermissionsAsk: () => (decision === 'ask' ? [rule] : []),
            getPermissionsDeny: () => (decision === 'deny' ? [rule] : []),
          });
          pm.initialize();
          const flow = await evaluatePermissionFlow(
            mockConfig({
              getApprovalMode: () => ApprovalMode.PLAN,
              getPrePlanMode: () => ApprovalMode.YOLO,
              getPermissionManager: () => pm,
            }),
            mockInvocation(),
            name,
            params,
          );
          expect(flow.finalPermission).toBe(decision);
        }
        const manual = await planRead(name, {
          getPrePlanMode: () => ApprovalMode.YOLO,
          getPlanExecutionMode: () => ApprovalMode.DEFAULT,
        });
        expect(manual.finalPermission).toBe('ask');
      },
    );

    it.each([
      ToolNames.WRITE_FILE,
      ToolNames.EDIT,
      ToolNames.SKILL,
      ToolNames.READ_MCP_RESOURCE,
    ])('does not grant %s full access', async (name) => {
      expect((await planRead(name)).finalPermission).toBe('ask');
    });

    it('preserves mandatory interaction and intrinsic denial', async () => {
      const required = await planRead(
        ToolNames.READ_FILE,
        {},
        {
          requiresUserInteraction: () => true,
        },
      );
      expect(required.finalPermission).toBe('ask');
      const denied = await planRead(
        ToolNames.READ_FILE,
        {},
        {
          getDefaultPermission: async () => 'deny',
        },
      );
      expect(denied.finalPermission).toBe('deny');
    });

    it.each([ToolNames.READ_FILE, ToolNames.WEB_FETCH, ToolNames.WEB_SEARCH])(
      'keeps host-managed and MCP calls named %s subject to approval',
      async (name) => {
        const managed = await planRead(name, {
          getFileSystemService: vi.fn().mockReturnValue({ textFileIo: {} }),
        });
        expect(managed.finalPermission).toBe('ask');
        const mcp = await planRead(
          name,
          {},
          {
            mcpIdentity: {
              serverName: 'test',
              serverToolName: name,
            },
          },
        );
        expect(mcp.finalPermission).toBe('ask');
      },
    );

    it.each([ToolNames.READ_FILE, ToolNames.WEB_FETCH, ToolNames.WEB_SEARCH])(
      'requires an explicit rule for allow-only %s in Plan',
      async (name) => {
        const flow = await planRead(name, {
          permissionsAllowOnly: [name],
        });
        expect(flow.finalPermission).toBe('deny');
      },
    );
  });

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

  // Bash never runs the trailing comment, so its deny rule does not match. The
  // wrapper asks because something follows its script.
  it('asks for a wrapper with a trailing comment that a deny rule names', async () => {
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
      ...readableIn('/test'),
    });
    const result = await evaluatePermissionFlow(
      config,
      new ShellToolInvocation(config, { command, is_background: false }),
      ToolNames.SHELL,
      { command },
    );

    expect(result.defaultPermission).toBe('ask');
    expect(result.finalPermission).toBe('ask');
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

  it('should not auto-approve info-type tools that ask in Auto-Edit', () => {
    const details = Object.assign(mockConfirmationDetails('info'), {
      autoEditAsks: true,
    });
    expect(isAutoEditApproved(ApprovalMode.AUTO_EDIT, details)).toBe(false);
  });

  it('should auto-approve only edits when asked to', () => {
    const editsOnly = (type: string) =>
      isAutoEditApproved(
        ApprovalMode.AUTO_EDIT,
        mockConfirmationDetails(type),
        true,
      );
    expect(['edit', 'info', 'exec'].map(editsOnly)).toEqual([
      true,
      false,
      false,
    ]);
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
  const run = (
    mode: ApprovalMode,
    permission: string,
    toolName: string,
    session = ApprovalMode.DEFAULT,
  ) =>
    evaluatePermissionFlow(
      mockConfig({
        getApprovalMode: () => mode,
        getSessionApprovalMode: () => session,
        permissionsAllowOnly: [ToolNames.EDIT],
      }),
      invocation(permission),
      toolName,
      { file_path: '/test/a.ts' },
    );

  // The session's own mode is not enough: a subagent can run in auto-edit
  // or yolo under a default-mode session.
  it.each([ApprovalMode.DEFAULT, ApprovalMode.AUTO_EDIT, ApprovalMode.YOLO])(
    'leaves a call that would ask in %s to a rule or a hook',
    async (mode) => {
      const flow = await run(mode, 'ask', ToolNames.EDIT);
      expect(flow.finalPermission).toBe('ask');
      expect(flow.needsRuleOrHook).toBe(true);
    },
  );

  it.each([
    [ApprovalMode.AUTO, ApprovalMode.DEFAULT],
    [ApprovalMode.PLAN, ApprovalMode.DEFAULT],
    [ApprovalMode.YOLO, ApprovalMode.AUTO],
    [ApprovalMode.YOLO, ApprovalMode.PLAN],
  ])(
    'refuses a call that would ask in %s under a session in %s',
    async (mode, session) => {
      const flow = await run(mode, 'ask', ToolNames.EDIT, session);
      expect(flow.finalPermission).toBe('deny');
      expect(flow.needsRuleOrHook).toBeUndefined();
      expect(flow.denyMessage).toContain('was not run');
    },
  );

  it('keeps a call the tool itself allows', async () => {
    const flow = await run(ApprovalMode.DEFAULT, 'allow', ToolNames.EDIT);
    expect(flow.finalPermission).toBe('allow');
    expect(flow.needsRuleOrHook).toBeUndefined();
  });

  it('leaves other tools alone', async () => {
    const flow = await run(ApprovalMode.DEFAULT, 'ask', ToolNames.WEB_FETCH);
    expect(flow.finalPermission).toBe('ask');
    expect(flow.needsRuleOrHook).toBeUndefined();
  });

  it('does not let a portable PreToolUse approval stand in for the rule', async () => {
    const config = mockConfig({
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getDisableAllHooks: () => false,
      permissionsAllowOnly: [ToolNames.EDIT],
    });
    const params = { file_path: '/test/a.ts' };
    const usable = async (toolName: string) =>
      canUsePortableApproval(
        config,
        toolName,
        await evaluatePermissionFlow(
          config,
          invocation('ask'),
          toolName,
          params,
        ),
        params,
        params,
      );
    expect(await usable(ToolNames.EDIT)).toBe(false);
    expect(await usable(ToolNames.WEB_FETCH)).toBe(true);
  });
});

describe.each([ToolNames.SHELL, ToolNames.MONITOR])(
  'reads outside the workspace in %s',
  (toolName) => {
    const decide = async (
      command: string,
      allow: string[] = [],
      permissionsAllowOnly: string[] = [],
    ) => {
      const config = mockConfig({
        ...readableIn('/test'),
        getProjectRoot: () => '/test',
        getCwd: () => '/test',
        getPermissionsAllow: () => allow,
        getPermissionsAsk: () => [],
        getPermissionsDeny: () => [],
        permissionsAllowOnly,
      });
      const pm = createSessionPermissionManager(config);
      pm.initialize();
      vi.mocked(config.getPermissionManager).mockReturnValue(pm);
      const invocation =
        toolName === ToolNames.SHELL
          ? new ShellToolInvocation(config, { command, is_background: false })
          : new MonitorTool(config).build({ command });
      const flow = await evaluatePermissionFlow(config, invocation, toolName, {
        command,
      });
      return flow.finalPermission;
    };
    const rule = (specifier: string) =>
      `${toolName === ToolNames.SHELL ? 'Shell' : 'Monitor'}(${specifier})`;

    it('honors the offered Always Allow rule on retry after a directory change', async ({
      onTestFinished,
    }) => {
      const root = realpathSync(
        mkdtempSync(path.join(tmpdir(), 'qwen-reads-')),
      );
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      const cwd = path.join(root, 'workspace');
      mkdirSync(path.join(cwd, 'src'), { recursive: true });
      const command = 'cd ./src && head -n 1 ../package.json';
      let allow: string[] = [];
      let deny: string[] = [];
      const config = mockConfig({
        ...readableIn(cwd),
        getProjectRoot: () => cwd,
        getCwd: () => cwd,
        getPermissionsAllow: () => allow,
        getPermissionsAsk: () => [],
        getPermissionsDeny: () => deny,
        permissionsAllowOnly: [],
      });
      const build = (command: string) =>
        toolName === ToolNames.SHELL
          ? new ShellToolInvocation(config, { command, is_background: false })
          : new MonitorTool(config).build({ command });
      const decide = async (command: string) => {
        const pm = createSessionPermissionManager(config);
        pm.initialize();
        vi.mocked(config.getPermissionManager).mockReturnValue(pm);
        const flow = await evaluatePermissionFlow(
          config,
          build(command),
          toolName,
          { command },
        );
        return flow.finalPermission;
      };

      expect(await decide(command)).toBe('ask');
      const details = await build(command).getConfirmationDetails(
        new AbortController().signal,
      );
      expect(details.type).toBe('exec');
      if (details.type !== 'exec')
        throw new Error('Expected a shell confirmation');
      const ruleName = toolName === ToolNames.SHELL ? 'Bash' : 'Monitor';
      expect(details.permissionRules).toEqual([ruleName + '(head *)']);
      allow = details.permissionRules ?? [];
      expect(await decide(command)).toBe('allow');
      expect(await decide(command + ' && wc -c ../package.json')).toBe('ask');
      expect(await decide(command + ' && pwd')).toBe('allow');
      expect(await decide("echo '项目' && " + command)).toBe('allow');
      expect(await decide('cd ./src && head -n 1 < ../package.json')).toBe(
        'allow',
      );
      expect(await decide('cd ./src && head \\\n  -n 1 ../package.json')).toBe(
        'allow',
      );
      expect(await decide('cd ./src && head -n 1 "${FILE:1:2}" && pwd')).toBe(
        'ask',
      );

      deny = [ruleName + '(head *)'];
      expect(await decide(command)).toBe('deny');

      deny = [];
      const cases: ReadonlyArray<{ command: string; rules: string[] }> = [
        { command: 'cd ./src && head -n 1 "$FILE"', rules: ['head *'] },
        {
          command: 'cd ./src && head -n 1 "${FILE:-../package.json}"',
          rules: ['head *'],
        },
        { command: 'cd .. && pwd', rules: ['cd *'] },
        { command: 'cd .. && cat package.json', rules: ['cd *', 'cat *'] },
        { command: 'cd ./src && npm test', rules: ['npm test'] },
        { command: 'cd ./src && pwd && npm test', rules: ['npm test'] },
        {
          command: 'TEST_SUITE=smoke; npm test -- "$TEST_SUITE"',
          rules: ['npm test *'],
        },
        {
          command:
            'TEST_SUITE=smoke; TEST_TARGET=local; npm test -- "$TEST_SUITE"',
          rules: ['npm test *'],
        },
        {
          command: 'cd ./src && TEST_SUITE=smoke; npm test',
          rules: ['npm test'],
        },
        {
          command: 'TEST_SUITE=smoke; cd ./src && npm test',
          rules: ['npm test'],
        },
        {
          command: 'TEST_SUITE=smoke; cd ./src && pwd && npm test',
          rules: ['npm test'],
        },
        {
          command: 'cd ./src && suite=smoke; npm test -- "$suite"',
          rules: ['npm test *'],
        },
        { command: 'npm test && TEST_SUITE=smoke', rules: ['npm test'] },
        {
          command: 'cd ./src && cat package.json | npm test',
          rules: ['cat *', 'npm test'],
        },
        { command: 'npm \\\n  test && pwd', rules: ['npm test'] },
        {
          command: 'npm te\\\nst -- "${TEST_FILE:-smoke.test.ts}" && pwd',
          rules: ['npm test *'],
        },
      ];
      for (const fixture of cases) {
        allow = [];
        expect(await decide(fixture.command)).toBe('ask');
        const confirmation = await build(
          fixture.command,
        ).getConfirmationDetails(new AbortController().signal);
        if (confirmation.type !== 'exec') {
          throw new Error('Expected a shell confirmation');
        }
        expect(confirmation.permissionRules).toEqual(
          fixture.rules.map((rule) => ruleName + '(' + rule + ')'),
        );
        allow = confirmation.permissionRules ?? [];
        expect(await decide(fixture.command)).toBe('allow');
      }

      allow = [ruleName + '(npm test)'];
      expect(await decide('TEST_SUITE="$ACTIVE_SUITE"; npm test')).toBe('ask');
      expect(
        await decide('TEST_SUITE="$ACTIVE_SUITE"; cd ./src && npm test'),
      ).toBe('ask');
      expect(await decide('HOME=./src; cd && npm test')).toBe('ask');
      expect(await decide('cd ./src && npm test && cat package.json')).toBe(
        'ask',
      );
      allow = [ruleName + '(cd *)'];
      expect(await decide('cd .. && cat package.json')).toBe('ask');
      expect(await decide('cd "$DIRECTORY" && pwd')).toBe('allow');
      expect(await decide('cd "$DIRECTORY" && cat package.json')).toBe('ask');

      if (toolName === ToolNames.MONITOR) {
        for (const fixture of [
          { command: "bash -c 'npm test' && pwd", rules: ['npm test'] },
          { command: "bash -c 'npm test'; pwd", rules: ['npm test'] },
          {
            command: String.raw`bash -c "npm test -- \"smoke.test.ts\""; pwd`,
            rules: ['npm test *'],
          },
          { command: "bash -c 'npm test'|head -1", rules: ['npm test'] },
          { command: "bash -c 'pwd' && npm test", rules: ['npm test'] },
          {
            command: "pwsh -Command 'get-location' && pwd",
            rules: ['get-location'],
          },
          {
            command: 'pwsh -Command "get-location" && npm \\\n  test',
            rules: ['get-location', 'npm test'],
          },
          { command: 'cmd /c "cd" && pwd', rules: ['cd'] },
          {
            command: "bash -c 'pwd' fixture && npm test",
            rules: ['pwd *', 'npm test'],
          },
          {
            command: "bash -c 'npm test' && cd .. && cat package.json",
            rules: ['npm test', 'cd *', 'cat *'],
          },
        ]) {
          allow = [];
          expect(await decide(fixture.command)).toBe('ask');
          const confirmation = await build(
            fixture.command,
          ).getConfirmationDetails(new AbortController().signal);
          if (confirmation.type !== 'exec') {
            throw new Error('Expected a Monitor confirmation');
          }
          expect(confirmation.permissionRules).toEqual(
            fixture.rules.map((rule) => 'Monitor(' + rule + ')'),
          );
          allow = confirmation.permissionRules ?? [];
          expect(await decide(fixture.command)).toBe('allow');
        }
        allow = [ruleName + '(npm test *)'];
        expect(await decide('bash -c \'npm test\' "$((1 + 1))" && pwd')).toBe(
          'ask',
        );
      }
    });

    it.for(['agent', 'worktree'] as const)(
      'checks the %s workspace alongside an inherited allow rule',
      async (kind, { onTestFinished }) => {
        const root = realpathSync(
          mkdtempSync(path.join(tmpdir(), 'qwen-reads-')),
        );
        onTestFinished(() => rmSync(root, { recursive: true, force: true }));
        const parentDir = path.join(root, 'primary');
        const childDir = path.join(root, 'child');
        mkdirSync(parentDir);
        mkdirSync(childDir);
        const parent = mockConfig({
          ...readableIn(parentDir),
          getCwd: () => parentDir,
          getProjectRoot: () => parentDir,
          getProjectMemoryOwner: () => ({
            cwd: parentDir,
            memoryBaseDir: path.join(parentDir, '.qwen'),
          }),
          getPermissionsAllow: () => [rule('node -v')],
          getPermissionsAsk: () => [],
          getPermissionsDeny: () => [],
          permissionsAllowOnly: [],
        });
        const pm = createSessionPermissionManager(parent);
        pm.initialize();
        const evaluate = vi.spyOn(pm, 'evaluate');
        vi.mocked(parent.getPermissionManager).mockReturnValue(pm);
        const child =
          kind === 'agent'
            ? deriveAgentConfig(parent, childDir).config
            : deriveWorktreeConfig(parent, childDir);
        const command = 'node -v && cat package.json';
        for (const directory of [undefined, childDir]) {
          const params = directory ? { command, directory } : { command };
          const invocation =
            toolName === ToolNames.SHELL
              ? new ShellToolInvocation(child, {
                  ...params,
                  is_background: false,
                })
              : new MonitorTool(child).build(params);
          const flow = await evaluatePermissionFlow(
            child,
            invocation,
            toolName,
            params,
          );
          expect(flow.finalPermission).toBe('allow');
          expect(flow.pmCtx.cwd).toBe(directory);
          expect(evaluate).toHaveBeenLastCalledWith(
            expect.objectContaining({ cwd: childDir }),
            expect.any(Function),
          );
        }
      },
    );

    it('does not use a host workspace to approve an unmatched remote read', async () => {
      const host = mockConfig({
        ...readableIn('/test'),
        getCwd: () => '/test',
        getPermissionsAllow: () => [rule('node -v')],
        getPermissionsAsk: () => [],
        getPermissionsDeny: () => [],
        permissionsAllowOnly: [],
      });
      const pm = createSessionPermissionManager(host);
      pm.initialize();
      const getWorkspaceContext = vi.fn(() =>
        createMockWorkspaceContext('/test'),
      );
      const remote = mockConfig({
        ...readableIn('/test'),
        getWorkspaceContext,
        getPermissionManager: () => pm,
        getExecutionEnvironment: vi.fn().mockReturnValue({}),
      });
      const params = { command: 'node -v && cat package.json' };
      const flow = await evaluatePermissionFlow(
        remote,
        mockInvocation(),
        toolName,
        params,
      );
      expect(flow.finalPermission).toBe('ask');
      expect(getWorkspaceContext).not.toHaveBeenCalled();
    });

    it('matches continued rules in a Bash sandbox without approving host reads', async () => {
      const config = mockConfig({
        ...readableIn('/test'),
        getCwd: () => '/test',
        getPermissionsAllow: () => [rule('npm test')],
        getPermissionsAsk: () => [],
        getPermissionsDeny: () => [],
        getShellExecutionSandbox: vi.fn().mockReturnValue({}),
        permissionsAllowOnly: [],
      });
      const pm = createSessionPermissionManager(config);
      pm.initialize();
      vi.mocked(config.getPermissionManager).mockReturnValue(pm);
      const command = 'npm \\\n  test -- "$TEST_FILE"';
      const decide = async (command: string) =>
        (
          await evaluatePermissionFlow(config, mockInvocation(), toolName, {
            command,
          })
        ).finalPermission;
      expect(await decide(command)).toBe('allow');
      expect(await decide(command + ' # run the selected fixture')).toBe(
        'allow',
      );
      expect(await decide(command + ' | tail -5')).toBe('ask');
    });

    it.each([
      'npm \\\n  test',
      'np\\\nm test',
      'npm \\\n\ttest | tail -5',
      'npm \\\n  test -- "local fixture"',
      'npm \\\n  test -- "$TEST_FILE"',
      'npm \\\n  test -- "$TEST_FILE" # run the selected fixture',
      'npm \\\n  test -- "${TEST_FILE}" | tail -5',
    ])(
      'matches an allow rule across a Bash continuation: %j',
      async (command) => {
        expect(await decide(command, [rule('npm test')])).toBe('allow');
      },
    );

    it('keeps a continuation inside a literal argument', async () => {
      const command = "npm test -- 'fixture\\\nname'";
      expect(await decide(command, [rule("npm test -- 'fixturename'")])).toBe(
        'ask',
      );
    });

    it.each(['cmd', 'powershell', null] as const)(
      'does not apply Bash continuation matching to %s',
      async (shellType) => {
        const pm = new PermissionManager({
          getPermissionsAllow: () => [rule('npm test')],
          getPermissionsAsk: () => [],
          getPermissionsDeny: () => [],
        });
        pm.initialize();
        const command = 'npm \\\n  test -- "$TEST_FILE"';
        expect(await pm.evaluate({ toolName, command, shellType })).toBe('ask');
      },
    );

    it.each(['ask', 'deny'] as const)(
      'honors a more restrictive %s rule across a Bash continuation',
      async (decision) => {
        const restricted = rule('npm test');
        const pm = new PermissionManager({
          getPermissionsAllow: () => [rule('npm *'), rule('node --version')],
          getPermissionsAsk: () => (decision === 'ask' ? [restricted] : []),
          getPermissionsDeny: () => (decision === 'deny' ? [restricted] : []),
        });
        pm.initialize();
        const ctx = {
          toolName,
          command: 'npm \\\n  test -- "$TEST_FILE" # run the selected fixture',
        };
        expect(await pm.evaluate(ctx)).toBe(decision);
        const preceding = 'node \\\n  --version # print the Node version';
        expect(await pm.evaluate({ ...ctx, command: preceding })).toBe('allow');
        expect(
          await pm.evaluate({
            ...ctx,
            command: preceding + '\n' + ctx.command,
          }),
        ).toBe(decision);
        if (decision === 'ask') {
          expect(pm.hasMatchingAskRule(ctx)).toBe(true);
        } else {
          expect(pm.findMatchingDenyRule(ctx)).toBe(restricted);
        }
      },
    );

    it('asks, and runs reads inside the workspace', async () => {
      expect(await decide('cat notes.txt')).toBe('allow');
      expect(await decide('cat ../secret.txt')).toBe('ask');
      expect(await decide('cat /other/secret.txt')).toBe('ask');
    });

    it('lets a rule for the command cover what it reads', async () => {
      const allow = [rule('cat *')];
      expect(await decide('cat ../secret.txt', allow)).toBe('allow');
      expect(await decide('cat ../secret.txt | wc -l', allow)).toBe('allow');
      expect(await decide('cat a.txt && head ../b.txt', allow)).toBe('ask');
      expect(await decide('cd .. && cat secret.txt', allow)).toBe('ask');
    });

    it.each([{ allowOnly: [] }, { allowOnly: [ToolNames.EDIT] }])(
      'checks the parts next to an allowed command (%#)',
      async ({ allowOnly }) => {
        const allow = [rule('npm test')];
        const beside = (command: string) =>
          decide(`npm test && ${command}`, allow, allowOnly);
        expect(await beside('cat notes.txt')).toBe('allow');
        expect(await beside('cat ../secret.txt')).toBe('ask');
      },
    );

    // What an allowed step does to a later one is covered by its rule.
    it.each([
      'npm test | tail -5',
      'npm test 2>&1 | grep -c ok',
      'cat notes.txt | npm test',
      'npm test && git status',
      'NODE_ENV=test npm test | head -3',
      'n=5; npm test; cat notes.txt',
    ])('runs %j with a rule for npm test only', async (command) => {
      expect(await decide(command, [rule('npm test')])).toBe('allow');
    });

    it.each([
      'HOME=..',
      'PATH=.',
      'PATH+=:.',
      '! PATH=.',
      'n=1 PATH=.',
      'PAGER=./pager',
      'BASH_CMDS[cat]=./cat',
    ])('asks for a read after %j', async (assignment) => {
      const command = `${assignment}; npm test; cat notes.txt`;
      expect(await decide(command, [rule('npm test')])).toBe('ask');
    });

    it('takes a lower-case name of the environment for a shell variable', async () => {
      const command = 'http_proxy=x; npm test; cat notes.txt';
      vi.stubEnv('http_proxy', undefined);
      expect(await decide(command, [rule('npm test')])).toBe('allow');
      vi.stubEnv('http_proxy', 'y');
      expect(await decide(command, [rule('npm test')])).toBe('ask');
      vi.unstubAllEnvs();
    });

    it.each([
      ["bash -c 'cat notes.txt'", 'allow'],
      ['/bin/sh -c "cat notes.txt | head -3"', 'allow'],
      ["bash -c 'cat ../secret.txt'", 'ask'],
      ["PATH=. bash -c 'cat notes.txt'", 'ask'],
      ["bash -c 'cat notes.txt' && touch new.txt", 'ask'],
    ])(
      'looks into a plain shell wrapper only: %j',
      async (command, expected) => {
        expect(await decide(command)).toBe(expected);
      },
    );

    it('asks for the unruled part of any other shell wrapper', async () => {
      const command = "PATH=. bash -c 'npm test; cat notes.txt'";
      expect(await decide(command, [rule('npm test')])).toBe('ask');
    });

    it('does not take a Read rule for permission to run a command', async () => {
      const allow = ['Read(//other/**)'];
      expect(await decide('cat /other/notes.txt', allow)).toBe('ask');
    });
  },
);

describe('unattended shell file permissions', () => {
  const restricted = [
    ToolNames.EDIT,
    ToolNames.NOTEBOOK_EDIT,
    ToolNames.WRITE_FILE,
  ];
  const session = (
    allow: string[],
    permissionsAllowOnly = restricted,
    deny: string[] = [],
  ) => {
    const config = mockConfig({
      getProjectRoot: () => '/test',
      getCwd: () => '/test',
      getPermissionsAllow: () => allow,
      getPermissionsAsk: () => [],
      getPermissionsDeny: () => deny,
      permissionsAllowOnly,
    });
    const pm = createSessionPermissionManager(config);
    pm.initialize();
    vi.mocked(config.getPermissionManager).mockReturnValue(pm);
    return { config, pm };
  };

  it.each([ToolNames.SHELL, ToolNames.MONITOR])(
    'keeps reads allowed and holds writes back inside an allowed %s',
    async (toolName) => {
      const { config } = session([toolName]);
      const decide = (command: string) =>
        evaluatePermissionFlow(config, mockInvocation(), toolName, { command });
      const read = await decide('cat notes.txt');
      expect(read.finalPermission).toBe('allow');
      expect(read.needsRuleOrHook).toBeUndefined();
      const write = await decide('touch notes.txt');
      expect(write.finalPermission).toBe('ask');
      expect(write.needsRuleOrHook).toBe(true);
    },
  );

  it.each([
    `${ToolNames.SHELL}(touch *)`,
    ToolNames.WRITE_FILE,
    ToolNames.EDIT,
  ])(
    'keeps the deny rule %s final for a write inside a command',
    async (rule) => {
      const { config } = session([ToolNames.SHELL], restricted, [rule]);
      const flow = await evaluatePermissionFlow(
        config,
        mockInvocation(),
        ToolNames.SHELL,
        { command: 'touch notes.txt' },
      );
      expect(flow.finalPermission).toBe('deny');
      expect(flow.needsRuleOrHook).toBeUndefined();
      expect(flow.denyMessage).toContain('denied by permission rules');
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
      [],
    );
    expect(await pm.isCommandAllowed('touch notes.txt')).toBe('allow');
  });
});
