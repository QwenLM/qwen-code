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
  pinLegacyLoop,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';
// After the fixture, whose mock of the core package must load first.
import * as core from '@qwen-code/qwen-code-core';
import { describe, expect, it, vi } from 'vitest';

describe('Session AUTO review of a turn with two calls', () => {
  setupSessionTests();

  it('runs the first call before it classifies the second', async () => {
    // So when the second call is classified, its sibling has already run,
    // while the history holds the sibling's call but not yet its result. The
    // classifier transcript must not label that sibling as not run
    // (#16857 review R8-1); the core scheduler, by contrast, decides every
    // call of a batch before running any.
    pinLegacyLoop();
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
      .spyOn(core, 'evaluateAutoMode')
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
      'run /tmp/run.sh',
      'classify call-b',
      'run /tmp/notes.txt',
    ]);
    expect(classify.mock.calls.map(([input]) => input.callId)).toEqual([
      'call-a',
      'call-b',
    ]);
  });
});
