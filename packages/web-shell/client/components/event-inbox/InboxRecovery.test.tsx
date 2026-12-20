/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type {
  DaemonAutofixPrWatch,
  DaemonAutofixPrWatchList,
} from '../../daemon/workspace/types';
import { I18nProvider } from '../../i18n';
import {
  createRecoveryClient,
  recoveryResult,
} from '../../test/restartRecoveryHarness';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
} from '../autofixPr/AutofixPrContext';
import { getSessionIdentity } from '../overview/overview-model';
import { InboxRecovery, inboxWatchAlerts } from './InboxRecovery';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  vi.restoreAllMocks();
});

function setup() {
  const now = Date.now();
  const watch: DaemonAutofixPrWatch = {
    pr: 7,
    host: 'github.com',
    repo: 'Acme/Widgets',
    url: 'https://github.com/acme/widgets/pull/7',
    headRefName: 'fix',
    headSha: 'a',
    pushes: 0,
    maxPushes: 5,
    session: 'owner',
    preparedAt: null,
    lastCheck: new Date(now - 300000).toISOString(),
    checkedRecently: false,
    lastRound: null,
    stopped: null,
    watch: { every: 2, reply: true, instructions: '' },
    ended: null,
    needsHuman: [],
    fix: null,
    worktreeExists: true,
  };
  const list: DaemonAutofixPrWatchList = {
    now: new Date(now).toISOString(),
    root: '/ws',
    available: true,
    watches: [watch],
  };
  const ctx: AutofixPrContextValue = {
    lists: new Map([['', list]]),
    watchIndex: new Map(),
    loaded: true,
    error: null,
    reload: vi.fn(),
    getWatchListForWorkspace: () => list,
    canStartInWorkspace: () => true,
    isWatchStateReady: () => true,
    startInNewSession: vi.fn(),
    startInSession: vi.fn(),
    openWatch: vi.fn(),
  };
  const owner: DaemonSessionSummary = {
    workspaceCwd: '/ws',
    sessionId: 'owner',
  };
  const props = {
    client: createRecoveryClient(),
    features: ['restart_recovery'],
    revision: 0,
    filter: 'all' as const,
    cwds: ['/ws'],
    ready: () => true,
    sessions: new Map([[getSessionIdentity(owner), owner]]),
  };
  const alerts = () => inboxWatchAlerts(ctx, props);
  const row = () => alerts().get('github.com/acme/widgets#7')?.get('/ws');
  return { now, watch, list, ctx, owner, props, alerts, row };
}

it('uses daemon time, excludes missing proof, recent checks and active fixes', () => {
  const { watch, now, row } = setup();
  expect(row()?.overdue).toBe(true);
  for (const lastCheck of [
    null,
    'invalid',
    new Date(now - 240000).toISOString(),
  ]) {
    watch.lastCheck = lastCheck;
    expect(row()).toBeUndefined();
  }
  watch.lastCheck = new Date(now - 300000).toISOString();
  watch.fix = { fresh: true, attempt: null, startedAt: null };
  expect(row()).toBeUndefined();
});

it('drops historical decisions and keeps only cleanup for a merged PR', () => {
  const { watch, owner, row, props } = setup();
  watch.needsHuman = [{ sha: 'a', text: 'choose', at: 'today' }];
  watch.checkedRecently = true;
  expect(row()?.watch.needsHuman).toHaveLength(1);
  owner.prs = [{ url: watch.url, number: 7, state: 'merged' }];
  expect(row()?.watch).toMatchObject({ stopped: 'merged', needsHuman: [] });
  owner.prs = [];
  const sibling = {
    ...owner,
    sessionId: 'author',
    prs: [{ url: watch.url, number: 7, state: 'merged' as const }],
  };
  props.sessions.set(getSessionIdentity(sibling), sibling);
  expect(row()?.watch.stopped).toBe('merged');
  props.sessions.delete(getSessionIdentity(sibling));
  watch.stopped = 'merged';
  expect(row()?.overdue).toBe(false);
  watch.stopped = 'closed';
  expect(row()).toBeUndefined();
  watch.stopped = null;
  watch.ended = { reason: 'cleanup', at: 'today' };
  expect(row()).toBeUndefined();
  watch.ended = null;
  watch.watch = null;
  expect(row()).toBeUndefined();
});

