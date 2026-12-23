/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { CREATE_PROJECT_TOOL_NAME } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { BridgeClient, type BridgeClientSessionEntry } from './bridgeClient.js';
import type { BridgeOptions } from './bridgeOptions.js';
import { DESKTOP_PROJECT_RESULT_META_KEY } from './bridgeTypes.js';
import { WORKSPACE_REGISTRATION_CHANGED_EVENT } from './daemonEventTypes.js';
import type {
  PermissionRequestRecord,
  PermissionResolution,
} from './permission/permission.js';

function makePermissionParams(): RequestPermissionRequest {
  return {
    sessionId: 'sess:desktop-project',
    options: [
      { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'proceed_always', name: 'Always', kind: 'allow_always' },
      { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
    ],
    toolCall: {
      toolCallId: 'call-1',
      title: 'Create project',
      rawInput: { kind: 'empty', path: '/tmp/demo', name: 'Demo' },
      _meta: { toolName: CREATE_PROJECT_TOOL_NAME },
    },
  };
}

function makeSessionEntry(overrides: Partial<Record<string, unknown>> = {}): {
  entry: BridgeClientSessionEntry;
  publish: ReturnType<typeof vi.fn>;
} {
  const publish = vi.fn().mockReturnValue(true);
  const entry = {
    sessionId: 'sess:desktop-project',
    events: { publish },
    clientIds: new Map([['desktop-1', 1]]),
    activeDesktopProjectPrompt: true as const,
    promptActive: true,
    activePromptId: 'prompt-1',
    activePromptOriginatorClientId: 'desktop-1',
    currentApprovalMode: 'default',
    pendingPermissionIds: new Set<string>(),
    pendingInteractions: new Map(),
    ...overrides,
  } as unknown as BridgeClientSessionEntry;
  return { entry, publish };
}

function makeDesktopBridgeClient(opts: {
  entry: BridgeClientSessionEntry;
  resolution: PermissionResolution;
  previewDesktopProject?: BridgeOptions['previewDesktopProject'];
}) {
  const mediatorRequest = vi
    .fn<
      (
        record: PermissionRequestRecord,
        timeoutMs: number,
      ) => Promise<PermissionResolution>
    >()
    .mockResolvedValue(opts.resolution);
  const client = new BridgeClient(
    ((sid: string) =>
      sid === opts.entry.sessionId ? opts.entry : undefined) as never,
    (() => undefined) as never,
    { request: mediatorRequest } as never,
    0,
    Infinity,
    undefined,
    undefined,
    undefined,
    undefined,
    () => true,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    opts.previewDesktopProject,
  );
  return { client, mediatorRequest };
}

describe('BridgeClient Desktop create_project permission wiring', () => {
  it('routes _meta.toolName requests through preview, commits on approve, and emits workspace_registration_changed', async () => {
    const { entry, publish } = makeSessionEntry();
    const commit = vi.fn(async (assertActive: () => void) => {
      assertActive();
      return { cwd: '/tmp/demo', displayName: 'Demo' };
    });
    const previewDesktopProject = vi.fn(() => ({
      request: { kind: 'empty' as const, path: '/tmp/demo', name: 'Demo' },
      commit,
    }));
    const { client, mediatorRequest } = makeDesktopBridgeClient({
      entry,
      resolution: { kind: 'option', optionId: 'proceed_once' },
      previewDesktopProject,
    });

    const response = await client.requestPermission(makePermissionParams());

    expect(previewDesktopProject).toHaveBeenCalledWith({
      kind: 'empty',
      path: '/tmp/demo',
      name: 'Demo',
    });
    expect(mediatorRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'sess:desktop-project',
        promptId: 'prompt-1',
        originatorClientId: 'desktop-1',
        desktopProject: true,
        allowedOptionIds: new Set(['proceed_once', 'cancel']),
      }),
      0,
    );
    expect(commit).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith({
      type: WORKSPACE_REGISTRATION_CHANGED_EVENT,
      promptId: 'prompt-1',
      originatorClientId: 'desktop-1',
      data: { sessionId: 'sess:desktop-project' },
    });
    expect(response).toEqual({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
      _meta: { [DESKTOP_PROJECT_RESULT_META_KEY]: 'Demo (/tmp/demo)' },
    });
  });

  it('cancels immediately without calling preview when the Desktop prompt is not active or preview is absent', async () => {
    const previewDesktopProject = vi.fn();
    const { entry: inactiveEntry, publish: inactivePublish } = makeSessionEntry(
      { activeDesktopProjectPrompt: undefined },
    );
    const { client: inactiveClient, mediatorRequest: inactiveMediator } =
      makeDesktopBridgeClient({
        entry: inactiveEntry,
        resolution: { kind: 'option', optionId: 'proceed_once' },
        previewDesktopProject,
      });

    await expect(
      inactiveClient.requestPermission(makePermissionParams()),
    ).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
    expect(previewDesktopProject).not.toHaveBeenCalled();
    expect(inactiveMediator).not.toHaveBeenCalled();
    expect(inactivePublish).not.toHaveBeenCalled();

    const { entry: activeEntry } = makeSessionEntry();
    const { client: disabledClient, mediatorRequest: disabledMediator } =
      makeDesktopBridgeClient({
        entry: activeEntry,
        resolution: { kind: 'option', optionId: 'proceed_once' },
        previewDesktopProject: undefined,
      });

    await expect(
      disabledClient.requestPermission(makePermissionParams()),
    ).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
    expect(disabledMediator).not.toHaveBeenCalled();
  });

  it('does not commit or emit workspace_registration_changed when the prompt is rejected', async () => {
    const { entry, publish } = makeSessionEntry();
    const commit = vi.fn();
    const previewDesktopProject = vi.fn(() => ({
      request: { kind: 'empty' as const, path: '/tmp/demo' },
      commit,
    }));
    const { client } = makeDesktopBridgeClient({
      entry,
      resolution: { kind: 'option', optionId: 'cancel' },
      previewDesktopProject,
    });

    await expect(
      client.requestPermission(makePermissionParams()),
    ).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'cancel' },
    });
    expect(commit).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: WORKSPACE_REGISTRATION_CHANGED_EVENT }),
    );
  });
});
