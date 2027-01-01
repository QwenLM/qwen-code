/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { ChatEditor } from '../ChatEditor';
import { ManagedSessionsPage } from './ManagedSessionsPage';
import type {
  ManagedAgentProvider,
  ManagedContextCompressionOperation,
} from './managed-agent-provider';
import { stubMatchMedia } from './managed-right-panel.test-helpers';
import {
  emptyManagedEventStream,
  makeManagedSessionSummary,
  makeManagedSessionTranscript,
} from './managed-sessions-page.test-helpers';

const mockEditorHandle = vi.hoisted(() => ({ attachments: false }));
let editor: ComponentProps<typeof ChatEditor>;
vi.mock('../ChatEditor', async () => {
  const React = await import('react');
  return {
    ChatEditor: React.forwardRef(function MockChatEditor(
      props: typeof editor,
      ref,
    ) {
      editor = props;
      React.useImperativeHandle(
        ref,
        () =>
          ({
            focus: () => {},
            getInlineTagPlacements: () => [],
            getInlineTags: () => [],
            getReplyQuotes: () => [],
            getTags: () => [],
            getText: () => '',
            hasAttachments: () => mockEditorHandle.attachments,
            hasInput: () => false,
          }) as never,
      );
      return null;
    }),
  };
});
vi.mock('../MessageList', () => ({ MessageList: () => null }));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ capabilities: { features: [] } }),
  isAgentTool: () => false,
}));

const noop: ManagedContextCompressionOperation = {
  sessionId: 's1',
  operationId: 'op',
  type: 'context_compression',
  status: 'completed',
  outcome: 'noop',
  expectedCompactionRevision: 7,
  compactionRevision: 7,
  replayed: false,
};
let root: Root;
let box: HTMLDivElement;
let provider: ManagedAgentProvider;
let session: ReturnType<typeof makeManagedSessionSummary>;
const commit = vi.fn();
const submit = vi.fn();
const queue = vi.fn();
const compress = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  mockEditorHandle.attachments = false;
  localStorage.clear();
  sessionStorage.clear();
  stubMatchMedia(true);
  box = document.createElement('div');
  document.body.append(box);
  root = createRoot(box);
  session = makeManagedSessionSummary('s1', {
    compactionRevision: 7,
    workspace: {
      workspaceId: 'ws-local',
      cwdRelative: '.',
      contextRevision: 1,
    },
    capabilities: {
      canSend: true,
      canCancel: false,
      workspaceTurns: true,
      contextCompression: true,
    },
  });
  provider = {
    storageKey: 'compress-test',
    canCancel: false,
    listSessions: async () => ({ sessions: [session] }),
    getSession: async (sessionId) => ({ ...session, sessionId }),
    getTranscript: async (id) => makeManagedSessionTranscript(id),
    subscribeEvents: emptyManagedEventStream,
    submitPrompt: submit.mockResolvedValue({ sessionId: 's1', turnId: 't2' }),
    createSession: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
    userMessages: {
      query: async () => ({ paused: false, messages: [] }),
      command: queue,
    },
    contextCompression: {
      submit: compress.mockResolvedValue(noop),
      query: vi.fn(),
    },
  };
});
afterEach(() => {
  act(() => root.unmount());
  box.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function render(id = 's1') {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <ManagedSessionsPage
          managedAgentProvider={provider}
          sessionId={id}
          onSelectSession={vi.fn()}
        />
      </I18nProvider>,
    ),
  );
  await act(async () => vi.advanceTimersByTimeAsync(0));
}