it('deduplicates aliases, never collapses other repositories, and does not borrow an owner', () => {
  const { props, watch, list, alerts, row } = setup();
  props.cwds = ['/other', '/ws'];
  list.watches.push({
    ...watch,
    repo: 'acme/another',
    url: 'https://github.com/acme/another/pull/7',
  });
  expect(alerts().size).toBe(2);
  expect(alerts().get('github.com/acme/widgets#7')?.size).toBe(1);
  expect(row()?.canAct).toBe(true);
  props.cwds = ['/other'];
  expect(row()).toMatchObject({ cwd: '/other', canAct: false });
});

it('refuses stale, errored, unauthorized, ambiguous and archived owners', () => {
  const { ctx, list, owner, props, row } = setup();
  expect(row()?.canAct).toBe(true);
  ctx.error = 'offline';
  expect(row()?.canAct).toBe(false);
  ctx.error = null;
  owner.isArchived = true;
  expect(row()?.canAct).toBe(false);
  owner.isArchived = false;
  props.ready = () => false;
  expect(row()?.canAct).toBe(false);
  props.ready = () => true;
  ctx.canStartInWorkspace = () => false;
  expect(row()?.canAct).toBe(false);
  ctx.canStartInWorkspace = () => true;
  const duplicate = { ...owner, workspaceCwd: '/other' };
  props.sessions.set(getSessionIdentity(duplicate), duplicate);
  expect(row()?.canAct).toBe(false);
  props.sessions.delete(getSessionIdentity(duplicate));
  list.now = new Date(Date.now() + 180000).toISOString();
  expect(row()?.canAct).toBe(false);
});

it('confirms resume and stop in the exact workspace and never opens a fallback session', async () => {
  const { ctx, props, watch } = setup();
  const el = document.createElement('div');
  const root = createRoot(el);
  const render = () =>
    act(() =>
      root.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={ctx}>
            <InboxRecovery {...props} features={[]} />
          </AutofixPrContext.Provider>
        </I18nProvider>,
      ),
    );
  const confirm = vi
    .spyOn(window, 'confirm')
    .mockReturnValueOnce(false)
    .mockReturnValue(true);
  render();
  const [resume, stop] = el.querySelectorAll('button');
  await act(async () => resume!.click());
  expect(ctx.startInSession).not.toHaveBeenCalled();
  await act(async () => resume!.click());
  expect(ctx.startInSession).toHaveBeenCalledWith(
    expect.objectContaining({
      prompt: '/autofix-pr resume 7',
      workspaceCwd: '/ws',
      sessionId: 'owner',
    }),
  );
  await act(async () => stop!.click());
  expect(ctx.startInSession).toHaveBeenLastCalledWith(
    expect.objectContaining({
      prompt: '/autofix-pr stop 7',
      workspaceCwd: '/ws',
      sessionId: 'owner',
    }),
  );
  expect(confirm).toHaveBeenCalledTimes(3);
  expect(ctx.startInNewSession).not.toHaveBeenCalled();
  watch.stopped = 'merged';
  render();
  expect(el.textContent).not.toContain('Resume watch');
  act(() => root.unmount());
});

it('stops after the first ten on workspace change and explains unsupported dismissal', async () => {
  const { props } = setup();
  const el = document.createElement('div');
  const root = createRoot(el);
  const pending = Promise.withResolvers<{ results: [] }>();
  props.client.getRestartRecoveries.mockResolvedValue(
    recoveryResult(
      Array.from({ length: 11 }, (_, i) => ({
        sessionId: `task-${i}`,
        interruption: 'in_flight',
      })),
    ),
  );
  props.client.continueRestartRecoveries.mockReturnValue(pending.promise);
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  const render = async (cwds: string[]) =>
    act(async () => {
      root.render(
        <I18nProvider language="en">
          <InboxRecovery {...props} cwds={cwds} />
        </I18nProvider>,
      );
    });
  await render(['/ws']);
  act(() => el.querySelector('button')!.click());
  expect(el.textContent).toContain('Persistent dismissal is unavailable');
  act(() =>
    Array.from(el.querySelectorAll('button'))
      .find((b) => b.textContent === 'Continue all')!
      .click(),
  );
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('(11)'));
  expect(
    props.client.continueRestartRecoveries.mock.calls[0]![0].sessions,
  ).toHaveLength(10);
  await render(['/other']);
  expect(el.textContent).not.toContain('task-');
  await act(async () => pending.resolve({ results: [] }));
  expect(props.client.continueRestartRecoveries).toHaveBeenCalledTimes(1);
  act(() => root.unmount());
});
