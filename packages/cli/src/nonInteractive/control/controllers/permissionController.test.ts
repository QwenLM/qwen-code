/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { InputFormat } from '@qwen-code/qwen-code-core/output/types.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import type {
  AgentApprovalRequestEvent,
  WorkflowApproval,
} from '@qwen-code/qwen-code-core';
import { createMinimalSettings } from '../../../config/settings.js';
import type { StreamJsonOutputAdapter } from '../../io/StreamJsonOutputAdapter.js';
import type { IControlContext } from '../ControlContext.js';
import type { IPendingRequestRegistry } from './baseController.js';
import { PermissionController } from './permissionController.js';

function createContext(canUseToolTimeoutMs?: number): IControlContext {
  const abortController = new AbortController();

  return {
    config: {
      getDebugMode: vi.fn().mockReturnValue(false),
      getInputFormat: vi.fn().mockReturnValue(InputFormat.STREAM_JSON),
      getWorkflowRunRegistry: vi.fn(),
      setApprovalMode: vi.fn(),
    } as unknown as IControlContext['config'],
    streamJson: {
      send: vi.fn(),
    } as unknown as StreamJsonOutputAdapter,
    sessionId: 'test-session-id',
    abortSignal: abortController.signal,
    debugMode: false,
    settings: createMinimalSettings(),
    permissionMode: 'default',
    sdkCanUseToolTimeoutMs: canUseToolTimeoutMs,
    sdkMcpServers: new Set<string>(),
    mcpClients: new Map(),
    inputClosed: false,
  };
}

function createRegistry(): IPendingRequestRegistry {
  return {
    registerIncomingRequest: vi.fn(),
    deregisterIncomingRequest: vi.fn(),
    registerOutgoingRequest: vi.fn(),
    deregisterOutgoingRequest: vi.fn(),
  };
}

