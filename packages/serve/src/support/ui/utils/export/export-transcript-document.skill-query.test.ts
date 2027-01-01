/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  assertExportTranscriptDocumentV1,
  createExportTranscriptDocumentV1,
} from './export-transcript-document.js';

const EXPORT_OPTIONS = {
  rendererVersion: '0.21.11-test.1',
  exportedAt: '2026-08-16T01:00:00.000Z',
} as const;

function record(
  uuid: string,
  parentUuid: string | null,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    uuid,
    parentUuid,
    sessionId: 'raw-session-id',
    timestamp: '2026-08-16T00:00:00.000Z',
    cwd: '/Users/tester/project',
    version: 'test',
    type: 'user',
    message: { role: 'user', parts: [{ text: uuid }] },
    ...overrides,
  };
}

const sessionData = {
  startTime: '2026-08-16T00:00:00.000Z',
  metadata: {
    sessionId: 'session',
    startTime: '2026-08-16T00:00:00.000Z',
    exportTime: '2026-08-16T01:00:00.000Z',
    cwd: '/Users/tester/project',
    gitRepo: 'qwen-code',
    gitBranch: 'feat/transcript',
    model: 'qwen-test',
    channel: 'cli',
    promptCount: 1,
    totalTokens: 12,
    filesWritten: 0,
    linesAdded: 0,
    linesRemoved: 0,
    uniqueFiles: [],
  },
};

describe('ExportTranscriptDocumentV1 Skill query marker', () => {
  it('marks Skill query blocks without exporting the query text', () => {
    const queryText = 'private query phrase';
    const document = createExportTranscriptDocumentV1(
      [
        record('skill-call', null, {
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'skill-1',
                  name: 'skill',
                  args: { query: queryText },
                },
              },
            ],
          },
        }),
        record('skill-result', 'skill-call', {
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'skill-1',
                  name: 'skill',
                  response: { output: 'No skills matched' },
                },
              },
            ],
          },
          toolCallResult: {
            callId: 'skill-1',
            status: 'success',
            resultDisplay: 'No skills matched',
          },
        }),
      ],
      sessionData,
      EXPORT_OPTIONS,
    );
    const tool = document.blocks.find((block) => block.kind === 'tool');
    expect(tool).toMatchObject({
      kind: 'tool',
      toolName: 'skill',
      skillQuery: true,
      preview: {
        kind: 'key_value',
        rows: [{ label: 'Query', value: '[redacted]' }],
      },
    });
    expect(JSON.stringify(document)).not.toContain(queryText);
    expect(() => assertExportTranscriptDocumentV1(document)).not.toThrow();
  });
});
