/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { EXPORT_TRANSCRIPT_RENDERER_VERSION } from '@qwen-code/web-templates';
import { createExportTranscriptDocumentV1 } from '../export-transcript-document.js';
import {
  createStreamingHtmlExporter,
  renderExportTranscriptDocumentToHtml,
  toHtml,
  toHtmlAsync,
} from './html.js';

const session = {
  sessionId: 'synthetic',
  startTime: '2026-12-01T01:00:00.000Z',
  messages: [],
};
const call = {
  id: 'private-call',
  name: 'SkIlL',
  args: { skill: 'private-name', args: 'private-input', path: '/private-path' },
};
const output = 'private-body /private-path/SKILL.md';
const records = [
  { type: 'user', message: { role: 'user', parts: [{ text: 'ordinary' }] } },
  {
    type: 'assistant',
    message: { role: 'model', parts: [{ functionCall: call }] },
  },
  {
    type: 'tool_result',
    message: {
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: call.id,
            name: call.name,
            response: { output },
          },
        },
      ],
    },
    toolCallResult: { callId: call.id, resultDisplay: output },
  },
].map((record, index) => ({
  ...record,
  uuid: `record-${index}`,
  parentUuid: index ? `record-${index - 1}` : null,
  sessionId: session.sessionId,
  timestamp: session.startTime,
  cwd: '/test',
  version: 'test',
}));

it('omits repeated Skill data from every HTML path without changing replay', async () => {
  const before = structuredClone(records);
  const stream = createStreamingHtmlExporter();
  records.forEach((record) => stream.addRecord(record));
  for (const html of [
    toHtml(session, records),
    await toHtmlAsync(session, records),
    (await stream.finishChunks(session)).join(''),
  ]) {
    expect(html).not.toContain('private-');
    expect(html).toContain('ordinary');
    expect(html).toContain('"status":"completed"');
    expect(html).toContain('"title":"Skill"');
    expect(html).toContain('"complete":false');
  }
  expect(records).toEqual(before);
});

it('minimizes legacy failed calls and matching permissions, not other tools', () => {
  const document = createExportTranscriptDocumentV1(records, session, {
    rendererVersion: EXPORT_TRANSCRIPT_RENDERER_VERSION,
    exportedAt: session.startTime,
  });
  const tool = document.blocks.find((block) => block.kind === 'tool')!;
  const preview = { kind: 'generic', summary: 'private-input' } as const;
  const legacy = {
    ...document,
    blocks: [
      {
        ...tool,
        title: 'private-title',
        status: 'failed' as const,
        toolKind: 'private-kind',
        subagentType: 'private-agent',
        preview,
        resultPreview: { kind: 'text' as const, text: output },
      },
      {
        kind: 'permission' as const,
        id: 'block-7',
        clientReceivedAt: 0,
        createdAt: 0,
        updatedAt: 0,
        requestId: 'permission-8',
        toolCallId: tool.toolCallId,
        title: 'private-permission',
        options: [
          { optionId: 'permission-option-9', label: output, raw: null },
        ],
        preview,
      },
      {
        ...tool,
        id: 'block-10',
        toolCallId: 'tool-call-11',
        toolName: 'skill_search',
        title: 'ordinary tool',
        resultPreview: { kind: 'text' as const, text: 'ordinary output' },
      },
    ],
  };
  const before = structuredClone(legacy);
  const html = renderExportTranscriptDocumentToHtml(legacy);
  expect(html).not.toContain('private-');
  expect(html).toContain('"status":"failed"');
  expect(html).toContain('ordinary output');
  expect(legacy).toEqual(before);
});
