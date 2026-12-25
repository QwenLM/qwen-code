// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionPrInfo,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { resetPrAttentionAckForTests } from '../../utils/prAttention';
import type { AutofixPrContextValue } from '../autofixPr/AutofixPrContext';
import {
  makeEventInboxId,
  readInboxAckMap,
  writeInboxAckMap,
} from '../event-inbox/event-inbox-model';
import { resetPrSuggestionDismissForTests } from './pr-suggestion-dismiss';
import {
  createPrSuggestionFillTracker,
  type PrSuggestionFillTracker,
} from './pr-suggestion-fill';
import { usePrSuggestions } from './PrSuggestions';

const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const NOW_ISO = '2026-12-25T00:00:00Z';
const PR_A_URL = 'https://github.com/owner/repo/pull/123';
const PR_B_URL = 'https://github.com/owner/repo/pull/999';
const TRUSTED_WS: readonly DaemonWorkspaceCapability[] = [
  { id: 'ws-1', cwd: '/repo', primary: true, trusted: true },
  { id: 'ws-b', cwd: '/repo-b', primary: false, trusted: true },
];

function makePr(
  number: number,
  url: string,
  headSha: string,
): DaemonSessionPrInfo {
  return {
    number,
    url,
    state: 'open',
    activity: {
      headSha,
      observedAt: NOW_ISO,
      commentsObservedAt: NOW_ISO,
      mergeable: 'mergeable',
      mergeStateStatus: 'clean',
      checks: 'failing',
      failingChecks: ['Lint'],
      failingChecksTotal: 1,
    },
  };
}

function makeSession(
  sessionId: string,
  pr: DaemonSessionPrInfo,
  workspaceCwd = '/repo',
): DaemonSessionSummary {
  return {
    sessionId,
    workspaceCwd,
    displayName: sessionId,
    updatedAt: NOW_ISO,
    clientCount: 1,
    hasActivePrompt: false,
    prs: [pr],
  } as unknown as DaemonSessionSummary;
}

function HookHarness({
  session,
  watch,
  tracker,
  editor,
  client,
  portalRoot,
  details,
  submit,
  actionTemplates,
}: {
  session: DaemonSessionSummary;
  watch: AutofixPrContextValue;
  tracker: PrSuggestionFillTracker;
  editor: Parameters<PrSuggestionFillTracker['fill']>[0];
  client: DaemonClient;
  portalRoot: HTMLElement;
  details?: boolean;
  submit?: (prompt: string, commit: () => void) => boolean;
  actionTemplates?: Record<string, string>;
}) {
  const result = usePrSuggestions(
    session,
    'en',
    {
      watch,
      actionTemplates,
      fill: () => true,
      clear: () => undefined,
      fillRecord: (record) => tracker.fill(editor, record),
      inboxSyncClient: client,
      inboxSyncWorkspaces: TRUSTED_WS,
      ...(submit ? { submit } : {}),
    } as Parameters<typeof usePrSuggestions>[2],
    true,
    undefined,
    tracker,
  );
  return (
    <I18nProvider language="en">
      <WebShellPortalRootContext.Provider value={portalRoot}>
        {(details ? result?.details : result?.bar) ?? null}
      </WebShellPortalRootContext.Provider>
    </I18nProvider>
  );
}

function mountStage() {
  const host = document.createElement('div');
  const portalRoot = document.createElement('div');
  document.body.append(host, portalRoot);
  const root = createRoot(host);
  return {
    host,
    portalRoot,
    render: (node: ReactNode) => act(() => root.render(node)),
    cleanup: () => {
      act(() => root.unmount());
      host.remove();
      portalRoot.remove();
    },
  };
}

function createInboxClient(cases: Array<Record<string, unknown>>) {
  const decideInboxCase = vi.fn().mockImplementation(async (id: string) => ({
    ...cases.find((c) => c.id === id),
    state: 'cancelled',
  }));
  const listInboxCases = vi
    .fn()
    .mockImplementation(async (query?: { correlationKey?: string }) => ({
      items: query?.correlationKey
        ? cases.filter((c) => c.correlationKey === query.correlationKey)
        : cases,
    }));
  const client = {
    workspaceByCwd: vi.fn(),
    listInboxCases,
    decideInboxCase,
  } as unknown as DaemonClient;
  return { client, decideInboxCase, listInboxCases };
}

