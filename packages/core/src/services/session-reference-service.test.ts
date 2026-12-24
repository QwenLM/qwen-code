/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import type { Content, Part } from '@google/genai';
import { SessionReferenceService } from './session-reference-service.js';
import type { ChatRecord } from './chatRecordingService.js';
import {
  content,
  fnCall,
  fnResponse,
  modelText,
  userText,
} from '../test-utils/model-fixtures.js';

async function resolveS1(messages: unknown[], nextCursor?: string) {
  const readSessionReferencePage = vi
    .fn()
    .mockResolvedValue({ records: messages as ChatRecord[], nextCursor });
  const svc = new SessionReferenceService({ readSessionReferencePage });
  const signal = new AbortController().signal;
  const res = await svc.readPage('s1', 'cursor', signal);
  expect(readSessionReferencePage).toHaveBeenCalledWith('s1', 'cursor', signal);
  return { res };
}

const user = (text: string) => ({ type: 'user', message: userText(text) });

const assistant = (message: Content) => ({ type: 'assistant', message });

const toolResult = (
  toolCallResult: Record<string, unknown>,
  ...parts: Part[]
) => ({
  type: 'tool_result',
  toolCallResult,
  message: content('user', ...parts),
});

describe('SessionReferenceService', () => {
  it('keeps user + assistant text and drops thoughts', async () => {
    const { res } = await resolveS1([
      user('hi'),
      assistant(
        content('model', { thought: true, text: 'reason' }, { text: 'hello' }),
      ),
    ]);
    expect(res.text).toContain('User: hi');
    expect(res.text).toContain('Assistant: hello');
    expect(res.text).not.toContain('reason');
  });

  it('uses clean user display metadata for referenced text', async () => {
    const { res } = await resolveS1([
      {
        type: 'user',
        message: content(
          'user',
          { text: 'expanded model prompt' },
          {
            text: [
              '<qwen:user-prompt-submit-context>',
              'hook-only context',
              '</qwen:user-prompt-submit-context>',
            ].join('\n'),
          },
        ),
        systemPayload: {
          displayText: 'raw @file prompt',
          hookContext: 'hook-only context',
        },
      },
    ]);

    expect(res.text).toContain('User: raw @file prompt');
    expect(res.text).not.toContain('hook-only context');
  });

  it('uses the visible notification label instead of its model envelope', async () => {
    const { res } = await resolveS1([
      {
        type: 'user',
        subtype: 'notification',
        message: userText('notification model text'),
        systemPayload: { displayText: 'Background agent completed' },
      },
    ]);

    expect(res.text).toContain('User: Background agent completed');
    expect(res.text).not.toContain('notification model text');
  });

  it('collapses tool calls to one-line summaries without result bodies', async () => {
    const { res } = await resolveS1([
      toolResult({ callId: 'c1' }, fnResponse('read_file', { huge: 'BODY' })),
    ]);
    expect(res.text).toContain('[tool: read_file — ok]');
    expect(res.text).not.toContain('BODY');
  });

  it('marks a failed tool call as error', async () => {
    const { res } = await resolveS1([
      toolResult(
        { callId: 'c1', error: new Error('boom') },
        fnResponse('write_file', {}),
      ),
    ]);
    expect(res.text).toContain('[tool: write_file — error]');
  });

  it('marks a cancelled tool call as cancelled, not ok', async () => {
    const { res } = await resolveS1([
      toolResult(
        { callId: 'c1', status: 'cancelled' },
        fnResponse('read_file', {}),
      ),
    ]);
    expect(res.text).toContain('[tool: read_file — cancelled]');
    expect(res.text).not.toContain('[tool: read_file — ok]');
  });

  it('maps a successful tool call status to the ok display label', async () => {
    const { res } = await resolveS1([
      toolResult(
        { callId: 'c1', status: 'success' },
        fnResponse('read_file', {}),
      ),
    ]);
    expect(res.text).toContain('[tool: read_file — ok]');
    expect(res.text).not.toContain('success');
  });

  it('surfaces an error tool_result that has no functionResponse parts', async () => {
    const { res } = await resolveS1([
      toolResult({ callId: 'c1', error: new Error('permission denied') }),
    ]);
    // No functionResponse names to derive a tool line from; the record
    // contributes nothing to the slimmed output. Verify it does not throw
    // and the session still resolves.
    expect(JSON.parse(res.text)).toMatchObject({ excerpt: '' });
  });

  it('keeps assistant text on a turn that ALSO calls a tool', async () => {
    // An assistant turn that calls a tool is a SINGLE record carrying both the
    // text and the functionCall parts; the paired tool_result carries the
    // response. The assistant preamble must not be dropped.
    const { res } = await resolveS1([
      assistant(
        content(
          'model',
          { text: "I'll read the config to check X" },
          fnCall('read_file', {}),
        ),
      ),
      toolResult({ callId: 'c1' }, fnResponse('read_file', { huge: 'BODY' })),
    ]);
    expect(res.text).toContain("Assistant: I'll read the config to check X");
    // exactly one tool line (from the response side), not duplicated
    expect(res.text.match(/\[tool: read_file — ok\]/g)).toHaveLength(1);
    expect(res.text).not.toContain('BODY');
  });

  it('emits one tool line per parallel tool call in a single turn', async () => {
    const { res } = await resolveS1([
      toolResult(
        { callId: 'c1' },
        fnResponse('read_file', {}),
        fnResponse('grep', {}),
      ),
    ]);
    expect(res.text).toContain('[tool: read_file — ok]');
    expect(res.text).toContain('[tool: grep — ok]');
  });

  it('fits escaped UTF-8 and returns every character before advancing to older records', async () => {
    const longReply = '<大🙂'.repeat(6_000) + ' latest';
    const readSessionReferencePage = vi.fn().mockResolvedValue({
      records: [user('old turn'), assistant(modelText(longReply))],
      getCurrentCursor: () => 'current-page',
      nextCursor: 'older-page',
    });
    const service = new SessionReferenceService({ readSessionReferencePage });
    const signal = new AbortController().signal;
    const excerpts: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 20; i++) {
      const page = await service.readPage('s1', cursor, signal);
      expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(8_000);
      const result = JSON.parse(page.text);
      expect(result.next_cursor).toBe(page.nextCursor);
      expect(result.truncated).toBe(page.truncated);
      excerpts.push(result.excerpt);
      cursor = page.nextCursor;
      if (cursor === 'older-page') {
        expect(page.truncated).toBe(false);
        break;
      }
      expect(page.truncated).toBe(true);
      expect(cursor).toMatch(/^current-page\.[1-9]\d*$/);
    }
    expect(excerpts[0]).toContain('latest');
    expect(cursor).toBe('older-page');
    expect(excerpts.reverse().join('')).toBe(
      `User: old turn\nAssistant: ${longReply}`,
    );
    expect(readSessionReferencePage.mock.calls.slice(1)).toEqual(
      excerpts.slice(1).map(() => ['s1', 'current-page', signal]),
    );
  });

  it('returns a valid empty page for records with no visible text', async () => {
    const { res } = await resolveS1([
      { type: 'system', subtype: 'custom_title' },
    ]);
    expect(JSON.parse(res.text)).toMatchObject({
      excerpt: '',
      truncated: false,
    });
  });

  it('rejects a cursor that cannot fit in a subsequent tool call', async () => {
    await expect(resolveS1([user('hi')], 'a'.repeat(4_097))).rejects.toThrow(
      'exceeds the page budget',
    );
  });
});
