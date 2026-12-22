/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import * as gitConfig from '../utils/git-config-safety.js';
import * as shellAst from '../utils/shellAstParser.js';
import * as rules from '../permissions/rule-parser.js';
import * as semantics from '../permissions/shell-semantics.js';
import { isUnpromptedShellRead } from '../permissions/shell-read-scope.js';
import * as paths from '../utils/paths.js';
import * as workspace from '../utils/workspaceContext.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import type { Config } from '../index.js';
import type { AnyToolInvocation } from '../index.js';
import { ApprovalMode, ToolNames } from '../index.js';
import type { ToolCallConfirmationDetails } from '../tools/tools.js';

import {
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

function readableWorkspace(root: string): Partial<Config> {
  return {
    getTargetDir: () => root,
    getWorkspaceContext: () => createMockWorkspaceContext(root),
    getPlansDir: () => '/state/plans',
    storage: {
      getUserSkillsDirs: () => [],
      getProjectTempDir: () => '/state/tmp',
      getProjectDir: () => '/state/project',
      getWorkflowRunsDir: () => '/state/workflows',
    } as unknown as Config['storage'],
  };
}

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
      ...readableWorkspace('/test'),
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

describe.each([ToolNames.SHELL, ToolNames.MONITOR])(
  'explicit shell read permissions for %s',
  (toolName) => {
    const cwd = path.resolve('/mock/repo');
    const shared = path.resolve('/mock/shared').replaceAll('\\', '/');
    const prefix = shared.startsWith('/') ? `/${shared}` : shared;
    const read = `Read(${prefix}/**)`;
    const cat = `cat ${shared}/notes.txt`;
    const diff = `git diff --no-index ${shared}/notes.txt README.md`;

    beforeEach(() => {
      vi.spyOn(paths, 'realpathNearestExisting').mockImplementation((p) => p);
      vi.spyOn(workspace, 'resolveWorkspacePath').mockImplementation((p) => p);
      vi.spyOn(fs.realpathSync, 'native').mockImplementation((p) => String(p));
      vi.spyOn(gitConfig, 'getLocalGitConfigRisk').mockReturnValue({
        diffExternal: false,
        fsmonitor: false,
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    const evaluate = (
      command: string,
      allow: string[],
      {
        directory = '',
        deny = [] as string[],
        ask = [] as string[],
        sandbox = false,
        byDefault = 'ask',
      } = {},
    ) => {
      const pm = new PermissionManager(
        {
          getPermissionsAllow: () => allow,
          getPermissionsDeny: () => deny,
          getPermissionsAsk: () => ask,
          getCwd: () => cwd,
          getProjectRoot: () => cwd,
          getShellExecutionSandbox: () => sandbox,
        },
        (file) => paths.isSubpath(cwd, file),
      );
      pm.initialize();
      return evaluatePermissionFlow(
        mockConfig({ getPermissionManager: () => pm }),
        mockInvocation({
          getDefaultPermission: vi.fn().mockResolvedValue(byDefault),
        }),
        toolName,
        directory ? { command, directory } : { command },
      );
    };
    const decide = async (...args: Parameters<typeof evaluate>) =>
      (await evaluate(...args)).finalPermission;

    function mockPatternInput(name: string, args: string[]) {
      const input = 'parsed-input';
      vi.spyOn(
        shellAst,
        'isShellCommandReadOnlyASTInDirectory',
      ).mockResolvedValue(true);
      vi.spyOn(shellAst, 'parseShellCommand').mockResolvedValue({
        rootNode: {
          type: 'command',
          childCount: args.length,
          childForFieldName: () => ({ text: name }),
          fieldNameForChild: () => 'argument',
          child: (i: number) => ({
            type: 'word',
            text: args[i],
            childCount: 0,
          }),
        },
        delete: vi.fn(),
      } as unknown as Awaited<ReturnType<typeof shellAst.parseShellCommand>>);
      vi.spyOn(semantics, 'shellWords').mockImplementation((text) =>
        text === input ? [name, ...args] : [text],
      );
      return input;
    }

    function mockGrepInput(count = false) {
      const label = 'label';
      const args = ['-e', '-f' + label, '-fpatterns', 'source'];
      if (count) args.unshift('-c');
      const input = mockPatternInput('grep', args);
      vi.spyOn(
        semantics,
        'extractShellOperationsAcrossCommand',
      ).mockImplementation(() =>
        semantics.extractShellArgumentOperations('grep', args, cwd),
      );
      return { input, label };
    }

    it('keeps parsed grep search text distinct from file operands', async () => {
      const { input } = mockGrepInput();
      const readable = new Set([
        cwd,
        path.join(cwd, 'source'),
        path.join(cwd, 'patterns'),
      ]);
      expect(
        await isUnpromptedShellRead(input, cwd, (p) => readable.has(p)),
      ).toBe(true);
    });

    it.each([false, true])('separates grep text, count=%s', async (count) => {
      const { input, label } = mockGrepInput(count);
      const allow = [`Shell(${input})`];
      expect(await decide(input, allow, { deny: [`Read(./${label})`] })).toBe(
        'allow',
      );
      for (const file of ['source', 'patterns']) {
        const rule = `Read(./${file})`;
        expect(await decide(input, allow, { deny: [rule] })).toBe('deny');
        expect(await evaluate(input, allow, { ask: [rule] })).toMatchObject({
          finalPermission: 'ask',
          pmForcedAsk: true,
        });
      }
    });

    it.each([
      ['grep', 'patterns'],
      ['rg', 'rules/patterns'],
      ['sed', 'patterns'],
      ['awk', 'rules/patterns'],
    ])('checks parsed pattern file operands for %s', async (name, operand) => {
      const input = mockPatternInput(name, ['-f' + operand]);
      const file = path.resolve(cwd, operand);
      const restriction = `Read(./${operand})`;
      const canRead = vi.fn((p: string) => p === cwd);
      expect(await isUnpromptedShellRead(input, cwd, canRead)).toBe(false);
      expect(canRead.mock.calls.map(([p]) => p)).toContain(file);
      canRead.mockImplementation((p) => p === cwd || p === file);
      expect(await isUnpromptedShellRead(input, cwd, canRead)).toBe(true);
      expect(await decide(input, [restriction])).toBe('allow');
      expect(await decide(input, [restriction], { sandbox: true })).toBe('ask');

      const allow = [`Shell(${input})`];
      expect(await decide(input, allow, { deny: [restriction] })).toBe('deny');
      expect(
        await evaluate(input, allow, { ask: [restriction] }),
      ).toMatchObject({
        finalPermission: 'ask',
        pmForcedAsk: true,
      });
    });

    it.each([false, true])(
      'checks parsed comparison inputs after a directory change (intermediate segment: %s)',
      async (intermediate) => {
        const input = 'parsed-list';
        const segments = [
          'cd',
          ...(intermediate ? ['stage'] : []),
          'comparison',
        ];
        let directory = semantics.shellWords("'文档'");
        const files = ['first', 'second'];
        const allow = segments.map((segment) => `Shell(${segment})`);
        const first = 'Read(./文档/first)';
        const second = 'Read(./文档/second)';
        vi.spyOn(rules, 'splitCompoundCommand').mockImplementation((text) =>
          text === input ? segments : [text],
        );
        vi.spyOn(rules, 'splitCompoundCommandSegments').mockImplementation(
          (text) =>
            (text === input ? segments : [text]).map(
              (command, index, list) => ({
                command,
                terminator: index < list.length - 1 ? '&&' : '',
              }),
            ),
        );
        vi.spyOn(
          semantics,
          'extractShellOperationsAcrossCommand',
        ).mockImplementation(() => []);
        vi.spyOn(semantics, 'shellWords').mockImplementation((text) => {
          if (text === 'cd') return ['cd', ...directory];
          if (text === 'comparison')
            return ['git', 'diff', '--no-index', ...files];
          return [text];
        });

        expect(await decide(input, allow, { deny: ['Read(./first)'] })).toBe(
          'allow',
        );
        expect(
          await evaluate(input, allow, { deny: [second], ask: [first] }),
        ).toMatchObject({
          finalPermission: 'deny',
          denyMessage: expect.stringContaining(second),
        });
        expect(await evaluate(input, allow, { ask: [first] })).toMatchObject({
          finalPermission: 'ask',
          pmForcedAsk: true,
        });
        directory = [];
        expect(await evaluate(input, allow, { deny: [first] })).toMatchObject({
          finalPermission: 'ask',
          pmForcedAsk: true,
        });
      },
    );

    it.each([
      diff,
      `git diff --no-index -- ${shared}/notes.txt README.md`,
      `git diff --stat --no-index ${shared}/notes.txt README.md`,
      `git grep --no-index foo ${shared}/notes.txt`,
    ])('honors Read for the outside input of %s', async (command) => {
      expect(await decide(command, [read])).toBe('allow');
      expect(await decide(command, [])).toBe('ask');
      expect(await decide(command, [`Read(${prefix}/other.txt)`])).toBe('ask');
      expect(await decide(command, [read], { sandbox: true })).toBe('ask');
      expect(await decide(command, [read], { deny: [read] })).toBe('deny');
    });

    it('keeps explicit Read restrictions ahead of a Git grant', async () => {
      const allow = [`Shell(${diff})`];
      expect(await decide(diff, allow)).toBe('allow');
      expect(
        await decide(diff, allow, { deny: [`Read(${prefix}/other.txt)`] }),
      ).toBe('allow');
      expect(await evaluate(diff, allow, { deny: [read] })).toMatchObject({
        finalPermission: 'deny',
        denyMessage: expect.stringContaining(read),
      });
      for (const grants of [[], allow, [read]]) {
        expect(await evaluate(diff, grants, { ask: [read] })).toMatchObject({
          finalPermission: 'ask',
          pmForcedAsk: true,
        });
      }
      expect(await evaluate(diff, [])).toMatchObject({
        finalPermission: 'ask',
        pmForcedAsk: false,
      });
    });

    it.each([
      ['src', 'src'],
      ['文档', '文档'],
      ['"文档"', '文档'],
    ])('checks Git inputs in %s', async (operand, dir) => {
      const comparison = 'git diff --no-index notes.txt README.md';
      const command = `cd ${operand} && ${comparison}`;
      const grants = [`Shell(cd ${dir})`, `Shell(${comparison})`];
      const original = 'Read(./notes.txt)';
      const actual = `Read(./${dir}/notes.txt)`;
      const second = `Read(/${dir}/README.md)`;

      expect(
        await evaluate(command, grants, { deny: [original] }),
      ).toMatchObject({ finalPermission: 'allow', pmExplicitAllow: true });
      expect(await decide(command, grants, { ask: [original] })).toBe('allow');
      expect(await decide(command, [], { deny: [original] })).toBe('ask');
      expect(
        await decide(command, [], { deny: [original], sandbox: true }),
      ).toBe('ask');
      expect(await decide(`cd "$DIR" && ${comparison}`, [read])).toBe('ask');
      expect(await evaluate(command, grants, { ask: [actual] })).toMatchObject({
        finalPermission: 'ask',
        pmForcedAsk: true,
      });
      expect(
        await evaluate(command, grants, { deny: [actual, original] }),
      ).toMatchObject({
        finalPermission: 'deny',
        denyMessage: expect.stringContaining(actual),
      });
      expect(
        await decide(command, grants, { ask: [actual], deny: [second] }),
      ).toBe('deny');
    });

    it('checks both files after the Git option terminator', async () => {
      const command = `git diff --no-index -- ${shared}/notes.txt ${shared}/other.txt`;
      const notes = `Read(${prefix}/notes.txt)`;
      const other = `Read(${prefix}/other.txt)`;
      expect(await decide(command, [notes])).toBe('ask');
      expect(await decide(command, [read], { deny: [other] })).toBe('deny');
      expect(await decide(command, [], { deny: [notes] })).toBe('deny');
      expect(await decide(command, [], { deny: [other] })).toBe('deny');
      expect(await decide(command, [], { ask: [notes], deny: [other] })).toBe(
        'deny',
      );
    });

    it('does not treat literal output in the workspace as a file read', async () => {
      const display = 'echo hello';
      for (const rule of ['Read', 'Read(./**)']) {
        expect(
          await decide(display, [], { deny: [rule], byDefault: 'allow' }),
        ).toBe('allow');
        expect(
          await decide(display, [], { ask: [rule], byDefault: 'allow' }),
        ).toBe('allow');
      }
      expect(await decide(display, [], { deny: ['Read'], sandbox: true })).toBe(
        'ask',
      );
      expect(await decide('ls', [], { deny: ['Read'] })).toBe('deny');
      expect(await decide(cat, [], { deny: ['Read'] })).toBe('deny');
      expect(
        await decide(display, [read], { directory: '/mock/elsewhere' }),
      ).toBe('ask');
    });

    it('distinguishes literal output from reads in a workspace subdirectory', async () => {
      const directory = path.join(cwd, 'src');
      const options = { directory, byDefault: 'allow', deny: ['Read'] };
      expect(await decide('echo hello', [], options)).toBe('allow');
      expect(
        await decide('echo hello', [], {
          directory,
          ask: ['Read'],
          byDefault: 'allow',
        }),
      ).toBe('allow');
      expect(await decide('ls', [], options)).toBe('deny');
      expect(await decide('cat notes.txt', [], options)).toBe('deny');
      expect(
        await decide('echo hello', [], {
          directory,
          deny: ['Read'],
          sandbox: true,
        }),
      ).toBe('ask');

      const resolve = (p: string) => (p === directory ? shared : p);
      vi.mocked(workspace.resolveWorkspacePath).mockImplementation(resolve);
      vi.mocked(paths.realpathNearestExisting).mockImplementation(resolve);
      expect(await decide('echo hello', [], options)).toBe('deny');
    });

    it.each(['ls', 'pwd'])(
      'checks the working directory of %s without file operands',
      async (command) => {
        const directory = path.resolve('/mock/elsewhere');
        expect(await decide(command, [], { directory })).toBe('ask');
        expect(await decide(command, [read], { directory })).toBe('ask');
        expect(await decide(command, [read], { directory: shared })).toBe(
          'allow',
        );
        expect(await decide(command, [read])).toBe('allow');
      },
    );

    it('covers a redirected and piped command, and lets a Read deny win', async () => {
      const allow = ['Shell(cat *)'];
      expect(await decide(`cd src && ${cat} 2>&1 | head -5`, allow)).toBe(
        'allow',
      );
      expect(await decide(`cd src && ${cat}`, allow, { deny: [read] })).toBe(
        'deny',
      );
    });

    it('leaves a wrapped command to the default of the tool', async () => {
      const options = { byDefault: 'allow' as const };
      expect(await decide('bash -c "ls"', [read], options)).toBe('allow');
    });

    it('matches relative Read rules from the invocation directory', async () => {
      const directory = path.join(cwd, 'src');
      const relative = 'Read(../../shared/**)';
      expect(await decide(cat, [relative], { directory })).toBe('allow');
      expect(await decide(cat, [read], { directory })).toBe('allow');
      expect(await decide(cat, [relative])).toBe('ask');
      expect(await decide(cat, [read], { directory, deny: [relative] })).toBe(
        'deny',
      );
    });

    it('checks what an allowed cd and a repeated command leave uncovered', async () => {
      const allow = ['Shell(cd *)', 'Shell(cat notes.txt)'];
      const outside = `cd ${shared} && cat notes.txt`;
      expect(await decide(outside, allow)).toBe('allow');
      expect(await decide(`${outside} && cat b.txt`, allow)).toBe('ask');
      expect(await decide(`${outside} && ls`, allow)).toBe('ask');
      expect(
        await decide(`cd src && cat notes.txt && wc -l ${shared}/a`, allow),
      ).toBe('ask');
    });

    it.each([
      cat,
      `ls ${shared}/`,
      `wc -l < ${shared}/notes.txt`,
      'cat ../../shared/notes.txt',
      `grep -f${shared}/notes.txt a.txt`,
    ])('keeps a Shell grant scoped to %s after cd', async (segment) => {
      const compound = `cd src && ${segment}`;
      const allow = [`Shell(${segment})`];
      expect(await decide(compound, allow)).toBe('allow');
      expect(await decide(compound, [])).toBe('ask');
      expect(await decide(compound, allow, { sandbox: true })).toBe('ask');
      expect(
        await decide(`${compound} && cat ${shared}/other.txt`, allow),
      ).toBe('ask');

      // A Shell rule covers its command alike with and without the cd.
      vi.mocked(paths.realpathNearestExisting).mockImplementation((file) =>
        file.replace(path.resolve(shared), path.resolve('/mock/other')),
      );
      expect(await decide(segment, allow)).toBe('allow');
      expect(await decide(compound, allow)).toBe('allow');
    });
  },
);

describe('unattended shell file permissions', () => {
  const restricted = [
    ToolNames.EDIT,
    ToolNames.NOTEBOOK_EDIT,
    ToolNames.WRITE_FILE,
  ];
  const session = (allow: string[], permissionsAllowOnly = restricted) => {
    const config = mockConfig({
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
    return { config, pm };
  };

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

  it.each([{ allowOnly: [] }, { allowOnly: restricted }])(
    'asks when an allowed command carries a read outside the workspace (%#)',
    async ({ allowOnly }) => {
      const { config, pm } = session(['Shell(npm test)'], allowOnly);
      Object.assign(config, readableWorkspace('/test'));
      expect(await pm.isCommandAllowed('npm test && cat a.txt')).toBe('allow');
      expect(await pm.isCommandAllowed('npm test && cat /other/a.txt')).toBe(
        'ask',
      );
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
