// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '../adapters/types';
import type { DaemonConnectionState } from '../daemon/session/types';
import { RecentSessions, useRecentSession } from '../hooks/useRecentSession';
import { I18nProvider } from '../i18n';
import {
  McpAppGeneratedUiOwnerContext,
  type McpAppGeneratedUiInvalidation,
  type McpAppGeneratedUiOwner,
} from '../mcpAppHostContext';
import { MessageList } from './MessageList';
import { SessionPreview } from './SessionPreview';
import { restoreTurnFolds, type SessionSnapshot } from './session-reading';

function message(text: string, id = text): Message {
  return {
    role: 'user',
    id,
    content: text,
    sourceRecordIds: [text],
    sourceBlockIds: [id],
  };
}

describe('recent transcript limits', () => {
  it('evicts by recency and estimated retained size, including attachments', () => {
    const cache = new RecentSessions('daemon');
    const save = (id: string, content: string) =>
      cache.save(id, 'workspace', {
        messages: [{ role: 'user', id, content }],
        position: { folds: new Map() },
      });
    for (const id of ['a', 'b', 'c', 'd', 'e', 'a', 'f']) save(id, 'small');
    expect(cache.get('b', 'workspace')).toBeUndefined();
    expect(cache.get('a', 'workspace')).toBeDefined();
    for (const id of ['a', 'b', 'c', 'd', 'e']) save(id, 'x'.repeat(920_000));
    expect(cache.get('a', 'workspace')).toBeUndefined();
    expect(cache.get('b', 'workspace')).toBeDefined();
    cache.save('b', 'workspace', {
      messages: [
        {
          role: 'user',
          id: 'large',
          content: '',
          files: [
            {
              name: 'file',
              mimeType: 'text/plain',
              data: new Blob([new Uint8Array(2 * 1024 * 1024)]),
            },
          ],
        },
      ],
      position: { folds: new Map() },
    });
    expect(cache.get('b', 'workspace')).toBeUndefined();
  });

  it('remaps explicit folds by persisted identity when the page shifts', () => {
    expect(
      restoreTurnFolds([message('other', '1'), message('saved', '2')], {
        folds: new Map([['user:saved', false]]),
      }),
    ).toEqual(new Map([['2', false]]));
  });
});

