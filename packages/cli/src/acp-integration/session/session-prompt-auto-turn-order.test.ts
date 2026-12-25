/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createEmptyStream,
  createStreamWithChunks,
  mockChat,
  mockConfig,
  mockLlmClient,
  mockToolRegistry,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';
// After the fixture, whose mock of the core package must load first.
import * as core from '@qwen-code/qwen-code-core';
import * as autoMode from '@qwen-code/qwen-code-core/permissions/autoMode.js';
import { describe, expect, it, vi } from 'vitest';

describe('Session AUTO review of a turn with two calls', () => {
  setupSessionTests();

  it('classifies both calls before it runs either', async () => {
    // Spied on at its own module: the scheduler that runs the batch imports
    // `evaluateAutoMode` from there, so a spy on the package entry misses it.
    const events: string[] = [];
    let denialState: core.AutoModeDenialState = {
      consecutiveBlock: 0,
      consecutiveUnavailable: 0,
      totalBlock: 0,
      totalUnavailable: 0,
    };
    mockConfig.getApprovalMode = vi
      .fn()
      .mockReturnValue(core.ApprovalMode.AUTO);
    mockConfig.getCwd = vi.fn().mockReturnValue('/repo');
    mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
    mockConfig.getAutoModeDenialState = vi.fn(() => denialState);
    mockConfig.setAutoModeDenialState = vi.fn((next) => {
      denialState = next;
    });
    mockConfig.getLlmClient = vi.fn().mockReturnValue({
      ...mockLlmClient,
      getHistoryTail: () => [],
    });
    const classify = vi
      .spyOn(autoMode, 'evaluateAutoMode')
      .mockImplementation(async (input) => {
        events.push(`classify ${input.callId}`);
        return {
          via: 'classifier',
          shouldBlock: false,
          unavailable: false,
          reason: 'allowed',
          stage: 'fast',
          durationMs: 1,
        };
      });
    mockToolRegistry.getTool.mockReturnValue({
      name: 'write_file',
      kind: core.Kind.Edit,
      build: vi.fn((params: Record<string, unknown>) => ({
        params,
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'info',
          title: 'Write',
          prompt: `write ${params['path']}`,
          onConfirm: vi.fn(),
        }),
        getDescription: vi.fn().mockReturnValue(`write ${params['path']}`),
        toolLocations: vi.fn().mockReturnValue([{ path: params['path'] }]),
        execute: vi.fn(async () => {
          events.push(`run ${params['path']}`);
          return { llmContent: 'ok', returnDisplay: 'ok' };
        }),
      })),
    });
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-a',
                  name: 'write_file',
                  args: { path: '/tmp/run.sh' },
                },
                {
                  id: 'call-b',
                  name: 'write_file',
                  args: { path: '/tmp/notes.txt' },
                },
              ],
            },
          },
        ]),
      )
      .mockResolvedValue(createEmptyStream());

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'write both files' }],
    });

    expect(events).toEqual([
      'classify call-a',
      'classify call-b',
      'run /tmp/run.sh',
      'run /tmp/notes.txt',
    ]);
    expect(classify.mock.calls.map(([input]) => input.callId)).toEqual([
      'call-a',
      'call-b',
    ]);
  });
});