describe('PermissionController', () => {
  it.each([
    [ApprovalMode.PLAN, 'allow'],
    [ApprovalMode.DEFAULT, 'deny'],
    [ApprovalMode.AUTO_EDIT, 'allow'],
    [ApprovalMode.AUTO, 'allow'],
    [ApprovalMode.YOLO, 'allow'],
  ] as const)(
    'checks %s permission mode for can_use_tool',
    async (mode, behavior) => {
      const context = createContext();
      context.permissionMode = mode;
      const controller = new PermissionController(
        context,
        createRegistry(),
        'PermissionController',
      );

      await expect(
        controller.handleRequest(
          {
            subtype: 'can_use_tool',
            tool_name: 'read_file',
            tool_use_id: `tool-${mode}`,
            input: {},
            permission_suggestions: null,
            blocked_path: null,
          },
          `request-${mode}`,
        ),
      ).resolves.toMatchObject({
        subtype: 'can_use_tool',
        behavior,
      });
    },
  );

  it('keeps the control context unescalated when the trust gate refuses a mode change', async () => {
    const context = createContext();
    const trustGateError = new Error(
      'Cannot enable privileged approval modes in an untrusted folder.',
    );
    trustGateError.name = 'TrustGateError';
    vi.mocked(context.config.setApprovalMode).mockImplementation(() => {
      throw trustGateError;
    });
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );

    await expect(
      controller.handleRequest(
        { subtype: 'set_permission_mode', mode: 'yolo' },
        'request-trust-gate',
      ),
    ).rejects.toThrow('Cannot enable privileged approval modes');

    // The refused escalation must not leave the context certifying `allow`:
    // core Config is still in DEFAULT and the host was told it failed.
    expect(context.permissionMode).toBe('default');

    await expect(
      controller.handleRequest(
        {
          subtype: 'can_use_tool',
          tool_name: 'read_file',
          tool_use_id: 'tool-after-refused-escalation',
          input: {},
          permission_suggestions: null,
          blocked_path: null,
        },
        'request-after-refused-escalation',
      ),
    ).resolves.toMatchObject({
      subtype: 'can_use_tool',
      behavior: 'deny',
    });
  });

  it('round-trips workflow approval through can_use_tool with updated input', async () => {
    const context = createContext(120_000);
    const resolvePendingApproval = vi.fn().mockResolvedValue(true);
    vi.mocked(context.config.getWorkflowRunRegistry).mockReturnValue({
      resolvePendingApproval,
    } as unknown as ReturnType<
      IControlContext['config']['getWorkflowRunRegistry']
    >);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    const updatedInput = { command: 'echo safe' };
    const sendControlRequest = vi
      .spyOn(controller, 'sendControlRequest')
      .mockResolvedValue({
        subtype: 'success',
        request_id: 'request-workflow',
        response: { behavior: 'allow', updatedInput },
      });
    const approval = {
      approvalId: 'wfap_1',
      name: 'run_shell_command',
      confirmationDetails: {
        type: 'exec',
        title: 'Run command',
        command: 'echo unsafe',
        rootCommand: 'echo',
      },
    } as WorkflowApproval;
    const approvalSignal = new AbortController().signal;

    await controller.handleWorkflowApproval(
      'wf_1',
      approval,
      { command: 'echo unsafe' },
      approvalSignal,
    );

    expect(sendControlRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        subtype: 'can_use_tool',
        tool_name: 'run_shell_command',
        tool_use_id: 'wfap_1',
        input: { command: 'echo unsafe' },
        permission_suggestions: [
          expect.objectContaining({ type: 'allow' }),
          expect.objectContaining({ type: 'deny' }),
        ],
      }),
      120_000,
      expect.any(AbortSignal),
    );
    expect(resolvePendingApproval).toHaveBeenCalledWith(
      'wf_1',
      'wfap_1',
      ToolConfirmationOutcome.ProceedOnce,
      { updatedInput },
    );
  });

  it('cancels a workflow approval when the host channel times out', async () => {
    const context = createContext();
    const resolvePendingApproval = vi.fn().mockResolvedValue(true);
    vi.mocked(context.config.getWorkflowRunRegistry).mockReturnValue({
      resolvePendingApproval,
    } as unknown as ReturnType<
      IControlContext['config']['getWorkflowRunRegistry']
    >);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockRejectedValue(
      new Error('Control request timeout'),
    );

    await controller.handleWorkflowApproval(
      'wf_2',
      {
        approvalId: 'wfap_2',
        name: 'write_file',
        confirmationDetails: {
          type: 'info',
          title: 'Write file',
          prompt: 'Allow?',
        },
      } as WorkflowApproval,
      { path: '/tmp/test' },
      new AbortController().signal,
    );

    expect(resolvePendingApproval).toHaveBeenCalledWith(
      'wf_2',
      'wfap_2',
      ToolConfirmationOutcome.Cancel,
    );
  });

  it('cancels a workflow approval when the host denies it', async () => {
    const context = createContext();
    const resolvePendingApproval = vi.fn().mockResolvedValue(true);
    vi.mocked(context.config.getWorkflowRunRegistry).mockReturnValue({
      resolvePendingApproval,
    } as unknown as ReturnType<
      IControlContext['config']['getWorkflowRunRegistry']
    >);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'request-denied',
      response: { behavior: 'deny', updatedInput: { ignored: true } },
    });

    await controller.handleWorkflowApproval(
      'wf_3',
      {
        approvalId: 'wfap_3',
        name: 'read_file',
        confirmationDetails: {
          type: 'info',
          title: 'Read file',
          prompt: 'Allow?',
        },
      } as WorkflowApproval,
      { path: '/tmp/test' },
      new AbortController().signal,
    );

    expect(resolvePendingApproval).toHaveBeenCalledWith(
      'wf_3',
      'wfap_3',
      ToolConfirmationOutcome.Cancel,
      undefined,
    );
  });

  it('forwards the host deny message to the workflow subagent', async () => {
    const context = createContext();
    const resolvePendingApproval = vi.fn().mockResolvedValue(true);
    vi.mocked(context.config.getWorkflowRunRegistry).mockReturnValue({
      resolvePendingApproval,
    } as unknown as ReturnType<
      IControlContext['config']['getWorkflowRunRegistry']
    >);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'request-denied-message',
      response: { behavior: 'deny', message: 'Not allowed by policy' },
    });

    await controller.handleWorkflowApproval(
      'wf_deny_msg',
      {
        approvalId: 'wfap_deny_msg',
        name: 'read_file',
        confirmationDetails: {
          type: 'info',
          title: 'Read file',
          prompt: 'Allow?',
        },
      } as WorkflowApproval,
      { path: '/tmp/test' },
      new AbortController().signal,
    );

    expect(resolvePendingApproval).toHaveBeenCalledWith(
      'wf_deny_msg',
      'wfap_deny_msg',
      ToolConfirmationOutcome.Cancel,
      { cancelMessage: 'Not allowed by policy' },
    );
  });

  it('cancels a pending host request when the workflow approval is cleared', async () => {
    const context = createContext();
    const resolvePendingApproval = vi.fn().mockResolvedValue(false);
    vi.mocked(context.config.getWorkflowRunRegistry).mockReturnValue({
      resolvePendingApproval,
    } as unknown as ReturnType<
      IControlContext['config']['getWorkflowRunRegistry']
    >);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockImplementation(
      (_payload, _timeout, signal) =>
        new Promise((_, reject) => {
          signal?.addEventListener(
            'abort',
            () => reject(new Error('Request aborted')),
            { once: true },
          );
        }),
    );
    const approvalAbort = new AbortController();
    const request = controller.handleWorkflowApproval(
      'wf_cleared',
      {
        approvalId: 'wfap_cleared',
        name: 'read_file',
        confirmationDetails: {
          type: 'info',
          title: 'Read file',
          prompt: 'Allow?',
        },
      } as WorkflowApproval,
      { path: '/tmp/test' },
      approvalAbort.signal,
    );

    approvalAbort.abort();
    await request;

    expect(resolvePendingApproval).toHaveBeenCalledWith(
      'wf_cleared',
      'wfap_cleared',
      ToolConfirmationOutcome.Cancel,
    );
  });

  it('treats stream-json can_use_tool allow as explicit interaction without replacing the plan', async () => {
    const context = createContext();
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'request-plan',
      response: {
        behavior: 'allow',
        updatedInput: { plan: 'Host-replaced plan' },
      },
    });
    const onConfirm = vi.fn();
    const request = {
      callId: 'tool-call-plan',
      name: 'exit_plan_mode',
      args: { plan: 'Approved plan' },
    };

    controller.getToolCallUpdateCallback()([
      {
        status: 'awaiting_approval',
        request,
        invocation: {
          requiresUserInteraction: () => true,
        },
        confirmationDetails: {
          type: 'plan',
          title: 'Approve plan',
          plan: 'Approved plan',
          onConfirm,
        },
      } as never,
    ]);

    await vi.waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
      );
    });
    expect(request.args).toEqual({ plan: 'Approved plan' });
  });

  it('fails closed without an interactive SDK even in yolo mode', async () => {
    const context = createContext();
    vi.mocked(context.config.getInputFormat).mockReturnValue('text');
    context.permissionMode = 'yolo';
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    const onConfirm = vi.fn();

    controller.getToolCallUpdateCallback()([
      {
        status: 'awaiting_approval',
        request: {
          callId: 'tool-call-plan-no-sdk',
          name: 'exit_plan_mode',
          args: { plan: 'Plan' },
        },
        invocation: {
          requiresUserInteraction: () => true,
        },
        confirmationDetails: {
          type: 'plan',
          title: 'Approve plan',
          plan: 'Plan',
          onConfirm,
        },
      } as never,
    ]);

    await vi.waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.Cancel,
        expect.objectContaining({
          cancelMessage: expect.stringContaining('mode selector'),
        }),
      );
    });
  });

  it('explains when ask_user_question has no interactive SDK', async () => {
    const context = createContext();
    vi.mocked(context.config.getInputFormat).mockReturnValue('text');
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    const onConfirm = vi.fn();

    controller.getToolCallUpdateCallback()([
      {
        status: 'awaiting_approval',
        request: {
          callId: 'tool-call-question-no-sdk',
          name: 'ask_user_question',
          args: { questions: [] },
        },
        invocation: {
          requiresUserInteraction: () => true,
        },
        confirmationDetails: {
          type: 'ask_user_question',
          title: 'Please answer',
          onConfirm,
        },
      } as never,
    ]);

    await vi.waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel, {
        cancelMessage:
          'The host could not present the required approval for "ask_user_question".',
      });
    });
  });

  it('uses SDK canUseTool timeout for outgoing permission requests', async () => {
    const context = createContext(120_000);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    const sendControlRequest = vi
      .spyOn(controller, 'sendControlRequest')
      .mockResolvedValue({
        subtype: 'success',
        request_id: 'request-1',
        response: { behavior: 'allow' },
      });
    const onConfirm = vi.fn();

    controller.getToolCallUpdateCallback()([
      {
        status: 'awaiting_approval',
        request: {
          callId: 'tool-call-1',
          name: 'ask_user_question',
          args: { questions: [] },
        },
        confirmationDetails: {
          type: 'ask_user_question',
          title: 'Please answer',
          onConfirm,
        },
      },
    ]);

    await vi.waitFor(() => {
      expect(sendControlRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          subtype: 'can_use_tool',
          tool_name: 'ask_user_question',
        }),
        120_000,
        context.abortSignal,
      );
    });
    await vi.waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
      );
    });
  });

  it('binds an outgoing permission request to the turn that created it', async () => {
    const firstTurn = new AbortController();
    const secondTurn = new AbortController();
    let activeTurnSignal = firstTurn.signal;
    const context = {
      ...createContext(120_000),
      getActiveTurnAbortSignal: () => activeTurnSignal,
    } satisfies IControlContext;
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    let requestSignal: AbortSignal | undefined;
    vi.spyOn(controller, 'sendControlRequest').mockImplementation(
      (_payload, _timeout, signal) => {
        requestSignal = signal;
        return new Promise((_, reject) => {
          signal?.addEventListener(
            'abort',
            () => reject(new Error('Request aborted')),
            { once: true },
          );
        });
      },
    );
    const onConfirm = vi.fn();

    const updateToolCalls = controller.getToolCallUpdateCallback();
    activeTurnSignal = secondTurn.signal;
    updateToolCalls([
      {
        status: 'awaiting_approval',
        request: {
          callId: 'tool-call-turn-owned',
          name: 'run_shell_command',
          args: { command: 'sleep 10' },
        },
        confirmationDetails: {
          type: 'exec',
          title: 'Run command',
          onConfirm,
        },
      },
    ]);

    await vi.waitFor(() => {
      expect(requestSignal).toBeDefined();
    });
    firstTurn.abort();

    await vi.waitFor(() => {
      expect(requestSignal?.aborted).toBe(true);
      expect(onConfirm).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel, {
        cancelMessage: 'Error: Request aborted',
      });
    });
    expect(secondTurn.signal.aborted).toBe(false);
  });

  it('routes ask_user_question answers from updatedInput into the confirmation payload', async () => {
    const context = createContext(120_000);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    const answers = { '0': 'PostgreSQL', '1': 'REST' };
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'request-answers',
      response: {
        behavior: 'allow',
        updatedInput: { questions: [], answers },
      },
    });
    const onConfirm = vi.fn();
    const toolCall = {
      status: 'awaiting_approval',
      request: {
        callId: 'tool-call-answers',
        name: 'ask_user_question',
        args: { questions: [] } as Record<string, unknown>,
      },
      invocation: {
        requiresUserInteraction: () => true,
        canAutoApproveOnAllow: () => false,
      },
      confirmationDetails: {
        type: 'ask_user_question',
        title: 'Please answer',
        onConfirm,
      },
    };

    controller.getToolCallUpdateCallback()([toolCall]);

    await vi.waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers },
      );
    });
  });

  it('forwards host input for any interaction that opts out of bare auto-approval', async () => {
    const context = createContext(120_000);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'request-interactive-form',
      response: {
        behavior: 'allow',
        updatedInput: { choice: 'safe' },
      },
    });
    const onConfirm = vi.fn();
    const toolCall = {
      status: 'awaiting_approval',
      request: {
        callId: 'tool-call-interactive-form',
        name: 'interactive_form',
        args: { choice: 'original' } as Record<string, unknown>,
      },
      invocation: {
        requiresUserInteraction: () => true,
        canAutoApproveOnAllow: () => false,
      },
      confirmationDetails: {
        type: 'info',
        title: 'Choose',
        prompt: 'Choose a value',
        onConfirm,
      },
    };

    controller.getToolCallUpdateCallback()([toolCall as never]);

    await vi.waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { updatedInput: { choice: 'safe' } },
      );
    });
    expect(toolCall.request.args).toEqual({ choice: 'original' });
  });

  it('omits answers from the payload when updatedInput has none', async () => {
    const context = createContext(120_000);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'request-no-answers',
      response: {
        behavior: 'allow',
        updatedInput: { command: 'ls -a' },
      },
    });
    const onConfirm = vi.fn();

    controller.getToolCallUpdateCallback()([
      {
        status: 'awaiting_approval',
        request: {
          callId: 'tool-call-no-answers',
          name: 'run_shell_command',
          args: { command: 'ls' },
        },
        confirmationDetails: {
          type: 'exec',
          title: 'Run command',
          onConfirm,
        },
      },
    ]);

    await vi.waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { updatedInput: { command: 'ls -a' } },
      );
    });
  });

  it('does not promote a same-named answers field for non-ask_user_question tools', async () => {
    const context = createContext(120_000);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'request-foreign-answers',
      response: {
        behavior: 'allow',
        // A non-ask_user_question tool happens to carry an `answers` field;
        // it must not leak into the confirmation payload.
        updatedInput: { command: 'ls', answers: { '0': 'leak' } },
      },
    });
    const onConfirm = vi.fn();

    controller.getToolCallUpdateCallback()([
      {
        status: 'awaiting_approval',
        request: {
          callId: 'tool-call-foreign-answers',
          name: 'run_shell_command',
          args: { command: 'ls' },
        },
        confirmationDetails: {
          type: 'exec',
          title: 'Run command',
          onConfirm,
        },
      },
    ]);

    await vi.waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { updatedInput: { command: 'ls', answers: { '0': 'leak' } } },
      );
    });
    expect(onConfirm).not.toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      expect.objectContaining({ answers: expect.anything() }),
    );
  });

  it.each([
    ['the same input', { command: 'ls' }],
    ['an empty object', {}],
    ['null', null],
  ])('confirms the call as it is for %s', async (_label, updatedInput) => {
    const controller = new PermissionController(
      createContext(),
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'request-unchanged',
      response: { behavior: 'allow', updatedInput },
    });
    const onConfirm = vi.fn();

    controller.getToolCallUpdateCallback()([
      {
        status: 'awaiting_approval',
        request: {
          callId: 'tool-call-unchanged',
          name: 'run_shell_command',
          args: { command: 'ls', directory: undefined },
        },
        confirmationDetails: { type: 'exec', title: 'Run command', onConfirm },
      },
    ]);

    await vi.waitFor(() => expect(onConfirm).toHaveBeenCalled());
    expect(onConfirm.mock.calls).toEqual([
      [ToolConfirmationOutcome.ProceedOnce],
    ]);
  });

  it.each([[['ls']], ['ls'], [false]])(
    'declines the call when updatedInput is %j',
    async (updatedInput) => {
      const controller = new PermissionController(
        createContext(),
        createRegistry(),
        'PermissionController',
      );
      vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
        subtype: 'success',
        request_id: 'request-invalid',
        response: { behavior: 'allow', updatedInput },
      });
      const respond = vi.fn().mockResolvedValue(undefined);

      await controller.handleTeammateApproval({
        teammateName: 'worker',
        callId: 'call-1',
        toolName: 'run_shell_command',
        toolInput: { command: 'ls' },
        respond,
        timestamp: 1,
      });

      expect(respond.mock.calls).toEqual([
        [
          ToolConfirmationOutcome.Cancel,
          { cancelMessage: expect.stringContaining('updatedInput') },
        ],
      ]);
    },
  );

  it.each([
    ['answers is an array', { questions: [], answers: ['x'] }, undefined],
    ['answers is null', { questions: [], answers: null }, undefined],
    ['answers is an empty object', { questions: [], answers: {} }, {}],
  ])(
    'omits answers from the payload when %s',
    async (_desc, updatedInput, expectedAnswers) => {
      const context = createContext(120_000);
      const controller = new PermissionController(
        context,
        createRegistry(),
        'PermissionController',
      );
      vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
        subtype: 'success',
        request_id: 'request-guard',
        response: { behavior: 'allow', updatedInput },
      });
      const onConfirm = vi.fn();

      controller.getToolCallUpdateCallback()([
        {
          status: 'awaiting_approval',
          request: {
            callId: 'tool-call-guard',
            name: 'ask_user_question',
            args: { questions: [] },
          },
          confirmationDetails: {
            type: 'ask_user_question',
            title: 'Please answer',
            onConfirm,
          },
        },
      ]);

      await vi.waitFor(() => {
        expect(onConfirm).toHaveBeenCalled();
      });

      const [outcome, payload] = onConfirm.mock.calls[0];
      expect(outcome).toBe(ToolConfirmationOutcome.ProceedOnce);
      expect(payload).toEqual(expectedAnswers && { answers: expectedAnswers });
    },
  );

  it('uses default timeout when SDK canUseTool timeout is undefined', async () => {
    const context = createContext(); // undefined timeout
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    const sendControlRequest = vi
      .spyOn(controller, 'sendControlRequest')
      .mockResolvedValue({
        subtype: 'success',
        request_id: 'request-2',
        response: { behavior: 'allow' },
      });
    const onConfirm = vi.fn();

    controller.getToolCallUpdateCallback()([
      {
        status: 'awaiting_approval',
        request: {
          callId: 'tool-call-2',
          name: 'ask_user_question',
          args: { questions: [] },
        },
        confirmationDetails: {
          type: 'ask_user_question',
          title: 'Please answer',
          onConfirm,
        },
      },
    ]);

    await vi.waitFor(() => {
      expect(sendControlRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          subtype: 'can_use_tool',
          tool_name: 'ask_user_question',
        }),
        60_000, // DEFAULT_CAN_USE_TOOL_TIMEOUT_MS
        context.abortSignal,
      );
    });
    await vi.waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
      );
    });
  });

  it('calls onConfirm with Cancel when sendControlRequest rejects', async () => {
    const context = createContext(120_000);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockRejectedValue(
      new Error('Request timeout'),
    );
    const onConfirm = vi.fn();

    controller.getToolCallUpdateCallback()([
      {
        status: 'awaiting_approval',
        request: {
          callId: 'tool-call-3',
          name: 'ask_user_question',
          args: { questions: [] },
        },
        confirmationDetails: {
          type: 'ask_user_question',
          title: 'Please answer',
          onConfirm,
        },
      },
    ]);

    await vi.waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.Cancel,
        expect.objectContaining({
          cancelMessage: expect.stringContaining('Request timeout'),
        }),
      );
    });
  });

  it('forwards ask_user_question answers to a teammate approval', async () => {
    const context = createContext(120_000);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    const answers = { '0': 'PostgreSQL', '1': 'REST' };
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'teammate-request',
      response: {
        behavior: 'allow',
        updatedInput: { questions: [], answers },
      },
    });
    const respond = vi.fn().mockResolvedValue(undefined);

    await controller.handleTeammateApproval({
      teammateName: 'worker',
      callId: 'call-1',
      toolName: 'ask_user_question',
      toolInput: { questions: [] },
      respond,
      timestamp: 123,
    });

    expect(respond).toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      expect.objectContaining({ answers }),
    );
  });

  describe('subagent approvals', () => {
    function subagentEvent(respond = vi.fn().mockResolvedValue(undefined)) {
      return {
        subagentId: 'sub-1',
        round: 1,
        callId: 'call-1',
        name: 'run_shell_command',
        description: 'ls',
        args: { command: 'ls' },
        confirmationDetails: {
          type: 'exec',
          title: 'Run',
          command: 'ls',
          rootCommand: 'ls',
        },
        respond,
        timestamp: 1,
      } as unknown as AgentApprovalRequestEvent;
    }

    it.each([undefined, { command: 'ls' }])(
      'asks the host under the id of the waiting call and accepts unchanged input (%j)',
      async (updatedInput) => {
        const context = createContext(120_000);
        const controller = new PermissionController(
          context,
          createRegistry(),
          'PermissionController',
        );
        const send = vi
          .spyOn(controller, 'sendControlRequest')
          .mockResolvedValue({
            subtype: 'success',
            request_id: 'subagent-request',
            response: { behavior: 'allow', updatedInput },
          });
        const event = subagentEvent();

        await controller.handleSubagentApproval(event);

        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({
            subtype: 'can_use_tool',
            tool_name: 'run_shell_command',
            tool_use_id: 'call-1',
            input: { command: 'ls' },
          }),
          120_000,
          expect.any(AbortSignal),
        );
        expect(event.respond).toHaveBeenCalledExactlyOnceWith(
          ToolConfirmationOutcome.ProceedOnce,
          undefined,
        );
      },
    );

    it.each([
      {
        updatedInput: { command: 'ls -a' },
        answer: [
          ToolConfirmationOutcome.ProceedOnce,
          { updatedInput: { command: 'ls -a' } },
        ],
      },
      {
        updatedInput: [],
        answer: [
          ToolConfirmationOutcome.Cancel,
          { cancelMessage: expect.stringContaining('no object') },
        ],
      },
    ])(
      'passes on a replaced input and declines one that is no object ($updatedInput)',
      async ({ updatedInput, answer }) => {
        const controller = new PermissionController(
          createContext(),
          createRegistry(),
          'PermissionController',
        );
        vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
          subtype: 'success',
          request_id: 'subagent-request',
          response: { behavior: 'allow', updatedInput },
        });
        const event = subagentEvent();

        await controller.handleSubagentApproval(event);

        expect(event.respond).toHaveBeenCalledExactlyOnceWith(...answer);
      },
    );

    it.each([true, false])(
      'takes only the answers to subagent questions (unchanged: %s)',
      async (unchanged) => {
        const controller = new PermissionController(
          createContext(),
          createRegistry(),
          'PermissionController',
        );
        const args = { questions: [{ question: 'Which option?' }] };
        const answers = { '0': 'One' };
        const updatedInput = {
          answers,
          questions: [{ question: unchanged ? 'Which option?' : 'Why?' }],
        };
        vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
          subtype: 'success',
          request_id: 'subagent-request',
          response: { behavior: 'allow', updatedInput },
        });
        const event = {
          ...subagentEvent(),
          name: 'ask_user_question',
          args,
        };

        await controller.handleSubagentApproval(event);

        expect(event.respond).toHaveBeenCalledExactlyOnceWith(
          ToolConfirmationOutcome.ProceedOnce,
          { answers },
        );
      },
    );

    it('cancels the call when the turn is interrupted', async () => {
      const turn = new AbortController();
      const controller = new PermissionController(
        { ...createContext(), getActiveTurnAbortSignal: () => turn.signal },
        createRegistry(),
        'PermissionController',
      );
      const event = subagentEvent();

      const handled = controller.handleSubagentApproval(event);
      expect(event.respond).not.toHaveBeenCalled();
      turn.abort();
      await handled;

      expect(event.respond).toHaveBeenCalledWith(
        ToolConfirmationOutcome.Cancel,
        { cancelMessage: expect.stringContaining('Request aborted') },
      );
    });

    it('cancels the call when the host does not answer in time', async () => {
      const controller = new PermissionController(
        createContext(5),
        createRegistry(),
        'PermissionController',
      );
      const event = subagentEvent();

      await controller.handleSubagentApproval(event);

      expect(event.respond).toHaveBeenCalledWith(
        ToolConfirmationOutcome.Cancel,
        { cancelMessage: expect.stringContaining('timeout') },
      );
    });
  });

  it('explains when a teammate approval is already aborted', async () => {
    const context = {
      ...createContext(),
      abortSignal: AbortSignal.abort(),
    };
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    const send = vi.spyOn(controller, 'sendControlRequest');
    const respond = vi.fn().mockResolvedValue(undefined);

    await controller.handleTeammateApproval({
      teammateName: 'worker',
      callId: 'call-1',
      toolName: 'ask_user_question',
      toolInput: { questions: [] },
      respond,
      timestamp: 124,
    });

    expect(send).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel, {
      cancelMessage: expect.stringContaining('was aborted'),
    });
  });

  it('explains when the teammate host cannot answer the approval request', async () => {
    const controller = new PermissionController(
      createContext(),
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'error',
      request_id: 'teammate-request-error',
      error: 'Host unavailable',
    } as never);
    const respond = vi.fn().mockResolvedValue(undefined);

    await controller.handleTeammateApproval({
      teammateName: 'worker',
      callId: 'call-1',
      toolName: 'ask_user_question',
      toolInput: { questions: [] },
      respond,
      timestamp: 125,
    });

    expect(respond).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel, {
      cancelMessage:
        'The host could not present the required approval for "ask_user_question".',
    });
  });

  it('surfaces teammate approval pipeline failures as cancellation reasons', async () => {
    const controller = new PermissionController(
      createContext(),
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockRejectedValue(
      new Error('Host channel closed'),
    );
    const respond = vi.fn().mockResolvedValue(undefined);

    await controller.handleTeammateApproval({
      teammateName: 'worker',
      callId: 'call-1',
      toolName: 'ask_user_question',
      toolInput: { questions: [] },
      respond,
      timestamp: 126,
    });

    expect(respond).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel, {
      cancelMessage: expect.stringContaining('Host channel closed'),
    });
  });

  it('does not promote a same-named answers field for a non-ask_user_question teammate approval', async () => {
    const context = createContext(120_000);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'teammate-request-foreign',
      response: {
        behavior: 'allow',
        updatedInput: { command: 'ls', answers: { '0': 'leak' } },
      },
    });
    const respond = vi.fn().mockResolvedValue(undefined);

    await controller.handleTeammateApproval({
      teammateName: 'worker',
      callId: 'call-1',
      toolName: 'run_shell_command',
      toolInput: { command: 'ls' },
      respond,
      timestamp: 456,
    });

    expect(respond).toHaveBeenCalledWith(ToolConfirmationOutcome.ProceedOnce, {
      updatedInput: { command: 'ls', answers: { '0': 'leak' } },
    });
    expect(respond).not.toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      expect.objectContaining({ answers: expect.anything() }),
    );
  });

  it('confirms a teammate approval with no payload when updatedInput is absent', async () => {
    const context = createContext(120_000);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'teammate-request-no-input',
      response: { behavior: 'allow' },
    });
    const respond = vi.fn().mockResolvedValue(undefined);

    await controller.handleTeammateApproval({
      teammateName: 'worker',
      callId: 'call-1',
      toolName: 'run_shell_command',
      toolInput: { command: 'ls' },
      respond,
      timestamp: 789,
    });

    expect(respond).toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      undefined,
    );
  });

  it('includes teammate Plan shell warnings in permission suggestions', async () => {
    const controller = new PermissionController(
      createContext(120_000),
      createRegistry(),
      'PermissionController',
    );
    const send = vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'teammate-warning',
      response: { behavior: 'deny' },
    });

    await controller.handleTeammateApproval({
      teammateName: 'worker',
      callId: 'call-1',
      toolName: 'run_shell_command',
      toolInput: { command: "python -c 'print(1)'" },
      confirmationDetails: {
        type: 'exec',
        title: 'Confirm shell',
        command: "python -c 'print(1)'",
        rootCommand: 'python',
        hideAlwaysAllow: true,
        warnings: ['Exact one-off approval required'],
      },
      respond: vi.fn().mockResolvedValue(undefined),
      timestamp: 790,
    });

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        permission_suggestions: expect.arrayContaining([
          expect.objectContaining({
            type: 'allow',
            description: expect.stringContaining(
              'Exact one-off approval required',
            ),
          }),
        ]),
      }),
      undefined,
      expect.any(AbortSignal),
    );
  });

  it('omits modify suggestions when edit confirmation hides modify actions', () => {
    const controller = new PermissionController(
      createContext(),
      createRegistry(),
      'PermissionController',
    );

    const suggestions = controller.buildPermissionSuggestions({
      type: 'edit',
      title: 'Confirm Sed Edit',
      fileName: 'file.txt',
      hideModify: true,
    });

    expect(suggestions).toEqual([
      {
        type: 'allow',
        label: 'Allow Edit',
        description: 'Edit file: file.txt',
      },
      {
        type: 'deny',
        label: 'Deny',
        description: 'Block this file edit',
      },
    ]);
  });
});
