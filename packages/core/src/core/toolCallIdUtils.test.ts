/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Content, FunctionCall, Part } from '@google/genai';
import {
  collectToolCallIdsFromHistory,
  dedupeToolCallsById,
  getCachedToolCallFingerprint,
  getFunctionCallFingerprint,
  getProviderToolCallId,
  getToolCallFingerprint,
  isReplayOfHandledToolCall,
  normalizeModelToolCallIds,
  PROVIDER_TOOL_CALL_ID_METADATA,
  recordHandledToolCall,
  reserveModelToolCallId,
} from './toolCallIdUtils.js';
import {
  markToolCallArgumentsComplete,
  markToolCallArgumentsIncomplete,
  toolCallArgumentsWereComplete,
  toolCallArgumentsWereIncomplete,
} from './incomplete-tool-call-args.js';

describe('toolCallIdUtils', () => {
  it('suffixes cross-turn duplicate ids and drops same-turn replays', () => {
    const history: Content[] = [
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'dup_id_0001',
              name: 'read_file',
              args: { file_path: 'a.ts' },
            },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'dup_id_0001',
              name: 'read_file',
              response: { output: 'A' },
            },
          },
        ],
      },
    ];
    const seenIds = collectToolCallIdsFromHistory(history);
    const turnRawIds = new Set<string>();
    const parts: Part[] = [
      {
        functionCall: {
          id: 'dup_id_0001',
          name: 'read_file',
          args: { file_path: 'b.ts' },
        },
      },
      {
        functionCall: {
          id: 'dup_id_0001',
          name: 'read_file',
          args: { file_path: 'b.ts' },
        },
      },
      { text: 'done' },
    ];

    const normalized = normalizeModelToolCallIds(parts, seenIds, turnRawIds);

    expect(normalized).toEqual([
      {
        functionCall: {
          id: 'dup_id_0001__qwen_dup_2',
          name: 'read_file',
          args: { file_path: 'b.ts' },
        },
        partMetadata: { [PROVIDER_TOOL_CALL_ID_METADATA]: 'dup_id_0001' },
      },
      { text: 'done' },
    ]);
    expect(getProviderToolCallId(normalized[0]!.functionCall!)).toBe(
      'dup_id_0001',
    );
    expect(seenIds.has('dup_id_0001__qwen_dup_2')).toBe(true);
    const compactedIds = collectToolCallIdsFromHistory([
      { role: 'model', parts: normalized },
    ]);
    expect(reserveModelToolCallId('dup_id_0001', compactedIds, new Map())).toBe(
      'dup_id_0001__qwen_dup_3',
    );
  });

  it('generates stable non-empty ids for missing functionCall ids', () => {
    const seenIds = new Set<string>(['call_qwen_1']);

    const normalized = normalizeModelToolCallIds(
      [
        { functionCall: { name: 'first', args: {} } },
        { functionCall: { name: 'second', args: {} } },
      ],
      seenIds,
      new Set<string>(),
    );

    expect(normalized.map((part) => part.functionCall?.id)).toEqual([
      'call_qwen_2',
      'call_qwen_3',
    ]);
    expect(
      normalized.map((part) => getProviderToolCallId(part.functionCall!)),
    ).toEqual([undefined, undefined]);
  });

  it('carries the incomplete-arguments marker across normalization', () => {
    const parts: Part[] = [
      { functionCall: { id: 'call-1', name: 'write_file', args: {} } },
      { functionCall: { name: 'read_file', args: {} } },
    ];
    markToolCallArgumentsIncomplete([parts[0]!]);

    const normalized = normalizeModelToolCallIds(
      parts,
      new Set<string>(),
      new Set<string>(),
    );

    // The marker is non-enumerable, so the `{ ...functionCall, id }` rebuild
    // drops it unless it is re-attached — and without it both scheduler
    // consumers of `hadIncompleteArguments` are unreachable (#12970).
    expect(toolCallArgumentsWereIncomplete(normalized[0]!.functionCall!)).toBe(
      true,
    );
    expect(toolCallArgumentsWereIncomplete(normalized[1]!.functionCall!)).toBe(
      false,
    );
    // Still invisible to enumeration, so it cannot leak into history or a log.
    expect(Object.keys(normalized[0]!.functionCall!)).toEqual([
      'id',
      'name',
      'args',
    ]);
  });

  it('carries the complete-arguments marker across normalization', () => {
    const parts: Part[] = [
      { functionCall: { id: 'call-1', name: 'structured_output', args: {} } },
      { functionCall: { name: 'read_file', args: {} } },
    ];
    markToolCallArgumentsComplete([parts[0]!]);

    const normalized = normalizeModelToolCallIds(
      parts,
      new Set<string>(),
      new Set<string>(),
    );

    expect(toolCallArgumentsWereComplete(normalized[0]!.functionCall!)).toBe(
      true,
    );
    expect(toolCallArgumentsWereComplete(normalized[1]!.functionCall!)).toBe(
      false,
    );
    expect(toolCallArgumentsWereIncomplete(normalized[0]!.functionCall!)).toBe(
      false,
    );
    expect(Object.keys(normalized[0]!.functionCall!)).toEqual([
      'id',
      'name',
      'args',
    ]);
  });

  it('reserves a fresh model tool call id', () => {
    const usedIds = new Set<string>();
    const reservedIds = new Map<string, string>();

    expect(reserveModelToolCallId('call-1', usedIds, reservedIds)).toBe(
      'call-1',
    );
    expect(reservedIds.get('call-1')).toBe('call-1');
    expect(usedIds.has('call-1')).toBe(true);
  });

  it('returns the same id when reserving a raw id repeatedly', () => {
    const usedIds = new Set<string>(['call-1']);
    const reservedIds = new Map<string, string>();

    const first = reserveModelToolCallId('call-1', usedIds, reservedIds);
    const second = reserveModelToolCallId('call-1', usedIds, reservedIds);

    expect(first).toBe('call-1__qwen_dup_2');
    expect(second).toBe(first);
    expect([...usedIds]).toEqual(['call-1', 'call-1__qwen_dup_2']);
  });

  it('normalizes a colliding raw id to its reserved suffixed id', () => {
    const usedIds = new Set<string>(['call-1']);
    const reservedIds = new Map<string, string>();
    const reservedId = reserveModelToolCallId('call-1', usedIds, reservedIds);

    const normalized = normalizeModelToolCallIds(
      [
        {
          functionCall: { id: 'call-1', name: 'read_file', args: {} },
        },
      ],
      usedIds,
      new Set<string>(),
      reservedIds,
    );

    expect(reservedId).toBe('call-1__qwen_dup_2');
    expect(normalized[0]?.functionCall?.id).toBe(reservedId);
    expect(getProviderToolCallId(normalized[0]!.functionCall!)).toBe('call-1');
  });

  it('deduplicates direct function call batches by id', () => {
    const calls = [
      { id: 'call_1', name: 'read_file', args: { file_path: 'a.ts' } },
      { id: 'call_1', name: 'read_file', args: { file_path: 'a.ts' } },
      { id: 'call_2', name: 'read_file', args: { file_path: 'b.ts' } },
      { name: 'missing_id', args: {} },
      { name: 'missing_id_again', args: {} },
    ];

    expect(dedupeToolCallsById(calls)).toEqual([
      calls[0],
      calls[2],
      calls[3],
      calls[4],
    ]);
  });

  describe('replay detection fingerprints', () => {
    it('treats a handled id as a replay only when name and args match', () => {
      const handled = new Map<string, string>();
      recordHandledToolCall(
        handled,
        'shell_0',
        getToolCallFingerprint('run_shell_command', { command: 'ls -la' }),
      );

      expect(
        isReplayOfHandledToolCall(
          handled,
          'shell_0',
          getToolCallFingerprint('run_shell_command', { command: 'ls -la' }),
        ),
      ).toBe(true);
      expect(
        isReplayOfHandledToolCall(
          handled,
          'shell_0',
          getToolCallFingerprint('run_shell_command', {
            command: 'git status',
          }),
        ),
      ).toBe(false);
      expect(
        isReplayOfHandledToolCall(
          handled,
          'shell_0',
          getToolCallFingerprint('read_file', { command: 'ls -la' }),
        ),
      ).toBe(false);
      expect(
        isReplayOfHandledToolCall(
          handled,
          'shell_1',
          getToolCallFingerprint('run_shell_command', { command: 'ls -la' }),
        ),
      ).toBe(false);
    });

    it('ignores argument key order in fingerprints', () => {
      expect(getToolCallFingerprint('edit', { a: 1, b: [2, 3] })).toBe(
        getToolCallFingerprint('edit', { b: [2, 3], a: 1 }),
      );
      expect(getToolCallFingerprint('edit', { a: 1 })).not.toBe(
        getToolCallFingerprint('edit', { a: 2 }),
      );
    });

    it('caches the fingerprint per carrier object, hashing args once', () => {
      const request = {
        name: 'run_shell_command',
        args: { command: 'echo once' },
      };
      const first = getCachedToolCallFingerprint(
        request,
        request.name,
        request.args,
      );
      expect(first).toBe(
        getToolCallFingerprint('run_shell_command', { command: 'echo once' }),
      );

      // Mutating the args afterwards must not change the cached identity:
      // the cache assumes a carrier's call identity never changes, so the
      // second lookup is a pure cache hit with no re-hash.
      request.args.command = 'echo mutated';
      expect(
        getCachedToolCallFingerprint(request, request.name, request.args),
      ).toBe(first);
    });

    it('serves getFunctionCallFingerprint cache hits without rehashing', () => {
      const functionCall: FunctionCall = {
        id: 'call_cache',
        name: 'write_file',
        args: { file_path: 'a.ts', content: 'original' },
      };

      const first = getFunctionCallFingerprint(functionCall);
      (functionCall.args as Record<string, unknown>)['content'] = 'mutated';

      expect(getFunctionCallFingerprint(functionCall)).toBe(first);
    });

    it('keeps the first occurrence when recording a colliding id', () => {
      const handled = new Map<string, string>();
      recordHandledToolCall(
        handled,
        'shell_0',
        getToolCallFingerprint('run_shell_command', { command: 'first' }),
      );
      recordHandledToolCall(
        handled,
        'shell_0',
        getToolCallFingerprint('run_shell_command', { command: 'second' }),
      );

      expect(
        isReplayOfHandledToolCall(
          handled,
          'shell_0',
          getToolCallFingerprint('run_shell_command', { command: 'first' }),
        ),
      ).toBe(true);
      expect(
        isReplayOfHandledToolCall(
          handled,
          'shell_0',
          getToolCallFingerprint('run_shell_command', { command: 'second' }),
        ),
      ).toBe(false);
    });
  });
});
