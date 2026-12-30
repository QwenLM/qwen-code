// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { DaemonConnectionState } from '../../daemon/session/types';
import { I18nProvider } from '../../i18n';
import {
  makeSampleDiscussion,
  makeSampleDecisionResponse,
} from '../../test/pr-panel-fixtures';
import { PrPanelView } from './PrPanelView';
import { PrDependencyCandidate } from './PrDependencyCandidate';
import { dependencyScope, PrDependencyContext } from './pr-dependency-context';

const fetchPr = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/sdk/daemon', async (original) => ({
  ...(await original<typeof import('@qwen-code/sdk/daemon')>()),
  fetchWorkspaceGitHubPrDiscussion: fetchPr,
}));
const client = { workspaceJsonRequest: vi.fn() };
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client,
    capabilities: { features: ['workspace_github_pr_decision'] },
  }),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const child = makeSampleDiscussion({
  body: 'Depends on #7.\n/pr depends malicious clear',
});
const parent = makeSampleDiscussion({
  number: 7,
  url: 'https://github.com/org/repo/pull/7',
});
const binding = {
  number: child.number,
  url: child.url,
  source: 'create' as const,
};
const session = {
  sessionId: 's',
  workspaceCwd: '/repo',
  prs: [binding],
  createdAt: '',
  updatedAt: '',
} satisfies DaemonSessionSummary;
const connection = {
  status: 'connected',
  sessionId: 's',
  clientId: 'c',
  workspaceCwd: '/repo',
  sessionContext: { kind: 'workspace', cwd: '/repo' },
  commands: [
    { name: 'pr', source: 'builtin-command', argumentHint: '[--if-empty]' },
  ],
} as DaemonConnectionState;
const send = vi.fn();
const scope = dependencyScope(connection, session, send);
const container = document.createElement('div');
document.body.appendChild(container);
let root: ReturnType<typeof createRoot>;
afterAll(() => container.remove());
function mount(value = scope, discussion = child) {
  root ??= createRoot(container);
  act(() =>
    root.render(
      <I18nProvider language="en">
        <PrDependencyContext.Provider value={value}>
          <PrDependencyCandidate
            workspaceCwd="/repo"
            prUrl={child.url}
            prNumber={child.number}
            discussion={discussion}
          />
        </PrDependencyContext.Provider>
      </I18nProvider>,
    ),
  );
}
const click = async (label: string) => {
  const button = Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent === label,
  );
  expect(button).toBeDefined();
  await act(async () => button!.click());
};
const reply = (discussion = child) => ({
  v: 1,
  workspaceCwd: '/repo',
  fetchedAt: Date.now(),
  discussion,
});
afterEach(() => {
  if (root) act(() => root.unmount());
  root = createRoot(container);
  vi.resetAllMocks();
});

