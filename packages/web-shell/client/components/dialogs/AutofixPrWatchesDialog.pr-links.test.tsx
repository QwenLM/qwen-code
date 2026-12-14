// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonAutofixPrWatch } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { AutofixPrWatchesDialog } from './AutofixPrWatchesDialog';
import { PrLifecycleControls } from './PrLifecycleControls';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const actions = vi.hoisted(() => ({
  listAutofixPrWatches: vi.fn(),
  listScheduledTasks: vi.fn(),
  listPrLinks: vi.fn(),
  changePrLifecycle: vi.fn(),
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    capabilities: { autofixPrWatches: true, multiWorkspace: true },
  }),
  useWorkspaceActions: () => actions,
}));

function makeWatch(
  overrides: Partial<DaemonAutofixPrWatch> = {},
): DaemonAutofixPrWatch {
  return {
    pr: 7,
    repo: 'o/r',
    host: 'github.com',
    url: 'https://github.com/o/r/pull/7',
    branch: 'feat',
    worktree: '/repo/wt',
    inPlace: false,
    sessionId: '00000000-0000-4000-8000-000000000001',
    every: 5,
    reply: true,
    resolve: true,
    checkedRecently: true,
    needsHuman: [],
    rounds: [],
    ...overrides,
  } as DaemonAutofixPrWatch;
}

