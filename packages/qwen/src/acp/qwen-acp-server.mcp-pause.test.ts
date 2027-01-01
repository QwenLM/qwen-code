/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHANNEL_ATTENDANCE_META_KEY,
  CHANNEL_PROMPT_META_KEY,
  PRIVATE_PARENT_CAPABILITY_META_KEY,
} from '@qwen-code/acp-protocol/child/meta-keys.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import { AcpServer } from '@qwen-code/cli/acp';
import { MAX_UNATTENDED_MCP_NOTICES } from './ext/mcp-attendance.js';
import {
  disposeCreatedQwenAcpServers,
  setupQwenAcpServer,
} from './qwen-acp-server.test-helpers.js';
import { UpdateMetaTracker } from './update-meta.js';

const SID = '33333333-3333-4333-8333-333333333333';
const CAP = 'trusted-parent-secret';

afterEach(async () => {
  vi.restoreAllMocks();
  await disposeCreatedQwenAcpServers();
});

describe('QwenAcpServer Drift-4: MCP unattended notification pause (#22863)', () => {
  it('pauses unattended MCP event turns after 20 notices and resumes on user_message_accepted or channel attendance', async () => {
    vi.spyOn(AcpServer.prototype, 'initialize').mockResolvedValue({
      protocolVersion: 1,
    });
    vi.spyOn(AcpServer.prototype, 'prompt').mockResolvedValue({
      stopReason: 'end_turn',
    });

    const interrupt = vi.fn(async () => {});
    const { server, live, manager } = setupQwenAcpServer({
      parentCapability: CAP,
    });
    live.add(SID);
    manager['interrupt'] = interrupt;
    (
      server as unknown as {
        getCallContext: (id: string) => { signal: AbortSignal };
      }
    ).getCallContext = () => ({ signal: new AbortController().signal });

    await server.initialize({
      protocolVersion: 1,
      _meta: { [PRIVATE_PARENT_CAPABILITY_META_KEY]: CAP },
    });

    const emitMcpEventNotice = (
      n: number,
      options: { status?: string; taskId?: string; summary?: string } = {},
    ) => {
      const statusXml = options.status
        ? `<status>${options.status}</status>`
        : '';
      const taskId = options.taskId ?? 'mcpev_001';
      const summary = options.summary ?? 'Generic notification summary.';
      (
        server as unknown as {
          onThreadEvent(sid: string, event: Record<string, unknown>): void;
        }
      ).onThreadEvent(SID, {
        kind: 'messageReplay',
        commandUuid: `cmd-${n}`,
        message: {
          isSynthetic: true,
          commandMode: 'task-notification',
          origin: { kind: 'task-notification' },
          message: {
            content: `<task-notification><task-id>${taskId}</task-id>${statusXml}<summary>${summary}</summary></task-notification>`,
          },
        },
      });
    };

    for (let i = 1; i <= MAX_UNATTENDED_MCP_NOTICES; i++) {
      emitMcpEventNotice(i);
    }
    expect(interrupt).not.toHaveBeenCalled();

    // 21st unattended notice matched by taskId prefix (`mcpev_`) is paused and interrupted.
    emitMcpEventNotice(21);
    expect(interrupt).toHaveBeenCalledTimes(1);

    // Unattended notice matched ONLY by summary prefix (`MCP events `) is also paused.
    emitMcpEventNotice(210, {
      taskId: 'sub_custom_1',
      summary: 'MCP events "ci": 1 unread.',
    });
    expect(interrupt).toHaveBeenCalledTimes(2);

    // Terminal subscription-ending notices (completed, failed, or cancelled) are never paused.
    emitMcpEventNotice(22, { status: 'completed' });
    emitMcpEventNotice(220, { status: 'failed' });
    emitMcpEventNotice(2200, { status: 'cancelled' });
    expect(interrupt).toHaveBeenCalledTimes(2);

    // Empty prompt array does NOT count as human attendance.
    await server.prompt({
      sessionId: SID,
      prompt: [],
      _meta: {
        [CHANNEL_PROMPT_META_KEY]: true,
        [CHANNEL_ATTENDANCE_META_KEY]: 'human',
      },
    });
    emitMcpEventNotice(221);
    expect(interrupt).toHaveBeenCalledTimes(3);

    // Automated channel prompt (no attendance metadata) does NOT resume.
    await server.prompt({
      sessionId: SID,
      prompt: [{ type: 'text', text: 'bot webhook' }],
      _meta: { [CHANNEL_PROMPT_META_KEY]: true },
    });
    emitMcpEventNotice(23);
    expect(interrupt).toHaveBeenCalledTimes(4);

    // user_message_accepted resets the unattended counter and resumes delivery.
    expect(
      await server.extMethod(
        SERVE_CONTROL_EXT_METHODS.sessionUserMessageAccepted,
        { sessionId: SID },
      ),
    ).toEqual({});
    emitMcpEventNotice(24);
    expect(interrupt).toHaveBeenCalledTimes(4);

    // Exhaust again, then resume via human channel attendance on prompt().
    for (let i = 2; i <= MAX_UNATTENDED_MCP_NOTICES; i++) {
      emitMcpEventNotice(100 + i);
    }
    emitMcpEventNotice(200);
    expect(interrupt).toHaveBeenCalledTimes(5);

    await server.prompt({
      sessionId: SID,
      prompt: [{ type: 'text', text: 'human reply' }],
      _meta: {
        [CHANNEL_PROMPT_META_KEY]: true,
        [CHANNEL_ATTENDANCE_META_KEY]: 'human',
      },
    });
    emitMcpEventNotice(201);
    expect(interrupt).toHaveBeenCalledTimes(5);
  });

  it('does not mute outbound updates or permissions for a human turn after unattended MCP pause', async () => {
    vi.spyOn(AcpServer.prototype, 'initialize').mockResolvedValue({
      protocolVersion: 1,
    });
    const updateMeta = new UpdateMetaTracker(async () => {});
    const interrupt = vi.fn(async () => {});
    const { server, live, manager } = setupQwenAcpServer({
      parentCapability: CAP,
      updateMeta,
    });
    live.add(SID);
    manager['interrupt'] = interrupt;
    (
      server as unknown as {
        getCallContext: (id: string) => { signal: AbortSignal };
      }
    ).getCallContext = () => ({ signal: new AbortController().signal });

    await server.initialize({
      protocolVersion: 1,
      _meta: { [PRIVATE_PARENT_CAPABILITY_META_KEY]: CAP },
    });

    const emitMcpEventNotice = (n: number) => {
      (
        server as unknown as {
          onThreadEvent(sid: string, event: Record<string, unknown>): void;
        }
      ).onThreadEvent(SID, {
        kind: 'messageReplay',
        commandUuid: `mcp-${n}`,
        message: {
          isSynthetic: true,
          commandMode: 'task-notification',
          origin: { kind: 'task-notification' },
          message: {
            content:
              '<task-notification><task-id>mcpev_mute</task-id><summary>MCP events "ci": 1 unread.</summary></task-notification>',
          },
        },
      });
    };

    for (let i = 1; i <= MAX_UNATTENDED_MCP_NOTICES + 1; i++) {
      emitMcpEventNotice(i);
    }
    // While idle, outbound updates from the refused notice stay suppressed.
    expect(
      updateMeta.shouldSuppressOutboundUpdate(SID, 'agent_message_chunk'),
    ).toBe(true);

    // During the next foreground human turn (even without a promptId), text,
    // tool calls, and permission requests must NOT be suppressed.
    let suppressedChunkDuringPrompt: boolean | undefined;
    let suppressedToolDuringPrompt: boolean | undefined;
    let suppressedPermissionDuringPrompt: boolean | undefined;
    vi.spyOn(AcpServer.prototype, 'prompt').mockImplementation(async () => {
      suppressedChunkDuringPrompt = updateMeta.shouldSuppressOutboundUpdate(
        SID,
        'agent_message_chunk',
      );
      suppressedToolDuringPrompt = updateMeta.shouldSuppressOutboundUpdate(
        SID,
        'tool_call',
      );
      suppressedPermissionDuringPrompt =
        updateMeta.shouldSuppressOutboundUpdate(SID);
      return { stopReason: 'end_turn' };
    });

    await server.prompt({
      sessionId: SID,
      prompt: [{ type: 'text', text: 'hello after pause' }],
    });

    expect(suppressedChunkDuringPrompt).toBe(false);
    expect(suppressedToolDuringPrompt).toBe(false);
    expect(suppressedPermissionDuringPrompt).toBe(false);
    // Settling the stale rejected background turn on foreground prompt start
    // ensures updates stay unsuppressed even after the foreground turn finishes.
    expect(
      updateMeta.shouldSuppressOutboundUpdate(SID, 'agent_message_chunk'),
    ).toBe(false);

    // A paused MCP notice arriving mid-foreground-turn must not interrupt it.
    vi.spyOn(AcpServer.prototype, 'prompt').mockImplementation(async () => {
      for (let i = 1; i <= MAX_UNATTENDED_MCP_NOTICES + 1; i++) {
        emitMcpEventNotice(100 + i);
      }
      return { stopReason: 'end_turn' };
    });
    await server.prompt({
      sessionId: SID,
      prompt: [{ type: 'text', text: 'second human turn' }],
    });
    // interrupt was only called once for the idle paused notice, not during the foreground turn.
    expect(interrupt).toHaveBeenCalledTimes(1);
  });
});
