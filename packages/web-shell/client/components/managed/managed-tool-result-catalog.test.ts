// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Message } from '../../adapters/types';
import { projectManagedToolResultCatalog } from './managed-tool-result-catalog';
import { blockedResult, result } from './managed-tool-result.test-fixtures';

interface FixtureTool {
  toolName?: string;
  title?: string;
  toolResult?: typeof result | typeof blockedResult;
  subTools?: FixtureTool[];
}

function toolGroup(tools: FixtureTool[], id = 'message-1'): Message {
  return {
    id,
    role: 'tool_group',
    tools: tools.map((tool, index) => ({
      callId: `call-${index}`,
      toolName: tool.toolName ?? 'run_shell_command',
      status: 'completed',
      title: tool.title,
      toolResult: tool.toolResult,
      subTools: tool.subTools?.map((child, childIndex) => ({
        callId: `call-${index}-${childIndex}`,
        toolName: child.toolName ?? 'read_file',
        status: 'completed',
        title: child.title,
        toolResult: child.toolResult,
        subTools: child.subTools?.map((nested, nestedIndex) => ({
          callId: `call-${index}-${childIndex}-${nestedIndex}`,
          toolName: nested.toolName ?? 'search',
          status: 'completed',
          title: nested.title,
          toolResult: nested.toolResult,
        })),
      })),
    })),
  } as Message;
}

describe('projectManagedToolResultCatalog', () => {
  it('projects session metadata, nested tools and stdout artifact presence', () => {
    const otherSession = {
      ...blockedResult,
      id: 'result-other',
      session_id: 'session-2',
      item_id: 'item-other',
    };
    const entries = projectManagedToolResultCatalog(
      [
        toolGroup([
          { toolResult: result, title: 'Run build' },
          {
            toolResult: {
              ...blockedResult,
              id: 'result-2',
              item_id: 'item-2',
              turn_id: 'turn-2',
            },
          },
          {
            toolResult: {
              ...result,
              id: 'result-nested',
              item_id: 'item-nested',
            },
            subTools: [
              {
                toolResult: {
                  ...result,
                  id: 'result-deep',
                  item_id: 'item-deep',
                },
              },
            ],
          },
        ]),
        toolGroup([{ toolResult: otherSession }], 'message-2'),
      ],
      'session-1',
    );
    expect(entries.map((entry) => entry.id)).toEqual([
      'item-1',
      'item-2',
      'item-nested',
      'item-deep',
    ]);
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    expect(byId.get('item-1')?.hasStdoutArtifact).toBe(true);
    expect(byId.get('item-1')?.toolTitle).toBe('Run build');
    expect(byId.get('item-2')?.hasStdoutArtifact).toBe(false);
    expect(byId.get('item-2')?.result.reason_code).toBe('storage_failed');
  });

  it('deduplicates repeated item projections by newest revision', () => {
    const stale = { ...result, projection_revision: 1 };
    const fresh = {
      ...result,
      projection_revision: 2,
      execution_status: 'error' as const,
    };
    const entries = projectManagedToolResultCatalog(
      [
        toolGroup([
          { toolResult: stale, title: 'Old title' },
          { toolResult: fresh, title: 'New title' },
          { toolResult: stale, title: 'Late stale' },
        ]),
      ],
      'session-1',
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.result.execution_status).toBe('error');
    expect(entries[0]?.toolTitle).toBe('New title');
    expect(entries[0]?.hasStdoutArtifact).toBe(true);
  });

  it('returns no entries without loaded messages or a matching session', () => {
    expect(projectManagedToolResultCatalog(undefined, 'session-1')).toEqual([]);
    expect(projectManagedToolResultCatalog([], 'session-1')).toEqual([]);
    expect(
      projectManagedToolResultCatalog(
        [toolGroup([{ toolResult: result }])],
        'session-2',
      ),
    ).toEqual([]);
    expect(
      projectManagedToolResultCatalog(
        [toolGroup([{ toolResult: result }])],
        '',
      ),
    ).toEqual([]);
  });
});