describe('AutofixPrWatchesDialog PR-link regressions (R1-3, R1-6, R1-8, R1-9, R1-10, R1-22, R1-26)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    actions.listScheduledTasks.mockResolvedValue([]);
    actions.listPrLinks.mockResolvedValue({ links: [], partial: false });
    actions.changePrLifecycle.mockResolvedValue(undefined);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('renders PrLifecycleControls in zh-TW using Traditional Chinese catalog strings (R1-3)', async () => {
    await act(async () =>
      root.render(
        <I18nProvider language="zh-TW">
          <PrLifecycleControls
            task={
              {
                id: 't-verify',
                sessionId: 's1',
                lifecycle: {
                  role: 'verify',
                  repo: 'o/r',
                  pr: 7,
                  state: 'active',
                  revision: 'r1',
                },
              } as never
            }
            reload={vi.fn()}
            onError={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
    const buttons = Array.from(container.querySelectorAll('button')).map(
      (b) => b.textContent,
    );
    expect(buttons).toContain('暫停任務');
    expect(buttons).toContain('停用並解除關聯');
    expect(container.textContent).toContain('驗證');
    expect(container.textContent).toContain('執行中');
    expect(container.textContent).not.toContain('暂停任务');
  });

  it('omits role=fix tasks from top-level lifecycle controls and hides Unknown PR-link header for watch-only cards (R1-22, R1-26)', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [makeWatch({ pr: 12, url: 'https://github.com/o/r/pull/12' })],
    });
    actions.listScheduledTasks.mockResolvedValue([
      {
        id: 't-fix',
        sessionId: '00000000-0000-4000-8000-000000000001',
        lifecycle: {
          role: 'fix',
          repo: 'o/r',
          pr: 12,
          state: 'active',
          revision: 'r1',
        },
      },
      {
        id: 't-verify',
        sessionId: '00000000-0000-4000-8000-000000000002',
        lifecycle: {
          role: 'verify',
          repo: 'o/r',
          pr: 99,
          state: 'active',
          revision: 'r2',
        },
      },
    ]);

    await act(async () =>
      root.render(
        <I18nProvider language="zh-CN">
          <AutofixPrWatchesDialog
            sessions={[]}
            workspaces={[
              {
                id: 'w1',
                cwd: '/repo',
                primary: true,
                trusted: true,
                kind: 'ordinary',
              },
            ]}
            onOpenSession={vi.fn()}
            onError={vi.fn()}
          />
        </I18nProvider>,
      ),
    );

    // R1-26: only verify task renders in top-level controls, not the Autofix task.
    expect(container.textContent).toContain('o/r#99');
    expect(container.textContent).not.toContain('t-fix');
    // R1-22: watch-only card (listPrLinks empty) must not print "CI: 未知" / "CI: Unknown".
    expect(container.textContent).not.toContain('CI: 未知');
    expect(container.textContent).not.toContain('CI: Unknown');
    // R1-6: Autofix row kind is localized in zh-CN (not raw "Autofix").
    expect(container.textContent).toContain('自动修复');
  });

  it('keeps section header counts aligned when one PR has rows in two groups (R1-8)', async () => {
    actions.listAutofixPrWatches.mockImplementation(async (wsId?: string) => ({
      available: true,
      watches:
        wsId === 'w2'
          ? [
              makeWatch({
                pr: 7,
                url: 'https://github.com/o/r/pull/7',
                worktree: '/repo2/wt-ended',
                stopped: {
                  at: '2026-12-13T00:00:00Z',
                  reason: 'done',
                } as never,
              }),
            ]
          : [
              makeWatch({
                pr: 7,
                url: 'https://github.com/o/r/pull/7',
                worktree: '/repo1/wt-attention',
                needsHuman: [
                  { kind: 'conflict', summary: 'merge conflict' } as never,
                ],
              }),
            ],
    }));

    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <AutofixPrWatchesDialog
            sessions={[]}
            workspaces={[
              {
                id: 'w1',
                cwd: '/repo1',
                primary: true,
                trusted: true,
                kind: 'ordinary',
              },
              {
                id: 'w2',
                cwd: '/repo2',
                primary: false,
                trusted: true,
                kind: 'ordinary',
              },
            ]}
            onOpenSession={vi.fn()}
            onError={vi.fn()}
          />
        </I18nProvider>,
      ),
    );

    const sectionSummaries = Array.from(
      container.querySelectorAll('details > summary'),
    )
      .map((s) => s.textContent?.trim() ?? '')
      .filter((text) => /^(Needs attention|Finished) \(/.test(text));
    expect(sectionSummaries).toEqual(['Needs attention (1)', 'Finished (1)']);
    const sectionDetails = Array.from(
      container.querySelectorAll('details'),
    ).filter((d) =>
      /^(Needs attention|Finished) \(/.test(
        d.querySelector(':scope > summary')?.textContent?.trim() ?? '',
      ),
    );
    expect(sectionDetails).toHaveLength(2);
    expect(sectionDetails[0]!.querySelectorAll('[data-pr-link]')).toHaveLength(
      1,
    );
    expect(sectionDetails[1]!.querySelectorAll('[data-pr-link]')).toHaveLength(
      1,
    );
  });

  it('hoists and opens a deep-linked ended or link-only PR card to the top (R1-10) and never strands link-only cards when watches clear (R1-9)', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [
        makeWatch({
          pr: 1,
          url: 'https://github.com/o/r/pull/1',
          needsHuman: [{ kind: 'conflict', summary: 'conflict' } as never],
        }),
        makeWatch({
          pr: 2,
          url: 'https://github.com/o/r/pull/2',
          stopped: { at: '2026-12-13T00:00:00Z', reason: 'done' } as never,
        }),
      ],
    });
    actions.listPrLinks.mockResolvedValue({
      links: [
        {
          url: 'https://github.com/o/r/pull/3',
          kind: 'binding',
          role: 'review',
          sessionId: 's-link-only',
        },
      ],
      partial: false,
    });

    // Deep-linking PR #2 (in 'ended') hoists the Finished section first and opens it.
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <AutofixPrWatchesDialog
            sessions={[]}
            workspaces={[
              {
                id: 'w1',
                cwd: '/repo',
                primary: true,
                trusted: true,
                kind: 'ordinary',
              },
            ]}
            targetUrl="https://github.com/o/r/pull/2"
            onOpenSession={vi.fn()}
            onError={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
    const firstCardEnded = container.querySelector('[data-pr-link]');
    expect(firstCardEnded?.getAttribute('data-pr-link')).toBe(
      'github.com/o/r#2',
    );
    const firstDetails = container.querySelector('details');
    expect(firstDetails?.hasAttribute('open')).toBe(true);

    // Deep-linking PR #3 (link-only) renders it before watch sections.
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <AutofixPrWatchesDialog
            sessions={[]}
            workspaces={[
              {
                id: 'w1',
                cwd: '/repo',
                primary: true,
                trusted: true,
                kind: 'ordinary',
              },
            ]}
            targetUrl="https://github.com/o/r/pull/3"
            onOpenSession={vi.fn()}
            onError={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
    expect(
      container.querySelector('[data-pr-link]')?.getAttribute('data-pr-link'),
    ).toBe('github.com/o/r#3');

    // R1-9: select a non-'all' filter, then clear watches — link-only card remains visible!
    const finishedBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Finished'),
    );
    expect(finishedBtn).toBeDefined();
    await act(async () => finishedBtn!.click());
    expect(
      container.querySelector('[data-pr-link="github.com/o/r#3"]'),
    ).toBeNull();

    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [],
    });
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <AutofixPrWatchesDialog
            sessions={[]}
            lockedWorkspace={{
              id: 'w2',
              cwd: '/repo2',
              primary: false,
              trusted: true,
              kind: 'ordinary',
            }}
            onOpenSession={vi.fn()}
            onError={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
    await vi.waitFor(() => {
      // Filter chips unmounted when rows cleared, yet link-only card #3 is NOT stranded!
      expect(
        Array.from(container.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('Finished'),
        ),
      ).toBeUndefined();
      expect(
        container.querySelector('[data-pr-link="github.com/o/r#3"]'),
      ).not.toBeNull();
    });
  });

  it('clears a leftover filter and needle when a deep link re-opens the PR already targeted (R2 P2)', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [
        makeWatch({
          pr: 1,
          url: 'https://github.com/o/r/pull/1',
          needsHuman: [{ kind: 'conflict', summary: 'conflict' } as never],
        }),
        makeWatch({
          pr: 2,
          url: 'https://github.com/o/r/pull/2',
          stopped: { at: '2026-12-13T00:00:00Z', reason: 'done' } as never,
        }),
      ],
    });
    const workspaces = [
      {
        id: 'w1',
        cwd: '/repo',
        primary: true,
        trusted: true,
        kind: 'ordinary' as const,
      },
    ];
    const page = (nonce: number) => (
      <I18nProvider language="en">
        <AutofixPrWatchesDialog
          workspaces={workspaces}
          targetUrl="https://github.com/o/r/pull/2"
          targetNonce={nonce}
          onOpenSession={vi.fn()}
          onError={vi.fn()}
        />
      </I18nProvider>
    );
    await act(async () => root.render(page(1)));
    expect(
      container.querySelector('[data-pr-link="github.com/o/r#2"]'),
    ).not.toBeNull();

    const attention = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.startsWith('Needs attention'),
    )!;
    await act(async () => attention.click());
    const input = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'no-such-pr');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(
      container.querySelector('[data-pr-link="github.com/o/r#2"]'),
    ).toBeNull();

    await act(async () => root.render(page(2)));
    expect(
      container.querySelector('[data-pr-link="github.com/o/r#2"]'),
    ).not.toBeNull();
    expect(input.value).toBe('');
  });
});
