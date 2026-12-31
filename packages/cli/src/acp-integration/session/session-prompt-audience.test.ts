/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  createEmptyStream,
  createStreamWithChunks,
  mockChat,
  mockConfig,
  mockClient,
  mockToolRegistry,
  mockChatRecordingService,
  session,
  firstSentMessage,
  textParts,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PromptRequest, Role } from '@agentclientprotocol/sdk';
import type { Part } from '@google/genai';
import * as core from '@qwen-code/qwen-code-core';
import * as nonInteractiveCliCommands from '../../nonInteractiveCliCommands.js';

type Block = PromptRequest['prompt'][number];

const HIDDEN_AUDIENCES: Array<{ label: string; audience: Role[] }> = [
  { label: 'user only', audience: ['user'] },
  { label: 'empty audience', audience: [] },
];

const hiddenBlocks = (audience: Role[]): Block[] => {
  const annotations = { audience };
  return [
    { type: 'text', text: 'hidden banner', annotations },
    { type: 'image', data: 'aGlkZGVu', mimeType: 'image/png', annotations },
    { type: 'audio', data: 'aGlkZGVu', mimeType: 'audio/wav', annotations },
    {
      type: 'resource_link',
      uri: 'https://example.com/hidden.md',
      name: 'hidden.md',
      annotations,
    },
    {
      type: 'resource',
      resource: { uri: 'attachment:///hidden.txt', text: 'hidden contents' },
      annotations,
      _meta: {
        'qwen.daemon.attachmentContext': 'hidden attachment context',
      },
    },
  ];
};

describe('Session', () => {
  setupSessionTests();

  describe('prompt content audience', () => {
    const useEmptyStream = () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
    };

    it.each(HIDDEN_AUDIENCES)(
      'keeps blocks out of the model request and history ($label)',
      async ({ audience }) => {
        useEmptyStream();

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [
            ...hiddenBlocks(audience),
            { type: 'text', text: 'Reply with OK.' },
          ],
        });

        expect(textParts(firstSentMessage())).toEqual(['Reply with OK.']);
        expect(
          firstSentMessage().filter((part) => part.inlineData),
        ).toHaveLength(0);
        expect(
          mockChatRecordingService.recordUserMessage.mock.calls[0]?.[0],
        ).toBe('Reply with OK.');
      },
    );

    it.each<[string, Block['annotations']]>([
      ['omitted annotations', undefined],
      ['null annotations', null],
      ['omitted audience', {}],
      ['null audience', { audience: null }],
      ['the assistant', { audience: ['assistant'] }],
      ['both roles', { audience: ['user', 'assistant'] }],
    ])('sends a block with %s', async (_label, annotations) => {
      useEmptyStream();

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'visible', annotations }],
      });

      expect(textParts(firstSentMessage())).toEqual(['visible']);
    });

    it('does not read @paths from a user-only text block', async () => {
      const tempDir = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-acp-audience-')),
      );
      const imagePath = path.join(tempDir, 'image.png');
      await fs.writeFile(imagePath, 'image');
      mockConfig.getProjectRoot = vi.fn().mockReturnValue(tempDir);
      mockConfig.getWorkspaceContext = vi
        .fn()
        .mockReturnValue({ isPathWithinWorkspace: () => true });
      const readManyFilesSpy = vi.spyOn(core, 'readManyFiles');
      useEmptyStream();

      try {
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [
            {
              type: 'text',
              text: `UI only @${imagePath}`,
              annotations: { audience: ['user'] },
            },
            { type: 'text', text: 'Reply with OK.' },
          ],
        });

        expect(readManyFilesSpy).not.toHaveBeenCalled();
        expect(textParts(firstSentMessage())).toEqual(['Reply with OK.']);
      } finally {
        readManyFilesSpy.mockRestore();
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    });

    it('ends the turn without a model request when every block is hidden', async () => {
      useEmptyStream();

      await expect(
        session.prompt({
          sessionId: 'test-session-id',
          prompt: hiddenBlocks(['user']),
        }),
      ).resolves.toEqual({ stopReason: 'end_turn' });

      expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      expect(mockChatRecordingService.recordUserMessage).not.toHaveBeenCalled();
    });

    it('detects slash commands from the first block the model may see', async () => {
      const handleSlashCommand = vi
        .spyOn(nonInteractiveCliCommands, 'handleSlashCommand')
        .mockResolvedValue({ type: 'no_command' });
      useEmptyStream();

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [
          {
            type: 'text',
            text: '/hidden',
            annotations: { audience: ['user'] },
          },
          { type: 'text', text: '/visible' },
        ],
      });

      expect(handleSlashCommand.mock.calls[0]?.[0]).toBe('/visible');
      expect(textParts(firstSentMessage())).toEqual(['/visible']);
      handleSlashCommand.mockRestore();
    });

    it('drops user-only blocks from mid-turn messages', async () => {
      mockToolRegistry.getTool.mockReturnValue({
        name: 'read_file',
        kind: core.Kind.Read,
        build: vi.fn().mockReturnValue({
          params: { path: '/tmp/test.txt' },
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Read file'),
          toolLocations: vi.fn().mockReturnValue([]),
          execute: vi
            .fn()
            .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' }),
        }),
      });
      mockConfig.getApprovalMode = vi
        .fn()
        .mockReturnValue(core.ApprovalMode.YOLO);
      const hidden = {
        type: 'text',
        text: 'hidden note',
        annotations: { audience: ['user'] },
      };
      mockClient.extMethod = vi.fn().mockResolvedValue({
        items: [
          { content: [hidden, { type: 'text', text: 'visible note' }] },
          { content: [hidden] },
        ],
      });
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [{ id: 'call-1', name: 'read_file', args: {} }],
              },
            },
          ]),
        )
        .mockResolvedValue(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'read file' }],
      });

      const secondCall = vi.mocked(mockChat.sendMessageStream).mock.calls[1];
      const sent = JSON.stringify(secondCall?.[1].message as Part[]);
      expect(sent).toContain('visible note');
      expect(sent).not.toContain('hidden note');
    });
  });
});
