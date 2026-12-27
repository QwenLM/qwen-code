/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DISPATCHED_TODOS_LIMIT,
  MANAGED_GITLAB_PENDING_LIMIT,
  ManagedGitlabStateStore,
  SKIPPED_TODOS_LIMIT,
  computeTodoScanSignature,
  validManagedGitlabState,
  type ManagedGitlabState,
} from './managed-state.js';

function makeEvent(id: string) {
  return {
    accountGeneration: 1,
    platformEventId: id,
    semanticRevision: 1 as const,
    scope: {
      kind: 'chat_thread' as const,
      senderId: null,
      chatId: 'group/sub/repo',
      threadId: 'issue:42',
    },
    senderId: 'alice',
    chatId: 'group/sub/repo',
    threadId: 'issue:42',
    subject: 'Fix issue',
    text: 'please check this',
    attachments: [],
    replyContext: {
      projectPath: 'Group/Sub/Repo',
      targetType: 'issue' as const,
      iid: 42,
      senderId: 'alice',
    },
  };
}

describe('ManagedGitlabStateStore', () => {
  let prevHome: string | undefined;
  let qwenHome: string;
  let cwd: string;

  beforeEach(() => {
    prevHome = process.env['QWEN_HOME'];
    qwenHome = mkdtempSync(join(tmpdir(), 'gitlab-state-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'gitlab-state-ws-'));
    process.env['QWEN_HOME'] = qwenHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    rmSync(qwenHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  it('shares one lock directory per [name, baseUrl] and isolates ledgers by destination identity', () => {
    const a = new ManagedGitlabStateStore(
      'gl',
      cwd,
      'https://gitlab.com',
      'dest-a',
    );
    const b = new ManagedGitlabStateStore(
      'gl',
      cwd,
      'https://gitlab.com',
      'dest-b',
    );
    const otherHost = new ManagedGitlabStateStore(
      'gl',
      cwd,
      'https://gitlab.example.com',
      'dest-a',
    );
    expect(a.directory).toBe(b.directory);
    expect(a.file).not.toBe(b.file);
    expect(otherHost.directory).not.toBe(a.directory);
  });

  it('round-trips valid state and fails closed on corrupt JSON, invalid schema, or I/O error', () => {
    const store = new ManagedGitlabStateStore(
      'gl',
      cwd,
      'https://gitlab.com',
      'dest-a',
    );
    expect(store.load()).toBeUndefined();
    const state: ManagedGitlabState = {
      version: 1,
      generation: 1,
      instanceRefusals: 0,
      cursor: {
        initialized: true,
        initialTodoId: 95,
        lastTodoId: 100,
        dispatchedTodos: ['gitlab:todo:99'],
        skippedTodos: [97],
      },
      pending: [
        {
          eventId: 'gitlab:todo:100',
          event: makeEvent('gitlab:todo:100'),
          held: false,
        },
      ],
      outbound: [{ deliveryId: 'd1', ordinal: 0 }],
    };
    store.save(state);
    expect(store.load()).toEqual(state);

    writeFileSync(store.file, '{bad');
    expect(() => store.load()).toThrow(/is not valid JSON/);

    writeFileSync(
      store.file,
      JSON.stringify({
        ...state,
        pending: [{ ...state.pending[0], held: 'false' }],
      }),
    );
    expect(() => store.load()).toThrow(/is invalid/);

    rmSync(store.file);
    mkdirSync(store.file);
    expect(() => store.load()).toThrow(/could not be read/);
  });

  it('rejects malformed cursor, over-cap arrays, invalid replyContext, and mismatched eventId', () => {
    const valid: ManagedGitlabState = {
      version: 1,
      generation: 1,
      cursor: {
        initialized: true,
        initialTodoId: 5,
        lastTodoId: 10,
        dispatchedTodos: ['gitlab:todo:9'],
        skippedTodos: [],
      },
      pending: [
        { eventId: 'gitlab:todo:10', event: makeEvent('gitlab:todo:10') },
      ],
      outbound: [],
    };
    expect(validManagedGitlabState(valid)).toBe(true);

    // Invalid cursor shapes
    expect(
      validManagedGitlabState({
        ...valid,
        cursor: { initialized: 'yes', lastTodoId: 10, dispatchedTodos: [] },
      }),
    ).toBe(false);
    expect(
      validManagedGitlabState({
        ...valid,
        cursor: { initialized: true, lastTodoId: -1, dispatchedTodos: [] },
      }),
    ).toBe(false);
    expect(
      validManagedGitlabState({
        ...valid,
        cursor: {
          initialized: true,
          initialTodoId: -1,
          lastTodoId: 10,
          dispatchedTodos: [],
          skippedTodos: [],
        },
      }),
    ).toBe(false);
    expect(
      validManagedGitlabState({
        ...valid,
        cursor: {
          initialized: true,
          initialTodoId: 11,
          lastTodoId: 10,
          dispatchedTodos: [],
          skippedTodos: [],
        },
      }),
    ).toBe(false);
    expect(
      validManagedGitlabState({
        ...valid,
        cursor: {
          initialized: true,
          lastTodoId: 10,
          dispatchedTodos: Array.from(
            { length: DISPATCHED_TODOS_LIMIT + 1 },
            (_, i) => `gitlab:todo:${i}`,
          ),
          skippedTodos: [],
        },
      }),
    ).toBe(false);
    expect(
      validManagedGitlabState({
        ...valid,
        cursor: {
          initialized: true,
          initialTodoId: 5,
          lastTodoId: 10,
          dispatchedTodos: [],
          skippedTodos: [7, 7],
        },
      }),
    ).toBe(false);
    expect(
      validManagedGitlabState({
        ...valid,
        cursor: {
          initialized: true,
          initialTodoId: 5,
          lastTodoId: 10,
          dispatchedTodos: [],
          skippedTodos: [0],
        },
      }),
    ).toBe(false);
    expect(
      validManagedGitlabState({
        ...valid,
        cursor: {
          initialized: true,
          initialTodoId: 5,
          lastTodoId: 10,
          dispatchedTodos: [],
          skippedTodos: [9, 7],
        },
      }),
    ).toBe(false);
    expect(
      validManagedGitlabState({
        ...valid,
        cursor: {
          initialized: true,
          initialTodoId: 5,
          lastTodoId: 10,
          dispatchedTodos: [],
          skippedTodos: Array.from(
            { length: SKIPPED_TODOS_LIMIT + 1 },
            (_, i) => i + 1,
          ),
        },
      }),
    ).toBe(false);
    expect(
      validManagedGitlabState({
        ...valid,
        cursor: {
          ...valid.cursor,
          lastScanSignature: computeTodoScanSignature([{ id: 10 }, { id: 9 }]),
        },
      }),
    ).toBe(true);
    expect(
      validManagedGitlabState({
        ...valid,
        cursor: {
          ...valid.cursor,
          lastScanSignature: 'not-a-sha256',
        },
      }),
    ).toBe(false);
    expect(
      validManagedGitlabState({
        ...valid,
        cursor: {
          ...valid.cursor,
          lastScanSignature: 'A'.repeat(64),
        },
      }),
    ).toBe(false);

    // Over-cap pending
    expect(
      validManagedGitlabState({
        ...valid,
        pending: Array.from(
          { length: MANAGED_GITLAB_PENDING_LIMIT + 1 },
          (_, i) => ({
            eventId: `gitlab:todo:${i}`,
            event: makeEvent(`gitlab:todo:${i}`),
          }),
        ),
      }),
    ).toBe(false);

    // Invalid replyContext fields (traversal path, bad targetType, non-positive iid, empty senderId)
    expect(
      validManagedGitlabState({
        ...valid,
        pending: [
          {
            eventId: 'gitlab:todo:10',
            event: {
              ...makeEvent('gitlab:todo:10'),
              replyContext: {
                projectPath: '../evil',
                targetType: 'issue',
                iid: 42,
                senderId: 'alice',
              },
            },
          },
        ],
      }),
    ).toBe(false);
    expect(
      validManagedGitlabState({
        ...valid,
        pending: [
          {
            eventId: 'gitlab:todo:10',
            event: {
              ...makeEvent('gitlab:todo:10'),
              replyContext: {
                projectPath: 'owner/repo',
                targetType: 'snippet',
                iid: 42,
                senderId: 'alice',
              },
            },
          },
        ],
      }),
    ).toBe(false);
    expect(
      validManagedGitlabState({
        ...valid,
        pending: [
          {
            eventId: 'gitlab:todo:10',
            event: {
              ...makeEvent('gitlab:todo:10'),
              replyContext: {
                projectPath: 'owner/repo',
                targetType: 'mr',
                iid: 0,
                senderId: 'alice',
              },
            },
          },
        ],
      }),
    ).toBe(false);
    expect(
      validManagedGitlabState({
        ...valid,
        pending: [
          {
            eventId: 'gitlab:todo:10',
            event: {
              ...makeEvent('gitlab:todo:10'),
              replyContext: {
                projectPath: 'owner/repo',
                targetType: 'mr',
                iid: 7,
                senderId: '',
              },
            },
          },
        ],
      }),
    ).toBe(false);

    // Mismatched platformEventId vs eventId
    expect(
      validManagedGitlabState({
        ...valid,
        pending: [
          {
            eventId: 'gitlab:todo:10',
            event: makeEvent('gitlab:todo:11'),
          },
        ],
      }),
    ).toBe(false);
  });
});
