/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Part } from '@google/genai';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { enforceFunctionResponseBudget } from '@qwen-code/qwen-code-core/tools/tool-response-finalizer.js';
import {
  HostedToolResultSession,
  formatHostedToolResultReference,
  isHostedToolResultReferenceCandidate,
  pageHostedToolResultContent,
  parseHostedToolResultReference,
  toolResultContentDigest,
  validateHostedToolResultReadArgs,
} from './hosted-tool-result-reference.js';

describe('hosted-tool-result-reference', () => {
  it('formats and round-trips canonical references including special callId characters', () => {
    const content = 'row-0000:abcdef\nrow-0001:123456';
    for (const callId of [
      'call_qwen_1',
      'call:ns/1!*(test)',
      '550e8400-e29b-41d4-a716-446655440000',
    ]) {
      const ref = formatHostedToolResultReference(callId, content);
      expect(ref).toBeDefined();
      expect(isHostedToolResultReferenceCandidate(ref!)).toBe(true);
      const parsed = parseHostedToolResultReference(ref!);
      expect(parsed).toEqual({
        callId,
        digestPrefix: toolResultContentDigest(content).slice(0, 32),
        canonical: ref,
      });
    }
  });

  it('rejects non-canonical, malformed, control-char, and oversized callIds', () => {
    const digest = toolResultContentDigest('hello').slice(0, 32);
    expect(formatHostedToolResultReference('', 'hello')).toBeUndefined();
    expect(formatHostedToolResultReference('.', 'hello')).toBeUndefined();
    expect(formatHostedToolResultReference('..', 'hello')).toBeUndefined();
    expect(
      formatHostedToolResultReference('a'.repeat(257), 'hello'),
    ).toBeUndefined();
    expect(formatHostedToolResultReference('bad\nid', 'hello')).toBeUndefined();

    for (const invalid of [
      `tool-result://./${digest}`,
      `tool-result://../${digest}`,
      `tool-result://call_1/${digest.toUpperCase()}`,
      `tool-result://call_1/${digest.slice(0, 31)}`,
      `tool-result://call_1/${digest}a`,
      `tool-result://call_1/${digest}/extra`,
      `tool-result://%61/${digest}`, // redundant percent-encoding
      `tool-result://call%2f1/${digest}`, // lowercase percent-encoding
      `tool-result://call%0A1/${digest}`, // control character
      `TOOL-RESULT://call_1/${digest}`,
      '/tmp/tool-results/call_1.txt',
    ]) {
      expect(parseHostedToolResultReference(invalid)).toBeUndefined();
    }
    expect(
      isHostedToolResultReferenceCandidate(`TOOL-RESULT://call_1/${digest}`),
    ).toBe(true);
  });

  it('validates read_file arguments strictly for tool-result:// references', () => {
    const ref = formatHostedToolResultReference('call_1', 'payload')!;
    expect(
      validateHostedToolResultReadArgs(
        { file_path: ref, offset: 10, limit: 5, pages: null },
        ref,
      ),
    ).toEqual({
      input: { file_path: ref, offset: 10, limit: 5 },
    });

    expect(
      validateHostedToolResultReadArgs(
        { file_path: ref, extension_source: { extensionId: 'ext' } },
        ref,
      ).error,
    ).toContain('extension_source');
    expect(
      validateHostedToolResultReadArgs({ file_path: ref, pages: '1-2' }, ref)
        .error,
    ).toContain('pages');
    expect(
      validateHostedToolResultReadArgs({ file_path: ref, offset: -1 }, ref)
        .error,
    ).toContain('offset');
    expect(
      validateHostedToolResultReadArgs({ file_path: ref, offset: 1.5 }, ref)
        .error,
    ).toContain('offset');
    expect(
      validateHostedToolResultReadArgs({ file_path: ref, limit: 0 }, ref).error,
    ).toContain('limit');
    expect(
      validateHostedToolResultReadArgs({ file_path: ref, extra: true }, ref)
        .error,
    ).toContain('extra');
    expect(
      validateHostedToolResultReadArgs(
        { file_path: 'tool-result://bad' },
        'tool-result://bad',
      ).error,
    ).toContain('Invalid tool-result:// reference');
  });

  it('pages 1200 rows accurately and respects budget chunk caps', () => {
    const rows = Array.from(
      { length: 1200 },
      (_, i) => `${String(i).padStart(4, '0')}:payload_${i.toString(16)}`,
    );
    const content = rows.join('\n');
    const ref = formatHostedToolResultReference('call_rows', content)!;

    const row600 = pageHostedToolResultContent({
      reference: ref,
      content,
      offset: 600,
      limit: 1,
      toolOutputBudget: 8192,
    });
    expect(row600).toBe(
      `Lines 600-600 of 1200 from ${ref}; next offset: 601\n\n${rows[600]}`,
    );

    const chunk = pageHostedToolResultContent({
      reference: ref,
      content,
      offset: 0,
      toolOutputBudget: 8192,
    });
    const body = chunk.split('\n\n')[1];
    expect(body.length).toBeLessThanOrEqual(4096);
    expect(chunk).toContain('; next offset:');

    const tail = pageHostedToolResultContent({
      reference: ref,
      content,
      offset: 1198,
      limit: 10,
      toolOutputBudget: 8192,
    });
    expect(tail).toBe(
      `Lines 1198-1199 of 1200 from ${ref} (end)\n\n${rows[1198]}\n${rows[1199]}`,
    );

    const pastEnd = pageHostedToolResultContent({
      reference: ref,
      content,
      offset: 1200,
    });
    expect(pastEnd).toContain('past the end');
  });

  it('splits overlong single-line payloads into virtual lines without breaking surrogate pairs', () => {
    // 1999 ASCII chars + 1 emoji (2 UTF-16 code units) + more ASCII crosses the 2000 boundary
    const emoji = '😀';
    const content = `${'a'.repeat(1999)}${emoji}${'b'.repeat(2500)}`;
    const ref = formatHostedToolResultReference('call_single', content)!;

    const first = pageHostedToolResultContent({
      reference: ref,
      content,
      offset: 0,
      limit: 1,
    });
    const second = pageHostedToolResultContent({
      reference: ref,
      content,
      offset: 1,
      limit: 1,
    });
    const third = pageHostedToolResultContent({
      reference: ref,
      content,
      offset: 2,
      limit: 1,
    });

    const p0 = first.split('\n\n')[1];
    const p1 = second.split('\n\n')[1];
    const p2 = third.split('\n\n')[1];
    expect(p0).toBe('a'.repeat(1999));
    expect(p1.startsWith(emoji)).toBe(true);
    expect(p0 + p1 + p2).toBe(content);
    expect(third).toContain('(end)');
  });

  it('recovers a 5,000-char single-line payload losslessly under a 1,024-char budget through the real finalizer', async () => {
    const content = Array.from(
      { length: 500 },
      (_, i) => `[${String(i).padStart(3, '0')}:abcdef]`,
    ).join('');
    expect(content.length).toBe(6_000);
    const ref = formatHostedToolResultReference('call_small_budget', content)!;
    const budget = 1_024;

    let offset: number | undefined = 0;
    let reconstructed = '';
    let pages = 0;
    while (offset !== undefined) {
      const page = pageHostedToolResultContent({
        reference: ref,
        content,
        offset,
        limit: 1,
        toolOutputBudget: budget,
      });
      expect(page.length).toBeLessThanOrEqual(budget);
      const parts: Part[] = [
        {
          functionResponse: {
            id: `read_${pages}`,
            name: 'read_file',
            response: { output: page },
          },
        },
      ];
      const [finalized] = enforceFunctionResponseBudget(
        [
          {
            callId: `read_${pages}`,
            toolName: 'read_file',
            responseParts: parts,
          },
        ],
        budget,
      );
      const sent = finalized.responseParts[0].functionResponse?.response?.[
        'output'
      ] as string;
      expect(sent).toBe(page);
      const sep = sent.indexOf('\n\n');
      const header = sent.slice(0, sep);
      reconstructed += sent.slice(sep + 2);
      const next = /next offset: (\d+)$/.exec(header);
      offset = next ? Number(next[1]) : undefined;
      pages++;
      expect(pages).toBeLessThan(30);
    }
    expect(reconstructed).toBe(content);
  });

  it('memoizes journal projection across repeated misses and bounds in-memory cache with journal fallback', async () => {
    const makePart = (id: string, text: string): Part => ({
      functionResponse: {
        id,
        name: 'run_shell_command',
        response: { output: text },
      },
    });
    const records: ChatRecord[] = [
      {
        uuid: 'r1',
        type: 'tool_result',
        timestamp: '2026-01-01T00:00:00.000Z',
        message: {
          parts: [
            makePart('c1', 'alpha-payload'),
            makePart('c2', 'beta-payload'),
          ],
        },
      } as ChatRecord,
    ];
    const loadProjectedRecords = vi.fn(async () => records);
    const session = new HostedToolResultSession(
      {
        loadProjectedRecords,
        toResponse: (name, id, parts) => [
          {
            functionResponse: {
              id,
              name,
              response: { output: parts[0]?.text },
            },
          },
        ],
        toError: (name, id, _parts, message) => [
          { functionResponse: { id, name, response: { error: message } } },
        ],
        fitsInline: () => true,
        commit: async () => undefined,
      },
      { maxCallIds: 1, maxChars: 20 },
    );

    // Two restored-session misses share a single projection read.
    const ref1 = await session.resolve(
      {
        functionCallId: 'c1',
        toolName: 'run_shell_command',
        content: 'alpha-payload',
      },
      true,
    );
    const ref2 = await session.resolve(
      {
        functionCallId: 'c2',
        toolName: 'run_shell_command',
        content: 'beta-payload',
      },
      true,
    );
    expect(ref1).toBe(formatHostedToolResultReference('c1', 'alpha-payload'));
    expect(ref2).toBe(formatHostedToolResultReference('c2', 'beta-payload'));
    expect(loadProjectedRecords).toHaveBeenCalledTimes(1);

    // Recording beyond maxCallIds evicts older entries; lookup falls back to journal after invalidation.
    session.record([makePart('c1', 'alpha-payload')]);
    session.record([makePart('c3', 'gamma-payload')]);
    const ref1AfterEvict = await session.resolve(
      {
        functionCallId: 'c1',
        toolName: 'run_shell_command',
        content: 'alpha-payload',
      },
      true,
    );
    expect(ref1AfterEvict).toBe(ref1);
    expect(loadProjectedRecords).toHaveBeenCalledTimes(2);
  });
});
