/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AgentSideConnection,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from '@agentclientprotocol/sdk';
import {
  BRAND_PROTOCOL_NAMESPACE,
  EXIT_PLAN_MODE_TOOL_NAME,
} from '@qwen-code/core';
import type { AcpServerParams } from '@qwen-code/cli/acp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EXIT_PLAN_MODE_DAEMON_TOOL_NAME,
  PLAN_KEEP_PLANNING_OPTION_ID,
  PLAN_RESTORE_PREVIOUS_OPTION_ID,
  PLAN_SUB_SESSION_OPTION_ID,
} from './daemon-plan-approval.js';
import type { DaemonSessionAccessPlugin } from './daemon-session-access.js';
import type { DaemonSkillHookTrustPlugin } from './daemon-skill-hook-trust.js';
import type { DaemonSubSessionsPlugin } from './daemon-sub-sessions.js';
import { QwenAcpServer } from './qwen-acp-server.js';
import { wrapConnectionWithUpdateMeta } from './update-meta.js';

const SESSION_ID = '11111111-1111-4111-8111-11111111111a';

const servers: QwenAcpServer[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()?.dispose();
  }
});

function setupPlanServer(options: {
  initialMode?: string;
  requestPermission?: (
    req: RequestPermissionRequest,
  ) => Promise<RequestPermissionResponse>;
  createSubSession?: () => Promise<{ sessionId: string }>;
  sessionAccess?: DaemonSessionAccessPlugin;
  skillHookTrust?: DaemonSkillHookTrustPlugin;
}) {
  let permissionMode = options.initialMode ?? 'default';
  let planMode = true;
  const sentUpdates: SessionNotification[] = [];
  const sentPermissions: RequestPermissionRequest[] = [];
  const extNotification = vi.fn(async () => {});
  const interrupt = vi.fn(async () => {});
  const setPlanMode = vi.fn(
    async (_ctx: unknown, _id: string, active: boolean) => {
      planMode = active;
    },
  );

  const config = {
    getPermissionMode: () => permissionMode,
    setPermissionMode: vi.fn((next: string) => {
      permissionMode = next;
    }),
    isPlanMode: () => planMode,
    isPlanEnabled: () => true,
    getModel: () => 'qwen3-coder-plus',
    getModelProviderManager: () => ({
      getAvailableModels: async () => [
        { id: 'qwen3-coder-plus', name: 'Qwen3 Coder Plus' },
      ],
    }),
    getSessionId: () => SESSION_ID,
    getWorkingDir: () => '/work',
    getTargetDir: () => '/work',
  };

  const rawConnection = {
    sessionUpdate: vi.fn(async (n: SessionNotification) => {
      sentUpdates.push(n);
    }),
    requestPermission: vi.fn(async (req: RequestPermissionRequest) => {
      sentPermissions.push(req);
      if (options.requestPermission) {
        return options.requestPermission(req);
      }
      return { outcome: { outcome: 'cancelled' as const } };
    }),
    extNotification,
    extMethod: vi.fn(async () => ({})),
  };

  const { connection, tracker } = wrapConnectionWithUpdateMeta(
    rawConnection as unknown as AgentSideConnection,
    { daemonModeVocabulary: true },
  );

  const createSubSession = vi.fn(
    options.createSubSession ?? (async () => ({ sessionId: 'child-abcdef12' })),
  );
  const subSessions = {
    connect: vi.fn(),
    isReady: () => true,
    createSubSession,
    clearSession: vi.fn(),
  } as unknown as DaemonSubSessionsPlugin;

  const manager = {
    provideHost: vi.fn(),
    subscribe: vi.fn(() => () => {}),
    isLive: (id: string) => id.toLowerCase() === SESSION_ID,
    get: (id: string) =>
      id.toLowerCase() === SESSION_ID
        ? {
            sessionId: SESSION_ID,
            requireConfig: () => config,
            isTurnRunning: () => false,
            peekQueryRunner: () => ({ getMessages: () => [] }),
          }
        : undefined,
    requireSession: () => ({
      sessionId: SESSION_ID,
      requireConfig: () => config,
    }),
    setPlanMode,
    interrupt,
    close: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
  };

  const server = new QwenAcpServer(
    {
      argv: {},
      connection,
      manager,
      managerReady: Promise.resolve(),
    } as unknown as AcpServerParams,
    {
      parentCapability: 'secret-cap',
      toolGuardInstalled: false,
      subSessions,
      sessionAccess: options.sessionAccess,
      skillHookTrust: options.skillHookTrust,
      updateMeta: tracker,
    },
  );
  servers.push(server);

  // Stub ensureAuthenticated and getCallContext for unit testing setSessionMode.
  (
    server as unknown as { ensureAuthenticated: () => Promise<void> }
  ).ensureAuthenticated = async () => {};
  (
    server as unknown as { getCallContext: () => Record<string, unknown> }
  ).getCallContext = () => ({ signal: new AbortController().signal });

  return {
    server,
    connection,
    config,
    sentUpdates,
    sentPermissions,
    setPlanMode,
    interrupt,
    createSubSession,
    extNotification,
    state: () => ({ permissionMode, planMode }),
  };
}

