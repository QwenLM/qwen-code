/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResumedSessionData } from '@qwen-code/qwen-code-core';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  collectSessionData,
  collectSessionMetadata,
  generateExportFilename,
  normalizeSessionData,
  toHtmlAsync,
  toJson,
  toJsonl,
  toMarkdown,
} from '@qwen-code/serve/support/ui/utils/export/index.js';
import {
  ARCHIVED_EXPORT_MAX_TRANSCRIPT_BYTES,
  exportSessionTranscript,
} from './session-export.js';

vi.mock(
  '@qwen-code/serve/support/ui/utils/export/index.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/serve/support/ui/utils/export/index.js')
    >()),
    collectSessionData: vi.fn(),
    collectSessionMetadata: vi.fn(),
    generateExportFilename: vi.fn(),
    normalizeSessionData: vi.fn(),
    toHtmlAsync: vi.fn(),
    toJson: vi.fn(),
    toJsonl: vi.fn(),
    toMarkdown: vi.fn(),
  }),
);

const sessionId = '550e8400-e29b-41d4-a716-446655440000';
const sessionData: ResumedSessionData = {
  conversation: {
    sessionId,
    projectHash: 'project-hash',
    startTime: '2025-01-01T00:00:00.000Z',
    lastUpdated: '2025-01-01T00:00:00.000Z',
    messages: [],
  },
  filePath: '/workspace/session.jsonl',
  lastCompletedUuid: null,
};

describe('exportSessionTranscript', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(collectSessionData).mockResolvedValue({
      sessionId,
      startTime: sessionData.conversation.startTime,
      messages: [],
    });
    vi.mocked(collectSessionMetadata).mockResolvedValue({
      sessionId,
      startTime: sessionData.conversation.startTime,
      exportTime: '2025-01-01T00:00:00.000Z',
      cwd: '/workspace',
      promptCount: 0,
      uniqueFiles: [],
    });
    vi.mocked(normalizeSessionData).mockImplementation((data) => data);
    vi.mocked(generateExportFilename).mockReturnValue('session.json');
    vi.mocked(toHtmlAsync).mockResolvedValue('');
    vi.mocked(toJson).mockReturnValue('{}');
    vi.mocked(toJsonl).mockReturnValue('');
    vi.mocked(toMarkdown).mockReturnValue('');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('loads archived storage when archiveState is archived', async () => {
    const loadArchivedSession = vi
      .spyOn(SessionService.prototype, 'loadArchivedSession')
      .mockResolvedValue(sessionData);
    const loadSession = vi.spyOn(SessionService.prototype, 'loadSession');

    await exportSessionTranscript({
      workspaceCwd: '/workspace',
      sessionId,
      format: 'json',
      archiveState: 'archived',
    });

    expect(ARCHIVED_EXPORT_MAX_TRANSCRIPT_BYTES).toBe(256 * 1024 * 1024);
    expect(loadArchivedSession).toHaveBeenCalledWith(sessionId, {
      maxBytes: ARCHIVED_EXPORT_MAX_TRANSCRIPT_BYTES,
    });
    expect(loadSession).not.toHaveBeenCalled();
  });

  it('loads active storage when archiveState is omitted', async () => {
    const loadArchivedSession = vi.spyOn(
      SessionService.prototype,
      'loadArchivedSession',
    );
    const loadSession = vi
      .spyOn(SessionService.prototype, 'loadSession')
      .mockResolvedValue(sessionData);

    await exportSessionTranscript({
      workspaceCwd: '/workspace',
      sessionId,
      format: 'json',
    });

    expect(loadSession).toHaveBeenCalledWith(sessionId);
    expect(loadArchivedSession).not.toHaveBeenCalled();
  });

  it('passes original records to the async HTML document renderer without replaying normalized messages', async () => {
    vi.spyOn(SessionService.prototype, 'loadSession').mockResolvedValue(
      sessionData,
    );
    vi.mocked(toHtmlAsync).mockResolvedValue('<html>exported</html>');

    const result = await exportSessionTranscript({
      workspaceCwd: '/workspace',
      sessionId,
      format: 'html',
    });

    expect(result.content).toBe('<html>exported</html>');
    expect(collectSessionMetadata).toHaveBeenCalledWith(
      sessionData.conversation,
      {},
    );
    expect(collectSessionData).not.toHaveBeenCalled();
    expect(normalizeSessionData).not.toHaveBeenCalled();
    expect(toHtmlAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        startTime: sessionData.conversation.startTime,
        metadata: expect.objectContaining({ sessionId }),
      }),
      sessionData.conversation.messages,
    );
  });

  it('still replays and normalizes messages for md/json/jsonl exports', async () => {
    vi.spyOn(SessionService.prototype, 'loadSession').mockResolvedValue(
      sessionData,
    );
    const normalized = {
      sessionId,
      startTime: sessionData.conversation.startTime,
      messages: [{ role: 'user', parts: [{ text: 'hi' }] }],
    };
    const renderers = { md: toMarkdown, json: toJson, jsonl: toJsonl } as const;
    for (const format of ['md', 'json', 'jsonl'] as const) {
      vi.clearAllMocks();
      vi.mocked(collectSessionData).mockResolvedValue({
        sessionId,
        startTime: sessionData.conversation.startTime,
        messages: [],
      });
      vi.mocked(normalizeSessionData).mockReturnValue(normalized as never);
      vi.mocked(generateExportFilename).mockReturnValue('session.out');
      vi.spyOn(SessionService.prototype, 'loadSession').mockResolvedValue(
        sessionData,
      );

      await exportSessionTranscript({
        workspaceCwd: '/workspace',
        sessionId,
        format,
      });

      expect(collectSessionData).toHaveBeenCalledWith(
        sessionData.conversation,
        {},
      );
      expect(normalizeSessionData).toHaveBeenCalled();
      expect(renderers[format]).toHaveBeenCalledWith(
        normalized,
        sessionData.conversation.messages,
      );
      expect(collectSessionMetadata).not.toHaveBeenCalled();
    }
  });
});
