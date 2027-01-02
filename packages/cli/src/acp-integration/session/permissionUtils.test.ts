/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import { RequestError } from '@agentclientprotocol/sdk';
import {
  buildPermissionRequestContent,
  interactionMetaFields,
  permissionFailureHint,
  requestPermissionWithAbort,
  resolvePermissionOutcome,
  toPermissionOptions,
} from './permissionUtils.js';

describe('permissionUtils', () => {
  it.each(['allow_session_workspace', 'allow_session_directory'])(
    'requires %s to be offered and confirms the tool only once',
    (optionId) => {
      const response = { outcome: { outcome: 'selected' as const, optionId } };
      const details = {
        type: 'info' as const,
        title: 'Read',
        prompt: 'Read?',
        onConfirm: vi.fn(),
      };
      expect(() => resolvePermissionOutcome(response, [], details)).toThrow(
        'unoffered option',
      );
      expect(
        resolvePermissionOutcome(
          response,
          [{ optionId, kind: 'allow_always', name: 'Session' }],
          details,
        ),
      ).toEqual({
        outcome: ToolConfirmationOutcome.ProceedOnce,
        grantSessionAccess: true,
      });
    },
  );

  describe('toPermissionOptions', () => {
    it.each([
      { type: 'exec', command: 'git log $(date)', rootCommand: 'git' },
      { type: 'info', prompt: 'Continue?' },
      {
        type: 'mcp',
        serverName: 'server',
        toolName: 'tool',
        toolDisplayName: 'Tool',
      },
    ] as const)(
      'omits persistent choices for explicit empty rules in $type',
      (details) => {
        const confirmation = {
          ...details,
          title: 'Confirm operation',
          onConfirm: async () => undefined,
        };
        const options = toPermissionOptions({
          ...confirmation,
          permissionRules: [],
        });
        expect(options.map((option) => option.kind)).toEqual([
          'allow_once',
          'reject_once',
        ]);
        expect(
          toPermissionOptions(confirmation).some(
            (option) => option.kind === 'allow_always',
          ),
        ).toBe(true);
      },
    );

    it('uses permissionRules for exec always-allow labels when available', () => {
      const options = toPermissionOptions({
        type: 'exec',
        title: 'Confirm Shell Command',
        command: 'git add package.json',
        rootCommand: 'git',
        permissionRules: ['Bash(git add *)'],
        onConfirm: async () => undefined,
      });

      expect(options).toContainEqual(
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.ProceedAlwaysProject,
          name: 'Always Allow in project: git add *',
        }),
      );
      expect(options).toContainEqual(
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.ProceedAlwaysUser,
          name: 'Always Allow for user: git add *',
        }),
      );
    });

    it('returns plan options with RestorePrevious including prePlanMode', () => {
      const options = toPermissionOptions({
        type: 'plan',
        title: 'Would you like to proceed?',
        plan: 'Test plan',
        prePlanMode: 'yolo',
        onConfirm: async () => undefined,
      });

      expect(options).toHaveLength(4);
      expect(options[0]).toMatchObject({
        optionId: ToolConfirmationOutcome.RestorePrevious,
        name: 'Yes, restore previous mode (yolo)',
        kind: 'allow_once',
      });
      expect(options[1]).toMatchObject({
        optionId: ToolConfirmationOutcome.ProceedAlways,
        name: 'Yes, and auto-accept edits',
      });
      expect(options[2]).toMatchObject({
        optionId: ToolConfirmationOutcome.ProceedOnce,
        name: 'Yes, and manually approve edits',
      });
      expect(options[3]).toMatchObject({
        optionId: ToolConfirmationOutcome.Cancel,
        name: 'No, keep planning (esc)',
      });
    });

    it('requires a daemon approval id for an offered plan sub-session', () => {
      const details = {
        type: 'plan' as const,
        title: 'Approve?',
        plan: 'Approved',
        canExecuteInSubSession: true,
        onConfirm: vi.fn(),
      };
      const options = toPermissionOptions(details);
      const outcome = {
        outcome: 'selected' as const,
        optionId: 'execute_in_sub_session',
      };
      expect(options[1]).toMatchObject({
        optionId: outcome.optionId,
        kind: 'allow_once',
      });
      expect(() =>
        resolvePermissionOutcome({ outcome }, options, details),
      ).toThrow('Missing sub-session');
      const response = { outcome, _meta: { planApprovalId: 'req' } };
      expect(resolvePermissionOutcome(response, options, details)).toEqual({
        outcome: ToolConfirmationOutcome.RestorePrevious,
        planApprovalId: 'req',
      });
      const ordinary = toPermissionOptions({
        ...details,
        canExecuteInSubSession: false,
      });
      expect(() =>
        resolvePermissionOutcome(response, ordinary, details),
      ).toThrow('unoffered option');
    });

    it('defaults prePlanMode to "default" when not provided in plan options', () => {
      const options = toPermissionOptions({
        type: 'plan',
        title: 'Would you like to proceed?',
        plan: 'Test plan',
        onConfirm: async () => undefined,
      });

      expect(options[0]).toMatchObject({
        optionId: ToolConfirmationOutcome.RestorePrevious,
        name: 'Yes, restore previous mode (default)',
      });
    });

    it('falls back to rootCommand when exec permissionRules are unavailable', () => {
      const options = toPermissionOptions({
        type: 'exec',
        title: 'Confirm Shell Command',
        command: 'git add package.json',
        rootCommand: 'git',
        onConfirm: async () => undefined,
      });

      expect(options).toContainEqual(
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.ProceedAlwaysProject,
          name: 'Always Allow in project: git',
        }),
      );
    });

    it('offers switch-to-Default before Reject and hides persistent choices', () => {
      const options = toPermissionOptions({
        type: 'exec',
        title: 'Confirm Shell Command',
        command: 'touch /tmp/marker',
        rootCommand: 'touch',
        autoModeFallback: {
          reason: 'classifier_unavailable',
          message: 'Classifier unavailable.',
        },
        onConfirm: async () => undefined,
      });

      expect(options).toEqual([
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.ProceedOnce,
          kind: 'allow_once',
        }),
        {
          optionId: ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
          name: 'Switch to Default Mode and allow once (recommended)',
          kind: 'allow_once',
        },
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.Cancel,
          kind: 'reject_once',
        }),
      ]);
    });

    it('offers switch-to-Default after consecutive classifier failures', () => {
      const options = toPermissionOptions({
        type: 'exec',
        title: 'Confirm Shell Command',
        command: 'touch /tmp/marker',
        rootCommand: 'touch',
        autoModeFallback: {
          reason: 'consecutive_unavailable',
          message: 'Auto Mode could not classify consecutive actions.',
        },
        onConfirm: async () => undefined,
      });

      expect(options).toContainEqual({
        optionId: ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
        name: 'Switch to Default Mode and allow once (recommended)',
        kind: 'allow_once',
      });
    });

    it.each(['classifier_unavailable', 'consecutive_unavailable'] as const)(
      'keeps Plan active for %s',
      (reason) => {
        const options = toPermissionOptions({
          type: 'exec',
          title: 'Run',
          command: 'ls',
          rootCommand: 'ls',
          autoModeFallback: {
            reason,
            message: 'Classifier unavailable.',
            inPlan: true,
          },
          onConfirm: vi.fn(),
        });
        expect(options.map((option) => option.optionId)).toEqual([
          ToolConfirmationOutcome.ProceedOnce,
          ToolConfirmationOutcome.Cancel,
        ]);
      },
    );

    it('forwards Plan context without changing the ACP fallback reason', () => {
      const message =
        "Auto Mode couldn't classify this action (timeout). Review it manually.";
      const content = buildPermissionRequestContent({
        type: 'info',
        title: 'Search',
        prompt: 'docs',
        autoModeFallback: {
          reason: 'classifier_unavailable',
          inPlan: true,
          message,
          detail: 'timeout',
        },
        onConfirm: vi.fn(),
      });
      expect(content[0]).toMatchObject({
        content: {
          text: message,
          _meta: {
            autoModeFallback: {
              reason: 'classifier_unavailable',
              inPlan: true,
              detail: 'timeout',
            },
          },
        },
      });
    });

    it('keeps blocked retries in Auto Mode and hides persistent choices', () => {
      const options = toPermissionOptions({
        type: 'exec',
        title: 'Confirm Shell Command',
        command: 'touch /tmp/marker',
        rootCommand: 'touch',
        autoModeFallback: {
          reason: 'classifier_blocked_retry',
          message: 'This exact action was previously blocked.',
        },
        onConfirm: async () => undefined,
      });

      expect(options).toEqual([
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.ProceedOnce,
          kind: 'allow_once',
        }),
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.Cancel,
          kind: 'reject_once',
        }),
      ]);
    });

    it('can hide project persistence while keeping user persistence', () => {
      const options = toPermissionOptions(
        {
          type: 'exec',
          title: 'Confirm Shell Command',
          command: 'git status',
          rootCommand: 'git',
          permissionRules: ['Bash(git status)'],
          onConfirm: async () => undefined,
        },
        false,
        {
          allowProjectPersistence: false,
          allowUserPersistence: true,
        },
      );

      expect(options).not.toContainEqual(
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.ProceedAlwaysProject,
        }),
      );
      expect(options).toContainEqual(
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.ProceedAlwaysUser,
        }),
      );
    });

    it('keeps one-shot and always-allow options on edit approvals', () => {
      const options = toPermissionOptions({
        type: 'edit',
        title: 'Confirm edit',
        fileName: 'a.txt',
        filePath: '/tmp/a.txt',
        fileDiff: 'diff',
        originalContent: 'a',
        newContent: 'b',
        onConfirm: async () => undefined,
      });

      // Both kinds must stay present and in this wire order: the web-shell
      // native Accept path selects by kind preference (allow_once first), so
      // a missing allow_once would escalate a single Accept into
      // "Allow All Edits".
      expect(options).toEqual([
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.ProceedAlways,
          name: 'Allow All Edits',
          kind: 'allow_always',
        }),
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.ProceedOnce,
          kind: 'allow_once',
        }),
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.Cancel,
          kind: 'reject_once',
        }),
      ]);
    });
  });

  describe('interactionMetaFields', () => {
    it('identifies ask_user_question requests and preserves their questions', () => {
      const questions = [
        {
          header: 'Continue?',
          question: 'Continue?',
          options: [{ label: 'Continue', description: 'Proceed.' }],
        },
      ];

      expect(
        interactionMetaFields({
          type: 'ask_user_question',
          title: 'Question',
          questions,
          onConfirm: async () => undefined,
        }),
      ).toEqual({
        qwenInteractionKind: 'user_question',
        qwenQuestions: questions,
      });
    });

    it('does not add interaction metadata for permission requests', () => {
      expect(
        interactionMetaFields({
          type: 'info',
          title: 'Need permission',
          prompt: 'Allow?',
          onConfirm: async () => undefined,
        }),
      ).toEqual({});
    });
  });

  it('forwards the complete plain-text Goal approval prompt', () => {
    const prompt = 'Replace the paused Goal?\n\nOutcome: fix **all** tests.';
    expect(
      buildPermissionRequestContent({
        type: 'info',
        title: 'Set this as the session Goal?',
        prompt,
        renderPromptAsPlainText: true,
        onConfirm: async () => undefined,
      }),
    ).toEqual([{ type: 'content', content: { type: 'text', text: prompt } }]);
  });

  it('preserves the existing content contract for other info approvals', () => {
    expect(
      buildPermissionRequestContent({
        type: 'info',
        title: 'Confirm',
        prompt: 'Existing informational prompt',
        onConfirm: async () => undefined,
      }),
    ).toEqual([]);
  });

  it('forwards explicit execution approval details without changing other exec approvals', () => {
    const confirmation = {
      type: 'exec' as const,
      title: 'Delegate to another workspace',
      command: 'Summarize the README.\nInclude the version.',
      rootCommand: 'create_sub_session',
      onConfirm: async () => undefined,
    };
    const approvalText = `Workspace: "/repos/b"\n\n${confirmation.command}`;
    expect(
      buildPermissionRequestContent({ ...confirmation, approvalText }),
    ).toEqual([
      { type: 'content', content: { type: 'text', text: approvalText } },
    ]);
    expect(buildPermissionRequestContent(confirmation)).toEqual([]);
  });

  it('places warnings before edit diff content', () => {
    const content = buildPermissionRequestContent({
      type: 'edit',
      title: 'Confirm edit',
      fileName: 'a.txt',
      filePath: '/tmp/a.txt',
      fileDiff: 'diff',
      originalContent: 'a',
      newContent: 'b',
      warnings: ['Unknown safety', 'Exact shell command: sed -i s/a/b/ a.txt'],
      onConfirm: async () => undefined,
    });

    expect(content.map((item) => item.type)).toEqual([
      'content',
      'content',
      'diff',
    ]);
    expect(content[0]).toMatchObject({
      content: { text: 'Unknown safety' },
    });
  });

  it('tags only the AUTO guidance and keeps plain text for older clients', () => {
    const message =
      'Auto mode reached its session denial limit (reason). Review it manually.';
    const content = buildPermissionRequestContent({
      type: 'exec',
      title: 'Run',
      command: 'test',
      rootCommand: 'test',
      warnings: [message],
      autoModeFallback: { reason: 'total_denial', message, detail: 'reason' },
      onConfirm: async () => undefined,
    });
    expect(content).toEqual([
      {
        type: 'content',
        content: {
          type: 'text',
          text: message,
          _meta: {
            autoModeFallback: { reason: 'total_denial', detail: 'reason' },
          },
        },
      },
      { type: 'content', content: { type: 'text', text: message } },
    ]);
  });

  it('keeps legacy classifier guidance untagged before other content', () => {
    const message =
      'Auto mode reached its session denial limit (timeout). Review it manually.';
    const content = buildPermissionRequestContent({
      type: 'edit',
      title: 'Confirm edit',
      fileName: 'a.txt',
      filePath: '/tmp/a.txt',
      fileDiff: 'diff',
      originalContent: 'a',
      newContent: 'b',
      warnings: ['Existing warning'],
      autoModeFallback: { reason: 'total_denial', message },
      onConfirm: async () => undefined,
    });

    expect(content.map((item) => item.type)).toEqual([
      'content',
      'content',
      'diff',
    ]);
    expect(content[0]).toEqual({
      type: 'content',
      content: { type: 'text', text: message },
    });
  });

  it('only offers reusable hook decisions for pinned inputs unless a rule forces a prompt', () => {
    const details = {
      type: 'info' as const,
      title: 'Skill',
      prompt: 'Review hooks',
      permissionRules: [],
      onConfirm: async () => undefined,
    };
    const hasAlways = (canTrustSkillHooks: boolean, forced = false) =>
      toPermissionOptions({ ...details, canTrustSkillHooks }, forced).some(
        (option) => option.kind === 'allow_always',
      );
    expect(hasAlways(true)).toBe(true);
    expect(hasAlways(false)).toBe(false);
    expect(hasAlways(true, true)).toBe(false);
  });

  it('accepts only an option that was actually offered', () => {
    const details = {
      type: 'exec' as const,
      title: 'Confirm shell',
      command: 'python script.py',
      rootCommand: 'python',
      hideAlwaysAllow: true,
      onConfirm: async () => undefined,
    };
    const options = toPermissionOptions(details);
    expect(
      resolvePermissionOutcome(
        {
          outcome: {
            outcome: 'selected',
            optionId: ToolConfirmationOutcome.ProceedOnce,
          },
        },
        options,
        details,
      ),
    ).toMatchObject({ outcome: ToolConfirmationOutcome.ProceedOnce });
    expect(() =>
      resolvePermissionOutcome(
        {
          outcome: {
            outcome: 'selected',
            optionId: ToolConfirmationOutcome.ProceedAlwaysProject,
          },
        },
        options,
        details,
      ),
    ).toThrow('unoffered option');
  });

  it('aborts permission requests and ignores late settlement', async () => {
    let resolveRequest: ((value: never) => void) | undefined;
    const client = {
      requestPermission: vi.fn(
        () =>
          new Promise<never>((resolve) => {
            resolveRequest = resolve;
          }),
      ),
    };
    const controller = new AbortController();
    const request = requestPermissionWithAbort(
      client as never,
      { sessionId: 'session', options: [], toolCall: {} as never },
      controller.signal,
    );
    controller.abort();
    await expect(request).rejects.toThrow('aborted');
    resolveRequest?.({} as never);
  });

  describe('permissionFailureHint', () => {
    const reason = 'Workspace is already registered as "Saved Name".';
    const data = { errorKind: 'desktop_project_request', hint: reason };

    it('reads back the reason the log-safe channel kept in data.hint', () => {
      expect(
        permissionFailureHint(new RequestError(-32602, 'Invalid params', data)),
      ).toBe(`: ${reason}`);
    });

    it('does not repeat a reason an unguarded channel left in the message', () => {
      expect(
        permissionFailureHint(RequestError.invalidParams(data, reason)),
      ).toBe('');
    });

    it('adds nothing when the rejection carries no safe hint', () => {
      expect(permissionFailureHint(new Error('ACP host disconnected'))).toBe(
        '',
      );
      expect(permissionFailureHint({ data: { hint: '' } })).toBe('');
      expect(permissionFailureHint({ data: { hint: 42 } })).toBe('');
      expect(permissionFailureHint({})).toBe('');
      expect(permissionFailureHint('disconnected')).toBe('');
      expect(permissionFailureHint(null)).toBe('');
    });
  });
});