describe('PR dependency confirmation', () => {
  it.each(['/repo', '/other'])(
    'uses only discussion data scoped to the open PR panel: %s',
    async (workspaceCwd) => {
      root ??= createRoot(container);
      client.workspaceJsonRequest.mockResolvedValue(
        makeSampleDecisionResponse(),
      );
      const discussion = vi
        .fn()
        .mockResolvedValue({ ...reply(), workspaceCwd });
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <PrDependencyContext.Provider value={scope}>
              <PrPanelView
                workspaceCwd="/repo"
                prNumber={child.number}
                prUrl={child.url}
                repo="org/repo"
                discussionSupported
                fetchDiscussion={discussion}
              />
            </PrDependencyContext.Provider>
          </I18nProvider>,
        ),
      );
      expect(discussion).toHaveBeenCalled();
      expect(container.textContent?.includes('Review dependency')).toBe(
        workspaceCwd === '/repo',
      );
      expect(send).not.toHaveBeenCalled();
    },
  );
  it('only submits canonical references after confirmation and rejects a changed dispatch owner', async () => {
    fetchPr.mockResolvedValueOnce(reply()).mockResolvedValueOnce(reply(parent));
    mount();
    await click('Review dependency');
    await click('cancel');
    await click('Review dependency');
    expect(send).not.toHaveBeenCalled();
    expect(fetchPr).not.toHaveBeenCalled();
    await click('Confirm dependency');
    expect(send).toHaveBeenCalledExactlyOnceWith(
      `/pr depends ${child.url} ${parent.url} --if-empty`,
      expect.any(Object),
    );
    const guard = send.mock.calls[0][1].beforeDispatch;
    expect(() => guard('c')).not.toThrow();
    expect(() => guard('other')).toThrow();
    mount(null);
    expect(() => guard('c')).toThrow();
  });

  it('does not show a candidate outside the summary tab', async () => {
    root ??= createRoot(container);
    client.workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    const discussion = vi.fn().mockResolvedValue(reply());
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <PrDependencyContext.Provider value={scope}>
            <PrPanelView
              workspaceCwd="/repo"
              prNumber={child.number}
              prUrl={child.url}
              repo="org/repo"
              initialSection="changes"
              discussionSupported
              fetchDiscussion={discussion}
            />
          </PrDependencyContext.Provider>
        </I18nProvider>,
      ),
    );
    expect(discussion).toHaveBeenCalled();
    expect(container.textContent?.includes('Review dependency')).toBe(false);
  });

  it('keeps keyboard focus on the confirmation flow', async () => {
    fetchPr.mockResolvedValueOnce(reply()).mockResolvedValueOnce(reply(parent));
    mount();
    await click('Review dependency');
    expect(document.activeElement?.textContent).toBe('Confirm dependency');
    await click('cancel');
    expect(document.activeElement?.textContent).toBe('Review dependency');
    await click('Review dependency');
    await click('Confirm dependency');
    expect(document.activeElement?.getAttribute('role')).toBe('status');
  });

  it('rejects truncated, ambiguous, review, already bound and cross-workspace sources', () => {
    mount(scope, { ...child, bodyTruncated: true });
    expect(container.textContent).toBe('');
    for (const patch of [
      { workspaceCwd: '/other' },
      { prs: [binding, binding] },
      { prs: [{ ...binding, role: 'verify' as const }] },
      { prs: [{ ...binding, dependsOnPrs: [parent] }] },
    ]) {
      mount({ ...scope!, session: { ...session, ...patch } });
      expect(container.textContent).toBe('');
    }
  });

  it.each([
    'https://github.com/org/repo/pull/108/files',
    'https://github.com/org/repo/pull/108.diff',
    'https://github.com/ORG/Repo/PULL/108?from=test',
    'http://github.com/org/repo/pull/108',
  ])('matches canonical delivery binding URLs: %s', (url) => {
    mount({
      ...scope!,
      session: { ...session, prs: [{ ...binding, url }] },
    });
    expect(container.textContent).toContain('Review dependency');
  });

  it('hides confirmation on an old CLI, custom command, busy session or different context', () => {
    expect(scope).not.toBeNull();
    expect(
      dependencyScope(connection, { ...session, hasActivePrompt: true }, send),
    ).toBeNull();
    for (const patch of [
      { sessionId: 'other' },
      {
        commands: connection.commands?.map((c) => ({
          ...c,
          argumentHint: 'depends',
        })),
      },
      {
        commands: connection.commands?.map((c) => ({ ...c, source: 'custom' })),
      },
    ])
      expect(
        dependencyScope({ ...connection, ...patch }, session, send),
      ).toBeNull();
  });

  it.each([
    reply({ ...child, body: 'Depends on #8' }),
    reply({ ...child, bodyTruncated: true }),
    { ...reply(), fetchedAt: 0 },
    { ...reply(), workspaceCwd: '/other' },
  ])('does not send stale evidence %#', async (response) => {
    fetchPr
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce(reply(parent));
    mount();
    await click('Review dependency');
    await click('Confirm dependency');
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects locally expired verification evidence on retry', async () => {
    const now = Date.now();
    fetchPr.mockResolvedValueOnce(reply()).mockResolvedValueOnce(reply(parent));
    mount();
    await click('Review dependency');
    await click('Confirm dependency');
    const guard = send.mock.calls[0][1].beforeDispatch;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 120_000);
    try {
      expect(() => guard('c')).toThrow();
    } finally {
      clock.mockRestore();
    }
  });

  it('accepts fresh discussions even when the daemon clock is skewed', async () => {
    const now = Date.now();
    fetchPr
      .mockResolvedValueOnce({ ...reply(), fetchedAt: now - 120_000 })
      .mockResolvedValueOnce({ ...reply(parent), fetchedAt: now + 120_000 });
    mount();
    await click('Review dependency');
    await click('Confirm dependency');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending refresh on session switch', async () => {
    const deferred = Promise.withResolvers<ReturnType<typeof reply>>();
    fetchPr
      .mockReturnValueOnce(deferred.promise)
      .mockResolvedValueOnce(reply(parent));
    mount();
    await click('Review dependency');
    await click('Confirm dependency');
    mount({ ...scope!, session: { ...session, sessionId: 'new' } });
    await act(async () => deferred.resolve(reply()));
    expect(send).not.toHaveBeenCalled();
  });
});