function readyWatch(): AutofixPrContextValue {
  return {
    loaded: true,
    error: null,
    lists: new Map([['', { available: true, root: '/repo', watches: [] }]]),
    watchIndex: new Map(),
    canStartInWorkspace: () => false,
  } as unknown as AutofixPrContextValue;
}

afterEach(() => {
  resetPrAttentionAckForTests();
  resetPrSuggestionDismissForTests();
  writeInboxAckMap({});
});

describe('usePrSuggestions admission inbox sync on stable identity', () => {
  it.each([
    ['built-in', undefined],
    ['URL line', 'Fix CI\n%url%\nCheck tests\nPush changes'],
    ['PR number', 'Run gh pr checkout %pr%\nCheck tests\nPush changes'],
    ['number line', '%pr%\nCheck tests\nPush changes'],
    [
      'repeated number',
      'Preserve HTTP 123 responses\nRun gh pr checkout %pr%\nCheck tests\nPush changes',
    ],
    [
      'same-line number',
      'Keep port 123 then run gh pr checkout %pr%\nCheck tests\nPush changes',
    ],
  ])('ignores a retargeted %s after a draft and reload', (_, template) => {
    const tracker = createPrSuggestionFillTracker();
    const stage = mountStage();
    const session = makeSession('s1', makePr(123, PR_A_URL, HEAD_A));
    let draft = 'Keep the patch minimal for issue #53.';
    try {
      stage.render(
        <HookHarness
          session={session}
          watch={readyWatch()}
          tracker={tracker}
          editor={{
            getText: () => draft,
            insertText: (chunk) => {
              draft += chunk;
            },
            isShellMode: () => false,
            focus: vi.fn(),
          }}
          client={createInboxClient([]).client}
          portalRoot={stage.portalRoot}
          actionTemplates={
            template ? { 'fix:ci_failure': template } : undefined
          }
        />,
      );
      const button = stage.host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-action="ci"]',
      );
      act(() => button!.click());
      if (template) {
        expect(draft).toContain(
          template.replace('%pr%', '123').replace('%url%', PR_A_URL),
        );
      }
      const edited = draft.includes(PR_A_URL)
        ? draft.replace(/^.*\/pull\/123.*$/m, '#999')
        : draft.replace('123\nCheck tests', '999\nCheck tests');
      expect(edited).toContain('999');
      const restored = createPrSuggestionFillTracker();
      expect(restored.prepareSubmit(edited, session)).toBeUndefined();
      expect(restored.prepareSubmit(draft, session)).toBeDefined();
      if (draft.includes('HTTP 123')) {
        expect(
          restored.prepareSubmit(
            draft.replace('HTTP 123', 'HTTP 204'),
            session,
          ),
        ).toBeDefined();
      }
    } finally {
      stage.cleanup();
    }
  });

  it('still syncs on unchanged head when watch state becomes unready and volatile keys change', async () => {
    const pr = makePr(123, PR_A_URL, HEAD_A);
    const cases = [
      {
        id: 'case-123',
        workspaceId: 'ws-1',
        correlationKey: JSON.stringify([
          'ws-1',
          'pr',
          'github.com/owner/repo',
          123,
        ]),
        revision: 1,
        state: 'pending',
      },
    ];
    const { client, decideInboxCase } = createInboxClient(cases);
    const tracker = createPrSuggestionFillTracker();
    let draft = '';
    const editor = {
      getText: () => draft,
      insertText: (chunk: string) => {
        draft += chunk;
      },
      isShellMode: () => false,
      focus: () => undefined,
    } as unknown as Parameters<PrSuggestionFillTracker['fill']>[0];
    const stage = mountStage();
    const inboxId = makeEventInboxId('/repo\0s1', 'pr_attention');
    try {
      const session = makeSession('s1', pr);
      stage.render(
        <HookHarness
          session={session}
          watch={readyWatch()}
          tracker={tracker}
          editor={editor}
          client={client}
          portalRoot={stage.portalRoot}
        />,
      );
      const ciButton = stage.host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-action="ci"]',
      );
      expect(ciButton).not.toBeNull();
      act(() => ciButton!.click());
      const fill = tracker.getLastFill()!;
      expect(fill.prHeadSha).toBe(HEAD_A);

      // Watch reloads (candidates generator yields nothing) and prompt is active.
      const unready = {
        ...readyWatch(),
        loaded: false,
        canStartInWorkspace: () => true,
      } as AutofixPrContextValue;
      stage.render(
        <HookHarness
          session={{ ...session, hasActivePrompt: true }}
          watch={unready}
          tracker={tracker}
          editor={editor}
          client={client}
          portalRoot={stage.portalRoot}
        />,
      );
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-bar]'),
      ).toBeNull();

      const commit = tracker.prepareSubmit(draft.trim(), {
        sessionId: 's1',
        workspaceCwd: '/repo',
      });
      expect(commit).toBeDefined();
      await act(async () => commit!());
      expect(readInboxAckMap()[inboxId]).toBeDefined();
      expect(decideInboxCase).toHaveBeenCalledExactlyOnceWith('case-123', {
        choice: 'cancel',
        revision: 1,
        expectedHead: HEAD_A,
      });
    } finally {
      stage.cleanup();
    }
  });

  it('syncs the original session when the user switches sessions before admission', async () => {
    const prA = makePr(123, PR_A_URL, HEAD_A);
    const prB = makePr(999, PR_B_URL, HEAD_B);
    const cases = [
      {
        id: 'case-123',
        workspaceId: 'ws-1',
        correlationKey: JSON.stringify([
          'ws-1',
          'pr',
          'github.com/owner/repo',
          123,
        ]),
        revision: 1,
        state: 'pending',
      },
      {
        id: 'case-999',
        workspaceId: 'ws-1',
        correlationKey: JSON.stringify([
          'ws-1',
          'pr',
          'github.com/owner/repo',
          999,
        ]),
        revision: 1,
        state: 'pending',
      },
    ];
    const { client, decideInboxCase } = createInboxClient(cases);
    const tracker = createPrSuggestionFillTracker();
    let draft = '';
    const editor = {
      getText: () => draft,
      insertText: (chunk: string) => {
        draft += chunk;
      },
      isShellMode: () => false,
      focus: () => undefined,
    } as unknown as Parameters<PrSuggestionFillTracker['fill']>[0];
    const stage = mountStage();
    const inboxA = makeEventInboxId('/repo\0s1', 'pr_attention');
    const inboxB = makeEventInboxId('/repo\0s2', 'pr_attention');
    try {
      stage.render(
        <HookHarness
          session={makeSession('s1', prA)}
          watch={readyWatch()}
          tracker={tracker}
          editor={editor}
          client={client}
          portalRoot={stage.portalRoot}
        />,
      );
      const ciButton = stage.host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-action="ci"]',
      );
      expect(ciButton).not.toBeNull();
      act(() => ciButton!.click());
      const fill = tracker.getLastFill()!;

      stage.render(
        <HookHarness
          session={makeSession('s2', prB)}
          watch={readyWatch()}
          tracker={tracker}
          editor={editor}
          client={client}
          portalRoot={stage.portalRoot}
        />,
      );
      const commit = tracker.prepareSubmit(draft.trim(), {
        sessionId: 's1',
        workspaceCwd: '/repo',
      });
      await act(async () => commit!());
      expect(readInboxAckMap()[inboxA]).toBeDefined();
      expect(readInboxAckMap()[inboxB]).toBeUndefined();
      expect(decideInboxCase).toHaveBeenCalledExactlyOnceWith('case-123', {
        choice: 'cancel',
        revision: 1,
        expectedHead: HEAD_A,
      });
      expect(fill.sessionId).toBe('s1');
    } finally {
      stage.cleanup();
    }
  });

  it('does not sync a legacy fill that lacks a captured head', async () => {
    const pr = makePr(123, PR_A_URL, HEAD_A);
    const cases = [
      {
        id: 'case-123',
        workspaceId: 'ws-1',
        correlationKey: JSON.stringify([
          'ws-1',
          'pr',
          'github.com/owner/repo',
          123,
        ]),
        revision: 1,
        state: 'pending',
      },
    ];
    const { client, decideInboxCase } = createInboxClient(cases);
    const tracker = createPrSuggestionFillTracker();
    let draft = '';
    const editor = {
      getText: () => draft,
      insertText: (chunk: string) => {
        draft += chunk;
      },
      isShellMode: () => false,
      focus: () => undefined,
    } as unknown as Parameters<PrSuggestionFillTracker['fill']>[0];
    const legacyPrompt = `Fix CI & push\nCheck ${PR_A_URL}\nCommit and push after verification.`;
    const legacy = {
      owner: JSON.stringify(['/repo', 's1', PR_A_URL]),
      key: 'ci:legacy',
      kind: 'ci',
      prompt: legacyPrompt,
      sessionId: 's1',
      workspaceCwd: '/repo',
      prUrl: PR_A_URL,
    } as Parameters<PrSuggestionFillTracker['fill']>[1];
    const stage = mountStage();
    const inboxId = makeEventInboxId('/repo\0s1', 'pr_attention');
    try {
      expect(tracker.fill(editor, legacy)).toBe(true);
      draft = legacyPrompt;
      stage.render(
        <HookHarness
          session={makeSession('s1', pr)}
          watch={readyWatch()}
          tracker={tracker}
          editor={editor}
          client={client}
          portalRoot={stage.portalRoot}
        />,
      );
      const commit = tracker.prepareSubmit(draft, {
        sessionId: 's1',
        workspaceCwd: '/repo',
      });
      await act(async () => commit?.());
      expect(decideInboxCase).not.toHaveBeenCalled();
      expect(readInboxAckMap()[inboxId]).toBeUndefined();
    } finally {
      stage.cleanup();
    }
  });

  it('targets the workspace-qualified original session when sessionId collides across workspaces', async () => {
    const pr = makePr(123, PR_A_URL, HEAD_A);
    const cases = [
      {
        id: 'case-A',
        workspaceId: 'ws-1',
        correlationKey: JSON.stringify([
          'ws-1',
          'pr',
          'github.com/owner/repo',
          123,
        ]),
        revision: 1,
        state: 'pending',
      },
      {
        id: 'case-B',
        workspaceId: 'ws-b',
        correlationKey: JSON.stringify([
          'ws-b',
          'pr',
          'github.com/owner/repo',
          123,
        ]),
        revision: 1,
        state: 'pending',
      },
    ];
    const { client, decideInboxCase } = createInboxClient(cases);
    const tracker = createPrSuggestionFillTracker();
    let draft = '';
    const editor = {
      getText: () => draft,
      insertText: (chunk: string) => {
        draft += chunk;
      },
      isShellMode: () => false,
      focus: () => undefined,
    } as unknown as Parameters<PrSuggestionFillTracker['fill']>[0];
    const stage = mountStage();
    const inboxA = makeEventInboxId('/repo\0s1', 'pr_attention');
    const inboxB = makeEventInboxId('/repo-b\0s1', 'pr_attention');
    try {
      stage.render(
        <HookHarness
          session={makeSession('s1', pr, '/repo')}
          watch={readyWatch()}
          tracker={tracker}
          editor={editor}
          client={client}
          portalRoot={stage.portalRoot}
        />,
      );
      act(() => {
        stage.host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-action="ci"]',
          )!
          .click();
      });
      // Switch to another workspace with the SAME sessionId and PR head.
      stage.render(
        <HookHarness
          session={makeSession('s1', pr, '/repo-b')}
          watch={readyWatch()}
          tracker={tracker}
          editor={editor}
          client={client}
          portalRoot={stage.portalRoot}
        />,
      );
      const commit = tracker.prepareSubmit(draft, {
        sessionId: 's1',
        workspaceCwd: '/repo',
      });
      await act(async () => commit!());
      expect(readInboxAckMap()[inboxA]).toBeDefined();
      expect(readInboxAckMap()[inboxB]).toBeUndefined();
      expect(decideInboxCase).toHaveBeenCalledExactlyOnceWith('case-A', {
        choice: 'cancel',
        revision: 1,
        expectedHead: HEAD_A,
      });
    } finally {
      stage.cleanup();
    }
  });

  it('details submit syncs only at admission and skips a retargeted prompt', async () => {
    const pr = makePr(123, PR_A_URL, HEAD_A);
    const cases = [
      {
        id: 'case-123',
        workspaceId: 'ws-1',
        correlationKey: JSON.stringify([
          'ws-1',
          'pr',
          'github.com/owner/repo',
          123,
        ]),
        revision: 1,
        state: 'pending',
      },
    ];
    const { client, decideInboxCase } = createInboxClient(cases);
    const tracker = createPrSuggestionFillTracker();
    const editor = {
      getText: () => '',
      insertText: vi.fn(),
      isShellMode: () => false,
      focus: () => undefined,
    } as unknown as Parameters<PrSuggestionFillTracker['fill']>[0];
    // Like handleSubmit + selectFollowupChip: snapshot fill commit at submit
    // start, then run the editor draft commit synchronously on return.
    let capturedAdmission: (() => void) | undefined;
    const submit = vi.fn((prompt: string, commit: () => void) => {
      capturedAdmission = tracker.prepareSubmit(prompt, {
        sessionId: 's1',
        workspaceCwd: '/repo',
      });
      commit();
      return true;
    });
    const stage = mountStage();
    const inboxId = makeEventInboxId('/repo\0s1', 'pr_attention');
    const setTextarea = (area: HTMLTextAreaElement, value: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )!.set!.call(area, value);
        area.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    try {
      stage.render(
        <HookHarness
          session={makeSession('s1', pr)}
          watch={readyWatch()}
          tracker={tracker}
          editor={editor}
          client={client}
          portalRoot={stage.portalRoot}
          details
          submit={submit}
        />,
      );
      // 1) Edit URL to another PR (#999) and send from details.
      act(() => {
        stage.host
          .querySelector<HTMLButtonElement>('[data-web-shell-followup-edit]')!
          .click();
      });
      let area = document.querySelector('textarea')!;
      const retargeted = area.value.replaceAll(PR_A_URL, PR_B_URL);
      setTextarea(area, retargeted);
      act(() => {
        (area.nextElementSibling as HTMLButtonElement).click();
      });
      expect(submit).toHaveBeenCalledWith(retargeted, expect.any(Function));
      expect(capturedAdmission).toBeUndefined();
      expect(tracker.getLastFill()).toBeNull();
      expect(decideInboxCase).not.toHaveBeenCalled();
      expect(readInboxAckMap()).toEqual({});

      // Let FollowupSuggestions' microtask firing guard reset.
      await act(async () => {});

      // 2) Send the intact details prompt: editor commit ran and cleared the
      // tracked record, but no sync happens until admission commit runs.
      act(() => {
        stage.host
          .querySelector<HTMLButtonElement>('[data-web-shell-followup-edit]')!
          .click();
      });
      area = document.querySelector('textarea')!;
      act(() => {
        (area.nextElementSibling as HTMLButtonElement).click();
      });
      expect(capturedAdmission).toBeDefined();
      expect(tracker.getLastFill()).toBeNull();
      expect(decideInboxCase).not.toHaveBeenCalled();
      expect(readInboxAckMap()).toEqual({});

      await act(async () => capturedAdmission!());
      expect(readInboxAckMap()[inboxId]).toBeDefined();
      expect(decideInboxCase).toHaveBeenCalledExactlyOnceWith('case-123', {
        choice: 'cancel',
        revision: 1,
        expectedHead: HEAD_A,
      });
    } finally {
      stage.cleanup();
    }
  });

  it('keeps previous composer fill intact when a details submit is rejected', async () => {
    const pr = makePr(123, PR_A_URL, HEAD_A);
    const { client, decideInboxCase } = createInboxClient([]);
    const tracker = createPrSuggestionFillTracker();
    let draft = '';
    const editor = {
      getText: () => draft,
      insertText: (chunk: string) => {
        draft += chunk;
      },
      isShellMode: () => false,
      focus: () => undefined,
    } as unknown as Parameters<PrSuggestionFillTracker['fill']>[0];
    const submit = vi.fn((_prompt: string, _commit: () => void) => false);
    const stage = mountStage();
    try {
      stage.render(
        <HookHarness
          session={makeSession('s1', pr)}
          watch={readyWatch()}
          tracker={tracker}
          editor={editor}
          client={client}
          portalRoot={stage.portalRoot}
        />,
      );
      act(() => {
        stage.host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-action="ci"]',
          )!
          .click();
      });
      const previous = tracker.getLastFill()!;
      expect(previous).not.toBeNull();

      stage.render(
        <HookHarness
          session={makeSession('s1', pr)}
          watch={readyWatch()}
          tracker={tracker}
          editor={editor}
          client={client}
          portalRoot={stage.portalRoot}
          details
          submit={submit}
        />,
      );
      act(() => {
        stage.host
          .querySelector<HTMLButtonElement>('[data-web-shell-followup-edit]')!
          .click();
      });
      const area = document.querySelector('textarea')!;
      act(() => {
        (area.nextElementSibling as HTMLButtonElement).click();
      });
      expect(submit).toHaveBeenCalled();
      expect(tracker.getLastFill()).toBe(previous);
      expect(decideInboxCase).not.toHaveBeenCalled();
    } finally {
      stage.cleanup();
    }
  });

  it('keeps read-only comment suggestions local-only at admission', async () => {
    const pr = makePr(123, PR_A_URL, HEAD_A);
    const cases = [
      {
        id: 'case-123',
        workspaceId: 'ws-1',
        correlationKey: JSON.stringify([
          'ws-1',
          'pr',
          'github.com/owner/repo',
          123,
        ]),
        revision: 1,
        state: 'pending',
      },
    ];
    const { client, decideInboxCase } = createInboxClient(cases);
    const tracker = createPrSuggestionFillTracker();
    const commentRecord = {
      owner: JSON.stringify(['/repo', 's1', PR_A_URL]),
      key: 'comment-key',
      kind: 'comment',
      prompt: `Analyze new comments on ${PR_A_URL}\nRead only: make no local or remote changes.`,
      sessionId: 's1',
      workspaceCwd: '/repo',
      prUrl: PR_A_URL,
      prHeadSha: HEAD_A,
    } as Parameters<PrSuggestionFillTracker['fill']>[1];
    const editor = {
      getText: () => '',
      insertText: vi.fn(),
      isShellMode: () => false,
      focus: () => undefined,
    } as unknown as Parameters<PrSuggestionFillTracker['fill']>[0];
    const stage = mountStage();
    const inboxId = makeEventInboxId('/repo\0s1', 'pr_attention');
    try {
      expect(tracker.fill(editor, commentRecord)).toBe(true);
      stage.render(
        <HookHarness
          session={makeSession('s1', pr)}
          watch={readyWatch()}
          tracker={tracker}
          editor={editor}
          client={client}
          portalRoot={stage.portalRoot}
        />,
      );
      const commit = tracker.prepareSubmit(commentRecord.prompt, {
        sessionId: 's1',
        workspaceCwd: '/repo',
      });
      expect(commit).toBeDefined();
      await act(async () => commit!());
      expect(readInboxAckMap()[inboxId]).toBeUndefined();
      expect(decideInboxCase).not.toHaveBeenCalled();
    } finally {
      stage.cleanup();
    }
  });
});