const listeners = new Set<(event: McpAppGeneratedUiInvalidation) => void>();
const owner: McpAppGeneratedUiOwner = {
  scopeId: 'daemon',
  subscribeInvalidation(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  invalidate(event) {
    for (const listener of listeners) listener(event);
  },
  captureSessionDeletion: () => vi.fn(),
};
const retry = vi.fn();
const loadMore = vi.fn(async () => {});
function Chat({
  connection,
  rows,
  hasMore,
  blocks,
}: {
  connection: DaemonConnectionState;
  rows: Message[];
  hasMore: boolean;
  blocks?: DaemonTranscriptBlock[];
}) {
  const transcriptBlocks: DaemonTranscriptBlock[] =
    blocks ??
    rows.map((row): DaemonTranscriptBlock => {
      if (row.role === 'assistant') {
        return {
          id: row.id,
          sourceRecordIds: row.sourceRecordIds,
          kind: 'assistant',
          text: row.content,
          clientReceivedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        };
      }
      if (row.role === 'user') {
        return {
          id: row.id,
          sourceRecordIds: row.sourceRecordIds,
          kind: 'user',
          text: row.content,
          clientReceivedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        };
      }
      if (row.role === 'system' && row.source === 'prompt_cancelled') {
        return {
          id: row.id,
          sourceRecordIds: row.sourceRecordIds,
          kind: 'prompt_cancelled',
          clientReceivedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        };
      }
      return {
        id: row.id,
        sourceRecordIds: row.sourceRecordIds,
        kind: 'status',
        text: 'content' in row ? row.content : '',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      };
    });
  const { reading, preview, replyOnReturn } = useRecentSession(
    connection,
    transcriptBlocks,
    {
      hasMore,
      loading: false,
      capacityReached: false,
      paginationError: false,
      loadMore,
    },
  );
  if (preview)
    return (
      <SessionPreview
        snapshot={preview}
        onRetry={connection.status === 'error' ? retry : undefined}
      />
    );
  return (
    <>
      <output data-returned-reply={replyOnReturn} />
      <MessageList
        key={connection.sessionId}
        messages={rows}
        sessionReading={reading}
        pendingApproval={null}
        loadingTranscript={connection.loadingTranscript}
      />
    </>
  );
}

describe('switching with a read-only preview', () => {
  let root: Root;
  let container: HTMLDivElement;
  const show = (
    id: string,
    rows: Message[] = [],
    options: Partial<DaemonConnectionState> = {},
    scopeId = 'daemon',
    hasMore = false,
    blocks?: DaemonTranscriptBlock[],
    language: 'en' | 'zh-CN' = 'en',
  ) => {
    const connection: DaemonConnectionState = {
      sessionId: id,
      workspaceCwd: '/project',
      status: rows.length ? 'connected' : 'connecting',
      loadingTranscript: !rows.length,
      ...options,
    };
    act(() =>
      root.render(
        <I18nProvider language={language}>
          <McpAppGeneratedUiOwnerContext.Provider value={{ ...owner, scopeId }}>
            <Chat
              connection={connection}
              rows={rows}
              hasMore={hasMore}
              blocks={blocks}
            />
          </McpAppGeneratedUiOwnerContext.Provider>
        </I18nProvider>,
      ),
    );
  };
  const preview = () => container.querySelector('[data-session-preview]');
  const skeleton = () =>
    container.querySelector('[data-testid="message-list-loading-skeleton"]');
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(100);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('switches rapidly, retries in place and accepts new or empty history', () => {
    show('a', [message('old answer')]);
    show('b');
    expect(skeleton()).not.toBeNull();
    show('a');
    expect(preview()?.textContent).toContain('old answer');
    expect(skeleton()).toBeNull();
    show('a', [], { status: 'error', loadingTranscript: false });
    act(() =>
      preview()!
        .querySelector<HTMLButtonElement>('[role=alert] button')!
        .click(),
    );
    expect(retry).toHaveBeenCalledOnce();
    show('a', [message('new answer')]);
    expect(preview()).toBeNull();
    expect(container.textContent).toContain('new answer');
    show('b', [message('unrelated')]);
    show('a');
    expect(preview()?.textContent).toContain('new answer');
    expect(container.textContent).not.toContain('unrelated');
    show('a', [], { status: 'connected', loadingTranscript: false });
    expect(container.textContent).not.toContain('new answer');
    show('b');
    show('a');
    expect(skeleton()).not.toBeNull();
  });

  it('freezes the reply at return and clears it on invalidation without paging', () => {
    const reply = (id: string): Message => ({
      role: 'assistant',
      id,
      content: id,
      sourceRecordIds: [id],
    });
    const evidence = () =>
      container.querySelector('output')?.dataset.returnedReply;
    const rows = [message('tail', 'renumbered'), reply('new')];
    show('a', [message('tail')]);
    show('b', rows);
    expect(evidence()).toBeUndefined();
    show('a');
    show('a', rows, {}, 'daemon', true);
    expect(evidence()).toBe('new');
    show('a', [...rows, reply('later')]);
    expect(evidence()).toBe('new');
    act(() => owner.invalidate({ scopeId: 'daemon', reason: 'auth-failed' }));
    expect(evidence()).toBeUndefined();
    expect(loadMore).not.toHaveBeenCalled();
  });

  it('does not treat a scrolled window as the departure tail', () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(300);
    show('a', [message('tail')]);
    const list = container.querySelector<HTMLElement>(
      '[data-web-shell-message-list]',
    )!;
    list.scrollTop = 20;
    expect(list.scrollHeight - list.clientHeight - list.scrollTop).toBe(180);
    show('b');
    show('a', [
      message('tail'),
      {
        role: 'assistant',
        id: 'new',
        content: 'new',
        sourceRecordIds: ['new'],
      },
    ]);
    expect(container.querySelector('[data-returned-reply]')).toBeNull();
  });

  it('recovers the departure boundary for a live tail without record ids', () => {
    const reply = (id: string, content: string): Message => ({
      role: 'assistant',
      id,
      content,
      sourceRecordIds: [id],
    });
    const evidence = () =>
      container.querySelector('output')?.dataset.returnedReply;
    show('a', [{ role: 'assistant', id: 'live-tail', content: 'live answer' }]);
    show('b');
    show('a', [
      reply('old-record', 'live answer'),
      message('Away prompt', 'away-prompt'),
      reply('new-record', 'new answer'),
    ]);
    expect(evidence()).toBe('new-record');
  });

  it('recovers an optimistic user tail and the reply that settled while away', () => {
    const evidence = () =>
      container.querySelector('output')?.dataset.returnedReply;
    show('a', [{ role: 'user', id: 'local-user', content: 'pending prompt' }]);
    show('b');
    show('a', [
      {
        role: 'user',
        id: 'saved-user',
        content: 'pending prompt',
        sourceRecordIds: ['user-record'],
      },
      {
        role: 'assistant',
        id: 'saved-reply',
        content: 'late answer',
        sourceRecordIds: ['reply-record'],
      },
    ]);
    expect(evidence()).toBe('reply-record');
  });

  it('keeps the departure snapshot across a same-scope scope-changed registration', () => {
    const reply = (id: string, content: string): Message => ({
      role: 'assistant',
      id,
      content,
      sourceRecordIds: [id],
    });
    const evidence = () =>
      container.querySelector('output')?.dataset.returnedReply;
    const rows = [message('tail', 'renumbered'), reply('new', 'new answer')];
    show('a', [message('tail')]);
    act(() => owner.invalidate({ scopeId: 'daemon', reason: 'scope-changed' }));
    show('b', rows);
    show('a');
    show('a', rows, {}, 'daemon', true);
    expect(evidence()).toBe('new');
  });

  it('withholds attribution when the live tail suffix is ambiguous', () => {
    const reply = (id: string, content: string): Message => ({
      role: 'assistant',
      id,
      content,
      sourceRecordIds: [id],
    });
    show('a', [{ role: 'assistant', id: 'live', content: 'same' }]);
    show('b');
    show('a', [
      reply('first-record', 'same'),
      message('first prompt', 'first-prompt'),
      reply('second-record', 'same'),
      message('second prompt', 'second-prompt'),
      reply('new-record', 'new'),
    ]);
    expect(container.querySelector('[data-returned-reply]')).toBeNull();
  });

  it('looks past a trailing local recap row for the departure tail record', () => {
    const reply = (id: string, content: string): Message => ({
      role: 'assistant',
      id,
      content,
      sourceRecordIds: [id],
    });
    const evidence = () =>
      container.querySelector('output')?.dataset.returnedReply;
    show('a', [
      message('tail'),
      {
        role: 'system',
        id: 'local-recap-1',
        content: 'Recap',
        variant: 'info',
        source: 'recap',
      },
    ]);
    show('b');
    show('a', [message('tail', 'renumbered'), reply('new', 'new answer')]);
    expect(evidence()).toBe('new');
  });

  it('recovers the durable tail past a local recap row when the suffix is ambiguous', () => {
    const duplicate = (id: string, record: string): Message => ({
      role: 'user',
      id,
      content: 'tail',
      sourceRecordIds: [record],
    });
    const evidence = () =>
      container.querySelector('output')?.dataset.returnedReply;
    show('a', [
      message('tail'),
      {
        role: 'system',
        id: 'local-recap-1',
        content: 'Recap',
        variant: 'info',
        source: 'recap',
      },
    ]);
    show('b');
    show('a', [
      duplicate('older-duplicate', 'old'),
      duplicate('current-tail', 'tail'),
      {
        role: 'assistant',
        id: 'away',
        content: 'away answer',
        sourceRecordIds: ['away'],
      },
    ]);
    expect(evidence()).toBe('away');
  });

  it('does not attribute a live reply already visible at departure', () => {
    const evidence = () =>
      container.querySelector('output')?.dataset.returnedReply;
    show('a', [
      message('prompt'),
      { role: 'assistant', id: 'live-reply', content: 'Live reply.' },
    ]);
    show('b');
    show('a', [
      message('prompt', 'prompt-renumbered'),
      {
        role: 'assistant',
        id: 'saved-live',
        content: 'Live reply.',
        sourceRecordIds: ['live-record'],
      },
    ]);
    expect(evidence()).toBeUndefined();
  });

  it('attributes the reply after a live tail followed by a local recap row', () => {
    const reply = (id: string, content: string): Message => ({
      role: 'assistant',
      id,
      content,
      sourceRecordIds: [id],
    });
    const evidence = () =>
      container.querySelector('output')?.dataset.returnedReply;
    show('a', [
      message('prompt'),
      { role: 'assistant', id: 'live-reply', content: 'Live reply.' },
      {
        role: 'system',
        id: 'local-recap-1',
        content: 'Recap',
        variant: 'info',
        source: 'recap',
      },
    ]);
    show('b');
    show('a', [
      message('prompt', 'prompt-renumbered'),
      reply('live-record', 'Live reply.'),
      message('Away prompt', 'away-prompt'),
      reply('new-record', 'new answer'),
    ]);
    expect(evidence()).toBe('new-record');
  });

  it('recovers the boundary when the departure tail is a streaming assistant row', () => {
    const evidence = () =>
      container.querySelector('output')?.dataset.returnedReply;
    show('a', [
      { role: 'user', id: 'local-user', content: 'fix it' },
      {
        role: 'assistant',
        id: 'streaming',
        content: 'I will',
        isStreaming: true,
      },
    ]);
    show('b');
    show('a', [
      {
        role: 'user',
        id: 'saved-user',
        content: 'fix it',
        sourceRecordIds: ['u1'],
      },
      {
        role: 'assistant',
        id: 'saved-reply',
        content: 'I will fix it.',
        sourceRecordIds: ['r1'],
      },
    ]);
    expect(evidence()).toBe('r1');
  });

  it('matches a localized departure snapshot against the replay projection', () => {
    const evidence = () =>
      container.querySelector('output')?.dataset.returnedReply;
    show(
      'a',
      [
        { role: 'user', id: 'live-user', content: '旧问题' },
        {
          role: 'system',
          id: 'live-cancel',
          content: '请求已取消。',
          variant: 'info',
          source: 'prompt_cancelled',
        },
      ],
      {},
      'daemon',
      false,
      undefined,
      'zh-CN',
    );
    show('b', [], {}, 'daemon', false, undefined, 'zh-CN');
    const blocks: DaemonTranscriptBlock[] = [
      {
        id: 'u-block',
        kind: 'user',
        text: '旧问题',
        sourceRecordIds: ['u1'],
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'cancel-block',
        kind: 'prompt_cancelled',
        sourceRecordIds: ['cancel-record'],
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      },
      {
        id: 'r-block',
        kind: 'assistant',
        text: '新答案',
        sourceRecordIds: ['r1'],
        clientReceivedAt: 3,
        createdAt: 3,
        updatedAt: 3,
      },
    ];
    show(
      'a',
      [
        {
          role: 'user',
          id: 'saved-user',
          content: '旧问题',
          sourceRecordIds: ['u1'],
        },
        {
          role: 'system',
          id: 'saved-cancel',
          content: '请求已取消。',
          variant: 'info',
          source: 'prompt_cancelled',
          sourceRecordIds: ['cancel-record'],
        },
        {
          role: 'assistant',
          id: 'saved-reply',
          content: '新答案',
          sourceRecordIds: ['r1'],
        },
      ],
      {},
      'daemon',
      false,
      blocks,
      'zh-CN',
    );
    expect(evidence()).toBe('r1');
  });

  it('matches a tool group departure tail by tool identities', () => {
    const evidence = () =>
      container.querySelector('output')?.dataset.returnedReply;
    show('a', [
      { role: 'user', id: 'local-user', content: 'run it' },
      {
        role: 'tool_group',
        id: 'live-tools',
        tools: [
          { callId: 'call-1', toolName: 'read_file', status: 'completed' },
        ],
      },
    ]);
    show('b');
    const blocks: DaemonTranscriptBlock[] = [
      {
        id: 'u-block',
        kind: 'user',
        text: 'run it',
        sourceRecordIds: ['u1'],
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 't-block',
        kind: 'tool',
        toolCallId: 'call-1',
        toolName: 'read_file',
        title: 'Read',
        status: 'completed',
        preview: { kind: 'generic' },
        sourceRecordIds: ['t1'],
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      },
      {
        id: 'r-block',
        kind: 'assistant',
        text: 'done',
        sourceRecordIds: ['r1'],
        clientReceivedAt: 3,
        createdAt: 3,
        updatedAt: 3,
      },
    ];
    show(
      'a',
      [
        {
          role: 'user',
          id: 'saved-user',
          content: 'run it',
          sourceRecordIds: ['u1'],
        },
        {
          role: 'tool_group',
          id: 'saved-tools',
          tools: [
            { callId: 'call-1', toolName: 'read_file', status: 'completed' },
          ],
          sourceRecordIds: ['t1'],
        },
        {
          role: 'assistant',
          id: 'saved-reply',
          content: 'done',
          sourceRecordIds: ['r1'],
        },
      ],
      {},
      'daemon',
      false,
      blocks,
    );
    expect(evidence()).toBe('r1');
  });

  it('withholds attribution when no replay suffix matches the live tail', () => {
    show('a', [
      { role: 'user', id: 'live-user', content: 'unrelated live prompt' },
    ]);
    show('b');
    show('a', [
      {
        role: 'user',
        id: 'saved',
        content: 'different prompt',
        sourceRecordIds: ['u-record'],
      },
      {
        role: 'assistant',
        id: 'saved-reply',
        content: 'new',
        sourceRecordIds: ['new'],
      },
    ]);
    expect(container.querySelector('[data-returned-reply]')).toBeNull();
  });

  it('isolates the same session id across workspaces and daemon credentials', () => {
    show('a', [message('private')]);
    show('b');
    show('a', [], { workspaceCwd: '/another' });
    expect(preview()).toBeNull();
    show('a', [], {}, 'different-credential');
    expect(preview()).toBeNull();
  });

  it('bounds the tail window and keeps it across interrupted visits', () => {
    show(
      'a',
      Array.from({ length: 40 }, (_, i) => message(`turn-${i}`)),
    );
    show('b');
    show('a');
    expect(preview()?.textContent).not.toContain('turn-23');
    expect(preview()?.textContent).toContain('turn-24');
    show('b');
    show('a');
    expect(preview()?.textContent).toContain('turn-39');
    expect(loadMore).not.toHaveBeenCalled();
  });

  it('cannot re-save a deleted session or retain previews after auth failure', () => {
    show('a', [message('removed')]);
    act(() =>
      owner.invalidate({
        scopeId: 'daemon',
        sessionId: 'a',
        reason: 'deleted',
      }),
    );
    show('b', [message('private')]);
    show('a');
    expect(preview()).toBeNull();
    show('b');
    expect(preview()?.textContent).toContain('private');
    act(() => owner.invalidate({ scopeId: 'daemon', reason: 'auth-failed' }));
    expect(preview()).toBeNull();
    show('a');
    show('b');
    expect(preview()).toBeNull();
  });

  it('keeps the previous session when New session clears the attachment', () => {
    show('a', [message('previous')]);
    act(() =>
      owner.invalidate({
        scopeId: 'daemon',
        sessionId: 'a',
        reason: 'cleared',
      }),
    );
    show('new', [], { sessionId: undefined, status: 'idle' });
    show('a');
    expect(preview()?.textContent).toContain('previous');
  });

  it('waits for the earlier page and matches the row after block ids shift', () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(300);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      function (this: HTMLElement) {
        const list = this.closest<HTMLElement>('[data-web-shell-message-list]');
        const top = this.dataset.index
          ? Number(this.dataset.index) * 100 - list!.scrollTop
          : 0;
        return new DOMRect(0, top, 500, 100);
      },
    );
    const list = () =>
      container.querySelector<HTMLElement>('[data-web-shell-message-list]')!;
    show('a', [message('first'), message('reading', '1'), message('last')]);
    list().scrollTop = 135;
    show('b');
    show('a');
    expect(list().scrollTop).toBe(135);
    show('a', [message('last', '1')], {}, 'daemon', true);
    expect(preview()?.textContent).toContain('reading');
    expect(loadMore).toHaveBeenCalledOnce();
    expect(loadMore).toHaveBeenCalledWith({ restorePosition: true });
    show('a', [message('reading', '2'), message('last', '1')]);
    expect(preview()).toBeNull();
    expect(list().scrollTop).toBe(35);
  });

  it('falls back to live content after five pages without the saved record', () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(300);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 500, 100),
    );
    show('a', [message('missing')]);
    const list = container.querySelector<HTMLElement>(
      '[data-web-shell-message-list]',
    )!;
    list.scrollTop = 0;
    show('b');
    show('a');
    const rows = [message('latest')];
    for (let i = 1; i <= 5; i++) {
      show('a', rows, {}, 'daemon', true);
      expect(preview()?.textContent).toContain('missing');
      expect(loadMore).toHaveBeenCalledTimes(i);
      expect(loadMore).toHaveBeenLastCalledWith({ restorePosition: true });
    }
    show('a', rows, {}, 'daemon', true);
    expect(preview()).toBeNull();
    expect(container.textContent).toContain('latest');
    expect(loadMore).toHaveBeenCalledTimes(5);
  });

  it('keeps MCP Apps inert and renders only their fallback', () => {
    const snapshot: SessionSnapshot = {
      position: { folds: new Map() },
      messages: [
        {
          id: 'tools',
          role: 'tool_group',
          tools: [
            {
              callId: 'card',
              toolName: 'mcp__demo__render',
              status: 'completed',
              rawOutput: {
                type: 'mcp_app',
                serverName: 'demo',
                resourceUri: 'ui://demo/app',
                html: '<main>App</main>',
                toolResult: { content: [] },
                toolArguments: {},
                fallbackText: 'App fallback',
              },
            },
          ],
        },
      ],
    };
    act(() =>
      root.render(
        <I18nProvider language="en">
          <SessionPreview snapshot={snapshot} />
        </I18nProvider>,
      ),
    );
    expect(container.textContent).toContain('App fallback');
    expect(container.querySelector('iframe')).toBeNull();
    expect(
      container
        .querySelector<HTMLElement>('[data-web-shell-message-list]')!
        .closest('[inert]'),
    ).not.toBeNull();
  });
});