it.each(['ws-local', 'pw_0123456789abcdef'])(
  'offers one native command and shares the button lock in %s',
  async (workspaceId) => {
    session.workspace = { ...session.workspace!, workspaceId };
    await render();
    expect(editor.contextUsageControls?.canCompress).toBe(true);
    expect(editor.commands).toMatchObject([
      { name: 'compress', source: 'builtin-command' },
    ]);
    const button = editor.contextUsageControls!;
    const duplicate = vi.fn();
    await act(async () => {
      expect(
        editor.onSubmit('  /compress ', undefined, undefined, commit),
      ).toBe(false);
      editor.onSubmit('/compress', undefined, undefined, duplicate);
      await button.compress();
    });
    expect(duplicate).not.toHaveBeenCalled();
    expect(compress).toHaveBeenCalledExactlyOnceWith(
      's1',
      { expectedCompactionRevision: 7 },
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    expect(commit).toHaveBeenCalledOnce();
    expect(submit).not.toHaveBeenCalled();
    expect(queue).not.toHaveBeenCalled();
  },
);

it('commits only once the refreshed summary covers a compressed revision', async () => {
  await render();
  const refreshed = Promise.withResolvers<typeof session>();
  provider.getSession = () => refreshed.promise;
  compress.mockResolvedValueOnce({
    ...noop,
    outcome: 'compressed',
    compactionRevision: 8,
  });
  await act(async () => {
    editor.onSubmit('/compress', undefined, undefined, commit);
  });
  expect(compress).toHaveBeenCalledOnce();
  expect(commit).not.toHaveBeenCalled();
  await act(async () =>
    refreshed.resolve({ ...session, compactionRevision: 8 }),
  );
  expect(commit).toHaveBeenCalledOnce();
});

it('waits through a stale refreshed summary before committing a compressed revision', async () => {
  await render();
  const stale = Promise.withResolvers<typeof session>();
  const covering = Promise.withResolvers<typeof session>();
  provider.getSession = vi
    .fn()
    .mockReturnValueOnce(stale.promise)
    .mockReturnValueOnce(covering.promise);
  const operation = {
    ...noop,
    outcome: 'compressed' as const,
    compactionRevision: 8,
  };
  provider.contextCompression!.query = vi.fn().mockResolvedValue(operation);
  compress.mockResolvedValueOnce(operation);
  await act(async () => {
    editor.onSubmit('/compress', undefined, undefined, commit);
  });
  expect(compress).toHaveBeenCalledOnce();
  await act(async () => stale.resolve({ ...session, compactionRevision: 7 }));
  expect(commit).not.toHaveBeenCalled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  await act(async () =>
    covering.resolve({ ...session, compactionRevision: 8 }),
  );
  expect(commit).toHaveBeenCalledOnce();
});

it('keeps instructions, attachments and prefixed references in the draft', async () => {
  await render();
  await act(async () => {
    editor.onSubmit('/COMPRESS\nkeep logs', undefined, undefined, commit);
  });
  expect(box.querySelector('[role="alert"]')?.textContent).toContain(
    'custom instructions',
  );
  async function rejectAttachments(submitDraft: () => void) {
    await act(async () => {
      submitDraft();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(box.querySelector('[role="alert"]')?.textContent).toContain(
      'Remove attachments',
    );
    expect(commit).not.toHaveBeenCalled();
    expect(compress).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  }
  await rejectAttachments(() =>
    editor.onSubmit(
      '/compress',
      [{ data: 'test', media_type: 'image/png' }],
      undefined,
      commit,
    ),
  );
  await rejectAttachments(() =>
    editor.onSubmit(
      '/compress',
      undefined,
      [{ name: 'a.txt', media_type: 'text/plain' }],
      commit,
    ),
  );
  await rejectAttachments(() =>
    editor.onSubmit('@a.txt\n\n/compress', undefined, undefined, commit, {
      draftText: '/compress',
      draftTags: [{ kind: 'file', id: 'a', value: 'a.txt' }],
    }),
  );
  await rejectAttachments(() =>
    editor.onSubmit('/compress', undefined, undefined, commit, {
      draftReplyQuotes: [{ messageId: 'a', text: 'quoted' }],
    }),
  );
  await rejectAttachments(() =>
    editor.onSubmit('/compress', undefined, undefined, commit, {
      assetReference: true,
    }),
  );
  await rejectAttachments(() =>
    editor.onSubmit('/compress', undefined, undefined, commit, {
      draftInputAnnotations: [
        {
          type: 'reference',
          start: 0,
          end: 6,
          text: '@a.txt',
          reference: { id: 'file:@a.txt' },
        },
      ],
    }),
  );
  mockEditorHandle.attachments = true;
  await rejectAttachments(() =>
    editor.onSubmit('/compress', undefined, undefined, commit),
  );
});

it.each([
  {
    state: 'busy',
    phase: 'agent_running' as const,
    supported: true,
    message: 'The session is busy',
  },
  {
    state: 'unsupported',
    phase: 'completed' as const,
    supported: false,
    message: 'Requires an idle, connected session',
  },
  {
    state: 'active-unsupported',
    phase: 'agent_running' as const,
    supported: false,
    message: 'Requires an idle, connected session',
  },
])(
  'never submits or queues a $state compression',
  async ({ phase, supported, message }) => {
    session.phase = phase;
    session.capabilities.contextCompression = supported;
    await render();
    if (!supported) expect(editor.commands).toEqual([]);
    await act(async () => {
      editor.onSubmit('/compress', undefined, undefined, commit);
    });
    expect(box.querySelector('[role="alert"]')?.textContent).toContain(message);
    expect(commit).not.toHaveBeenCalled();
    expect(compress).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(queue).not.toHaveBeenCalled();
  },
);

it('reports busy instead of silently dropping a catalog-checked /compress when compression starts', async () => {
  const catalog = Promise.withResolvers<{ skills: [] }>();
  const list = vi.fn().mockReturnValue(catalog.promise);
  provider = { ...provider, skills: { list } };
  const operation = Promise.withResolvers<ManagedContextCompressionOperation>();
  compress.mockReturnValueOnce(operation.promise);
  await render();
  await act(async () => {
    editor.onSubmit('/compress', undefined, undefined, commit);
  });
  expect(list).toHaveBeenCalledOnce();
  await act(async () => {
    void editor.contextUsageControls!.compress();
  });
  await act(async () => {
    catalog.resolve({ skills: [] });
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(box.querySelector('[role="alert"]')?.textContent).toContain(
    'The session is busy',
  );
  expect(compress).toHaveBeenCalledOnce();
  expect(submit).not.toHaveBeenCalled();
  expect(queue).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
  await act(async () => {
    operation.resolve(noop);
    await vi.advanceTimersByTimeAsync(0);
  });
});

it('reports busy without starting another compression while one is pending', async () => {
  const operation = Promise.withResolvers<ManagedContextCompressionOperation>();
  compress.mockReturnValueOnce(operation.promise);
  await render();
  await act(async () => {
    void editor.contextUsageControls!.compress();
  });
  await act(async () => {
    editor.onSubmit('/compress', undefined, undefined, commit);
  });
  expect(box.querySelector('[role="alert"]')?.textContent).toContain(
    'The session is busy',
  );
  expect(compress).toHaveBeenCalledOnce();
  expect(submit).not.toHaveBeenCalled();
  expect(queue).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
  await act(async () => {
    operation.resolve(noop);
    await vi.advanceTimersByTimeAsync(0);
  });
});

it('checks the catalog even for a pasted command that never opened the menu', async () => {
  const list = vi
    .fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ skills: [] });
  provider = { ...provider, skills: { list } };
  await render();
  expect(list).not.toHaveBeenCalled();
  expect(editor.commands).toEqual([]);
  await act(async () => {
    editor.onSubmit('  /compress ', undefined, undefined, commit);
  });
  expect(box.querySelector('[role="alert"]')?.textContent).toContain('Skills');
  expect(compress).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
  await act(async () => {
    editor.onSubmit('  /compress ', undefined, undefined, commit);
    editor.onSubmit('  /compress ', undefined, undefined, commit);
  });
  expect(list).toHaveBeenCalledTimes(2);
  expect(compress).toHaveBeenCalledOnce();
  expect(commit).toHaveBeenCalledOnce();
  expect(submit).not.toHaveBeenCalled();
});

it('ignores a late catalog after switching sessions', async () => {
  const catalog = Promise.withResolvers<{ skills: [] }>();
  const list = vi.fn().mockReturnValue(catalog.promise);
  provider = { ...provider, skills: { list } };
  await render();
  await act(async () => {
    editor.onSubmit('/compress', undefined, undefined, commit);
  });
  expect(list).toHaveBeenCalledOnce();
  await render('s2');
  expect(list.mock.calls[0][1].signal.aborted).toBe(true);
  await act(async () => catalog.resolve({ skills: [] }));
  expect(compress).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
});

it('hands a revised /compress draft to a fresh catalog check', async () => {
  const first = Promise.withResolvers<{ skills: [] }>();
  const second = Promise.withResolvers<{ skills: [] }>();
  const list = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  provider = { ...provider, skills: { list } };
  await render();
  const firstCommit = vi.fn();
  let firstCurrent = true;
  await act(async () => {
    editor.onSubmit('  /compress logs', undefined, undefined, firstCommit, {
      draftText: '/compress logs',
      isCurrentDraft: () => firstCurrent,
    });
  });
  expect(list).toHaveBeenCalledOnce();
  firstCurrent = false;
  const secondCommit = vi.fn();
  await act(async () => {
    editor.onSubmit('/compress', undefined, undefined, secondCommit, {
      draftText: '/compress',
      isCurrentDraft: () => true,
    });
  });
  expect(list).toHaveBeenCalledTimes(2);
  expect(list.mock.calls[0]![1].signal.aborted).toBe(true);
  await act(async () => first.resolve({ skills: [] }));
  expect(compress).not.toHaveBeenCalled();
  expect(firstCommit).not.toHaveBeenCalled();
  expect(secondCommit).not.toHaveBeenCalled();
  await act(async () => second.resolve({ skills: [] }));
  expect(compress).toHaveBeenCalledOnce();
  expect(secondCommit).toHaveBeenCalledOnce();
  expect(firstCommit).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  expect(queue).not.toHaveBeenCalled();
});

it('ignores a catalog result when only the draft has changed without resubmitting', async () => {
  const catalog = Promise.withResolvers<{ skills: [] }>();
  const list = vi.fn().mockReturnValue(catalog.promise);
  provider = { ...provider, skills: { list } };
  await render();
  let current = true;
  await act(async () => {
    editor.onSubmit('/compress', undefined, undefined, commit, {
      draftText: '/compress',
      isCurrentDraft: () => current,
    });
  });
  expect(list).toHaveBeenCalledOnce();
  current = false;
  await act(async () => catalog.resolve({ skills: [] }));
  expect(compress).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  expect(queue).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
});

it('suppresses a skills notice when an aborted catalog rejects after switching sessions', async () => {
  const catalog = Promise.withResolvers<{ skills: [] }>();
  const list = vi.fn().mockReturnValue(catalog.promise);
  provider = { ...provider, skills: { list } };
  await render();
  await act(async () => {
    editor.onSubmit('/compress', undefined, undefined, commit);
  });
  await render('s2');
  expect(list.mock.calls[0]![1].signal.aborted).toBe(true);
  await act(async () =>
    catalog.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
  );
  expect(box.querySelector('[role="alert"]')).toBeNull();
  expect(submit).not.toHaveBeenCalled();
  expect(compress).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
});

it('queues a matching Skill when the queue pauses during catalog lookup', async () => {
  const catalog = Promise.withResolvers<{ skills: { name: string }[] }>();
  const list = vi.fn().mockReturnValue(catalog.promise);
  let paused = false;
  provider = {
    ...provider,
    skills: { list },
    userMessages: {
      query: async () => ({ paused, messages: [] }),
      command: queue.mockResolvedValue({ paused: true, messages: [] }),
    },
  };
  await render();
  await act(async () => {
    editor.onSubmit('/compress images', undefined, undefined, commit);
  });
  paused = true;
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(box.querySelector('[data-queue-paused="true"]')).not.toBeNull();
  await act(async () => {
    catalog.resolve({ skills: [{ name: 'compress' }] });
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(list).toHaveBeenCalledOnce();
  expect(queue).toHaveBeenCalledExactlyOnceWith(
    's1',
    {
      action: 'submit',
      input: [{ type: 'input_text', text: '/compress images' }],
    },
    expect.any(Object),
  );
  expect(submit).not.toHaveBeenCalled();
  expect(compress).not.toHaveBeenCalled();
  expect(commit).toHaveBeenCalledOnce();
});

it.each(['menu', 'paste'])(
  'leaves a matching session Skill in charge of its arguments via %s',
  async (source) => {
    provider = {
      ...provider,
      skills: {
        list: async () => ({
          skills: [{ name: 'compress', description: 'Pack files' }],
        }),
      },
    };
    await render();
    if (source === 'menu') {
      await act(async () => editor.onSkillsOpenChange!(true));
      expect(editor.commands).toMatchObject([
        { name: 'compress', source: 'skill' },
      ]);
    }
    await act(async () => {
      editor.onSubmit('/compress images');
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(submit).toHaveBeenCalledWith(
      's1',
      { text: '/compress images' },
      expect.any(Object),
    );
    expect(compress).not.toHaveBeenCalled();
  },
);

it.each([
  { skillName: 'Compress', input: '/compress images' },
  { skillName: 'compress', input: '/COMPRESS images' },
])(
  'treats a matching Skill name case-insensitively ($skillName / $input)',
  async ({ skillName, input }) => {
    provider = {
      ...provider,
      skills: {
        list: async () => ({
          skills: [{ name: skillName, description: 'Pack files' }],
        }),
      },
    };
    await render();
    await act(async () => editor.onSkillsOpenChange!(true));
    expect(editor.commands).toMatchObject([
      { name: skillName, source: 'skill' },
    ]);
    await act(async () => {
      editor.onSubmit(input);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(submit).toHaveBeenCalledWith(
      's1',
      { text: input },
      expect.any(Object),
    );
    expect(compress).not.toHaveBeenCalled();
  },
);

it('replays a failed /compress turn as the original message, not a new operation', async () => {
  session.phase = 'failed';
  provider.getTranscript = async () => ({
    ...makeManagedSessionTranscript('s1'),
    events: [
      {
        id: 1,
        sessionId: 's1',
        turnId: 'p1',
        type: 'accepted',
        at: 1,
        data: { prompt: [{ type: 'text', text: '/compress' }] },
      },
      {
        id: 2,
        sessionId: 's1',
        turnId: 'p1',
        type: 'failed',
        at: 2,
        data: { message: 'Upstream model timed out' },
      },
    ],
  });
  await render();
  await act(async () => {
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true }),
    );
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(submit).toHaveBeenCalledWith(
    's1',
    { text: '/compress' },
    expect.any(Object),
  );
  expect(compress).not.toHaveBeenCalled();
});

it('does not commit a rejected, replaced or switched draft', async () => {
  compress.mockResolvedValueOnce({
    ...noop,
    status: 'failed',
    outcome: undefined,
    failureCode: 'session_context_busy',
  });
  await render();
  await act(async () => {
    editor.onSubmit('/compress', undefined, undefined, commit);
  });
  expect(editor.contextUsageControls?.result?.kind).toBe('failed');
  await act(async () => {
    editor.onSubmit('/compress', undefined, undefined, commit, {
      isCurrentDraft: () => false,
    });
  });
  const pending = Promise.withResolvers<ManagedContextCompressionOperation>();
  compress.mockReturnValueOnce(pending.promise);
  await act(async () => {
    editor.onSubmit('/compress', undefined, undefined, commit);
  });
  expect(compress).toHaveBeenCalledTimes(3);
  await render('s2');
  await act(async () => pending.resolve(noop));
  expect(commit).not.toHaveBeenCalled();
  expect(editor.contextUsageControls?.canCompress).toBe(true);
  expect(submit).not.toHaveBeenCalled();
});