describe('QwenAcpServer Plan approval integration (#22386, #22839, #23230)', () => {
  it('applies planExecutionMode override (auto) through requestPermission -> setSessionMode', async () => {
    const { server, connection, sentPermissions, state } = setupPlanServer({
      initialMode: 'default',
      requestPermission: async () =>
        ({
          outcome: {
            outcome: 'selected',
            optionId: PLAN_RESTORE_PREVIOUS_OPTION_ID,
          },
          expectedPlanExecutionMode: 'default',
          planExecutionMode: 'auto',
        }) as unknown as RequestPermissionResponse,
    });

    const permResponse = await connection.requestPermission({
      sessionId: SESSION_ID,
      options: [
        { optionId: 'default', name: 'Manual', kind: 'allow_once' },
        { optionId: 'plan', name: 'Keep planning', kind: 'reject_once' },
      ],
      toolCall: {
        toolCallId: 'exit-1',
        status: 'pending',
        title: 'Plan review',
        kind: 'other',
        rawInput: {},
        content: [
          { type: 'content', content: { type: 'text', text: '# Plan\nDo it' } },
        ],
        _meta: {
          [BRAND_PROTOCOL_NAMESPACE]: { toolName: EXIT_PLAN_MODE_TOOL_NAME },
        },
      },
    });

    // Harness sees a valid optionId from its own list ('default').
    expect(permResponse).toEqual({
      outcome: { outcome: 'selected', optionId: 'default' },
    });
    expect(sentPermissions[0]?.toolCall._meta?.['toolName']).toBe(
      EXIT_PLAN_MODE_DAEMON_TOOL_NAME,
    );
    expect(sentPermissions[0]?.toolCall.rawInput).toEqual({
      plan: '# Plan\nDo it',
    });

    // Harness calls setModeForExitPlan -> server.setSessionMode('default'),
    // which consumes the pending `auto` override and exits Plan mode into Auto.
    await server.setSessionMode({ sessionId: SESSION_ID, modeId: 'default' });
    expect(state()).toEqual({ permissionMode: 'auto', planMode: false });
  });

  it('keeps Plan mode active when user selects plan (keep planning)', async () => {
    const { connection, state } = setupPlanServer({
      initialMode: 'auto',
      requestPermission: async () => ({
        outcome: {
          outcome: 'selected',
          optionId: PLAN_KEEP_PLANNING_OPTION_ID,
        },
      }),
    });

    const response = await connection.requestPermission({
      sessionId: SESSION_ID,
      options: [
        { optionId: 'default', name: 'Manual', kind: 'allow_once' },
        { optionId: 'plan', name: 'Keep planning', kind: 'reject_once' },
      ],
      toolCall: {
        toolCallId: 'exit-keep',
        status: 'pending',
        title: 'Plan review',
        content: [
          { type: 'content', content: { type: 'text', text: '# Plan' } },
        ],
        _meta: {
          [BRAND_PROTOCOL_NAMESPACE]: { toolName: EXIT_PLAN_MODE_TOOL_NAME },
        },
      },
    });

    expect(response).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(state()).toEqual({ permissionMode: 'auto', planMode: true });
  });

  it('handles execute_in_sub_session without spurious permission-cancelled notifications', async () => {
    const {
      connection,
      sentUpdates,
      createSubSession,
      interrupt,
      extNotification,
      state,
    } = setupPlanServer({
      initialMode: 'auto',
      requestPermission: async () =>
        ({
          outcome: {
            outcome: 'selected',
            optionId: PLAN_SUB_SESSION_OPTION_ID,
          },
          _meta: { planApprovalId: 'vote-99' },
        }) as unknown as RequestPermissionResponse,
    });

    const response = await connection.requestPermission({
      sessionId: SESSION_ID,
      options: [
        { optionId: 'default', name: 'Manual', kind: 'allow_once' },
        { optionId: 'plan', name: 'Keep planning', kind: 'reject_once' },
      ],
      toolCall: {
        toolCallId: 'exit-sub',
        status: 'pending',
        title: 'Plan review',
        content: [
          { type: 'content', content: { type: 'text', text: '# Plan\nSub' } },
        ],
        _meta: {
          [BRAND_PROTOCOL_NAMESPACE]: { toolName: EXIT_PLAN_MODE_TOOL_NAME },
        },
      },
    });

    expect(response).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(createSubSession).toHaveBeenCalledExactlyOnceWith(SESSION_ID, {
      prompt: '# Plan\nSub',
      completion: 'sent',
      planApprovalId: 'vote-99',
    });
    expect(interrupt).toHaveBeenCalledOnce();
    expect(state().planMode).toBe(true);
    expect(sentUpdates).toHaveLength(1);
    expect(sentUpdates[0]?.update).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'exit-sub',
      status: 'completed',
      rawOutput: {
        type: 'plan_summary',
        planApprovalId: 'vote-99',
        childSessionId: 'child-abcdef12',
      },
    });
    // Subsequent denied tool_call_update from harness is suppressed.
    await connection.sessionUpdate({
      sessionId: SESSION_ID,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'exit-sub',
        status: 'failed',
      },
    });
    expect(sentUpdates).toHaveLength(1);
    // Permission was already resolved before emitting tool_call_update, so no
    // spurious permission-cancelled notification should fire.
    expect(extNotification).not.toHaveBeenCalled();
  });

  it('delegates non-plan permission requests to sessionAccess and skillHookTrust in order', async () => {
    const accessConnect = vi.fn();
    const accessIntercept = vi.fn(async (req: RequestPermissionRequest) =>
      req.toolCall.toolCallId === 'access-call'
        ? {
            outcome: {
              outcome: 'selected' as const,
              optionId: 'proceed_once',
            },
          }
        : undefined,
    );
    const skillConnect = vi.fn();
    const skillIntercept = vi.fn(async (req: RequestPermissionRequest) =>
      req.toolCall.toolCallId === 'skill-call'
        ? {
            outcome: {
              outcome: 'selected' as const,
              optionId: 'cancel',
            },
          }
        : undefined,
    );

    const { connection, sentPermissions } = setupPlanServer({
      initialMode: 'auto',
      sessionAccess: {
        connect: accessConnect,
        interceptPermission: accessIntercept,
        clearSession: vi.fn(),
      } as unknown as DaemonSessionAccessPlugin,
      skillHookTrust: {
        connect: skillConnect,
        interceptPermission: skillIntercept,
        clearSession: vi.fn(),
      } as unknown as DaemonSkillHookTrustPlugin,
    });

    expect(accessConnect).toHaveBeenCalledOnce();
    expect(skillConnect).toHaveBeenCalledOnce();

    const accessResp = await connection.requestPermission({
      sessionId: SESSION_ID,
      options: [
        { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
      ],
      toolCall: {
        toolCallId: 'access-call',
        status: 'pending',
        title: 'Read external',
        _meta: { toolName: 'Read' },
      },
    });
    expect(accessResp).toEqual({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    });
    expect(accessIntercept).toHaveBeenCalledOnce();
    expect(skillIntercept).not.toHaveBeenCalled();

    const skillResp = await connection.requestPermission({
      sessionId: SESSION_ID,
      options: [{ optionId: 'cancel', name: 'Reject', kind: 'reject_once' }],
      toolCall: {
        toolCallId: 'skill-call',
        status: 'pending',
        title: 'Activate Skill',
        _meta: { toolName: 'Skill' },
      },
    });
    expect(skillResp).toEqual({
      outcome: { outcome: 'selected', optionId: 'cancel' },
    });
    expect(skillIntercept).toHaveBeenCalledOnce();
    expect(sentPermissions).toHaveLength(0);
  });

  it('clears pending exit mode on cancel so a later setSessionMode is not hijacked', async () => {
    const { server, connection, state } = setupPlanServer({
      initialMode: 'default',
      requestPermission: async () =>
        ({
          outcome: {
            outcome: 'selected',
            optionId: PLAN_RESTORE_PREVIOUS_OPTION_ID,
          },
          expectedPlanExecutionMode: 'default',
          planExecutionMode: 'auto',
        }) as unknown as RequestPermissionResponse,
    });

    await connection.requestPermission({
      sessionId: SESSION_ID,
      options: [
        { optionId: 'default', name: 'Manual', kind: 'allow_once' },
        { optionId: 'plan', name: 'Keep planning', kind: 'reject_once' },
      ],
      toolCall: {
        toolCallId: 'exit-cancel',
        status: 'pending',
        title: 'Plan review',
        content: [
          { type: 'content', content: { type: 'text', text: '# Plan' } },
        ],
        _meta: {
          [BRAND_PROTOCOL_NAMESPACE]: { toolName: EXIT_PLAN_MODE_TOOL_NAME },
        },
      },
    });

    // Turn cancelled before harness calls setModeForExitPlan.
    await server.cancel({ sessionId: SESSION_ID });

    // A later explicit mode switch must use its own requested mode ('yolo'),
    // not the stale pending 'auto' mode.
    await server.setSessionMode({ sessionId: SESSION_ID, modeId: 'yolo' });
    expect(state()).toEqual({ permissionMode: 'yolo', planMode: false });
  });
});
