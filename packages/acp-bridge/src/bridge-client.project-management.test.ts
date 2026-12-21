/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { BridgeClient, type BridgeClientSessionEntry } from './bridgeClient.js';
import { WORKSPACE_REGISTRATION_CHANGED_EVENT } from './daemonEventTypes.js';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';

function setup() {
  const publish = vi.fn(() => true);
  const entry = {
    sessionId: 'session',
    sourceType: 'standalone',
    activePromptId: 'prompt',
    activePromptOriginatorClientId: 'client',
    activePromptCanManageProjects: true,
    promptActive: true,
    clientIds: new Map([['client', 1]]),
    pendingPermissionIds: new Set(),
    pendingInteractions: new Map(),
    events: { publish },
  } as unknown as BridgeClientSessionEntry;
  const request = vi.fn().mockResolvedValue({
    kind: 'option',
    optionId: 'proceed_once',
  });
  const execute = vi.fn().mockResolvedValue({ changed: true });
  const targetIsCurrent = vi.fn(() => true);
  const args: ConstructorParameters<typeof BridgeClient> = [
    (id) => (id === entry.sessionId ? entry : undefined),
    () => undefined,
    { request } as never,
    0,
    Infinity,
  ];
  args[9] = (id) => id === entry.sessionId;
  args[35] = {
    available: () => true,
    bindRemovalTarget: () => ({
      name: 'Reading List',
      path: '/projects/reading',
      isCurrent: targetIsCurrent,
    }),
    execute,
  };
  const bridge = new BridgeClient(...args);
  const call = (operation: Record<string, unknown>, toolCallId?: string) =>
    bridge.extMethod(SERVE_CONTROL_EXT_METHODS.projectOperation, {
      callerSessionId: entry.sessionId,
      promptId: 'prompt',
      operation,
      toolCallId,
    });
  const approve = () =>
    bridge.requestPermission({
      sessionId: entry.sessionId,
      options: [
        { optionId: 'proceed_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
      ],
      toolCall: {
        toolCallId: 'call',
        rawInput: { id: 'project' },
        _meta: { toolName: 'remove_project' },
      },
    } as RequestPermissionRequest);
  return { entry, call, approve, request, execute, publish, targetIsCurrent };
}

describe('BridgeClient project operations', () => {
  const removal = { action: 'remove', id: 'project' };

  it('requires and consumes approval for the precise call and project', async () => {
    const { call, approve, execute, publish } = setup();
    await expect(call(removal, 'call')).rejects.toMatchObject({ code: -32602 });
    await approve();
    await expect(
      call({ ...removal, id: 'other' }, 'call'),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(call(removal, 'other-call')).rejects.toMatchObject({
      code: -32602,
    });
    await expect(call(removal, 'call')).resolves.toEqual({ changed: true });
    await expect(call(removal, 'call')).rejects.toMatchObject({ code: -32602 });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith({
      type: WORKSPACE_REGISTRATION_CHANGED_EVENT,
      promptId: 'prompt',
      originatorClientId: 'client',
      data: { sessionId: 'session' },
    });
  });

  it('rejects cancellation, a stale target, and attempts to force removal', async () => {
    const { call, approve, request, execute, publish, targetIsCurrent } =
      setup();
    request.mockResolvedValueOnce({ kind: 'option', optionId: 'cancel' });
    await approve();
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'permission_request',
        data: expect.objectContaining({
          toolCall: expect.objectContaining({
            title: 'Remove project "Reading List"',
            content: [
              {
                type: 'content',
                content: {
                  type: 'text',
                  text: expect.stringContaining('/projects/reading'),
                },
              },
            ],
          }),
        }),
      }),
    );
    await expect(call(removal, 'call')).rejects.toMatchObject({ code: -32602 });
    await approve();
    await expect(
      call({ ...removal, force: true }, 'call'),
    ).rejects.toMatchObject({ code: -32602 });
    targetIsCurrent.mockReturnValue(false);
    await expect(call(removal, 'call')).rejects.toMatchObject({ code: -32602 });
    expect(execute).not.toHaveBeenCalled();
  });

  it('preserves directory identities beyond the JavaScript safe integer range', async () => {
    const { call, execute } = setup();
    const request = {
      action: 'create',
      kind: 'empty',
      path: '/projects/folder',
      expectedDirectory: { dev: '42', ino: '9223372036854775811' },
    };
    await call(request);
    expect(execute).toHaveBeenCalledWith(
      request,
      expect.any(Function),
      expect.any(AbortSignal),
    );
  });

  it('lists in a verified standalone prompt and rejects unverified prompts', async () => {
    const { call, entry, execute, publish } = setup();
    execute.mockResolvedValue({ projects: [] });
    await expect(call({ action: 'list' })).resolves.toEqual({ projects: [] });
    expect(publish).not.toHaveBeenCalled();
    entry.activePromptCanManageProjects = false;
    await expect(call({ action: 'list' })).rejects.toMatchObject({
      code: -32602,
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
