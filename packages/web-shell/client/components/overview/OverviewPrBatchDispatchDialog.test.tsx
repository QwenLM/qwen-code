// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { SessionCard, SessionOverviewFilter } from './overview-model';
import { deriveSessionCards } from './overview-model';
import type { ModelRow } from './overview-model-switch';
import { OverviewDesktopFilterBar } from './OverviewDesktopFilterBar';
import {
  OverviewPrSubFilterBar,
  useOverviewPrSubFilter,
} from './OverviewPrSubFilterBar';
import { OverviewPrBatchDispatchDialog } from './OverviewPrBatchDispatchDialog';
import type { OverviewPrBatchDispatchClient } from './overview-pr-batch-dispatch';
import type { OverviewTriageFilter } from './overview-triage';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const TARGET_KEY = JSON.stringify(['qwen3-coder', 'openai', '', undefined]);
const CURRENT_KEY = JSON.stringify(['qwen3-max', 'openai', '', undefined]);

function makeModelRow(
  sessionId: string,
  extraCard: Partial<SessionCard> = {},
): ModelRow {
  const card: SessionCard = {
    sessionId,
    label: `PR ${sessionId}`,
    status: 'idle',
    isCurrent: false,
    workspaceCwd: `/repo/${sessionId}`,
    hasActivePrompt: false,
    hasRunningBackgroundTasks: false,
    pendingPromptCount: 0,
    isLive: true,
    hasPrNeedsAction: true,
    hasPrMergedPendingCleanup: false,
    prs: [
      {
        number: Number(sessionId.replace(/\D/g, '')) || 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
        state: 'open',
      },
    ],
    ...extraCard,
  };
  const current = {
    id: `cur-${sessionId}`,
    key: CURRENT_KEY,
    model: 'qwen3-max',
    channel: 'openai',
  };
  const target = {
    id: `target-${sessionId}`,
    key: TARGET_KEY,
    model: 'qwen3-coder',
    channel: 'openai',
  };
  return {
    card,
    status: card.status === 'idle' ? 'ready' : 'busy',
    guard: `guard-${sessionId}`,
    current,
    routes: [current, target],
  };
}

function setInputValue(
  el: HTMLTextAreaElement | HTMLSelectElement,
  value: string,
) {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLSelectElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  act(() => {
    setter?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('OverviewPrBatchDispatchDialog', () => {
  let root: Root;

  beforeEach(() => {
    root = createRoot(document.body.appendChild(document.createElement('div')));
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
  });

  function renderOpenDialog(
    client: OverviewPrBatchDispatchClient,
    selectedRows: ModelRow[],
  ): HTMLElement {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <OverviewPrBatchDispatchDialog
            selectedRows={selectedRows}
            client={client}
          />
        </I18nProvider>,
      );
    });
    act(() => {
      document
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-overview-pr-batch-trigger]',
        )!
        .click();
    });
    return document.querySelector<HTMLElement>(
      '[data-web-shell-overview-pr-batch-dialog]',
    )!;
  }

  it('switches templates, edits prompt, switches model transiently, skips busy sessions, and retries only failed items', async () => {
    const switchedIds = new Set<string>();
    const setSessionModel = vi.fn(async (sessionId: string) => {
      if (sessionId === '202' && !switchedIds.has('retry')) {
        throw Object.assign(new Error('rate limited'), { status: 429 });
      }
      switchedIds.add(sessionId);
      return {};
    });
    const sessionContext = vi.fn(async (sessionId: string) => ({
      sessionId,
      workspaceCwd: `/repo/${sessionId}`,
      modelSwitchGuard: { token: `next-${sessionId}` },
      state: {
        models: {
          currentModelId: switchedIds.has(sessionId)
            ? `target-${sessionId}`
            : `cur-${sessionId}`,
          availableModels: [
            {
              modelId: `cur-${sessionId}`,
              _meta: { baseModelId: 'qwen3-max', authType: 'openai' },
            },
            {
              modelId: `target-${sessionId}`,
              _meta: { baseModelId: 'qwen3-coder', authType: 'openai' },
            },
          ],
        },
      },
    }));
    const promptNonBlocking = vi.fn(async () => ({
      promptId: 'p1',
      lastEventId: 1,
    }));
    const onModelRowResult = vi.fn();
    const client: OverviewPrBatchDispatchClient = {
      sessionContext:
        sessionContext as unknown as OverviewPrBatchDispatchClient['sessionContext'],
      setSessionModel:
        setSessionModel as unknown as OverviewPrBatchDispatchClient['setSessionModel'],
      promptNonBlocking:
        promptNonBlocking as unknown as OverviewPrBatchDispatchClient['promptNonBlocking'],
    };

    const selectedRows = [
      makeModelRow('101'),
      makeModelRow('202'),
      makeModelRow('303', { status: 'running', hasActivePrompt: true }),
    ];

    act(() => {
      root.render(
        <I18nProvider language="zh-CN">
          <OverviewPrBatchDispatchDialog
            selectedRows={selectedRows}
            client={client}
            onModelRowResult={onModelRowResult}
          />
        </I18nProvider>,
      );
    });

    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-pr-batch-trigger]',
    )!;
    expect(trigger.textContent).toContain('批量派发 PR 指令');
    act(() => trigger.click());

    const dialog = document.querySelector<HTMLElement>(
      '[data-web-shell-overview-pr-batch-dialog]',
    )!;
    expect(dialog.textContent).toContain('仅本次会话生效，不改默认模型');
    expect(dialog.textContent).toContain('#101');
    expect(dialog.textContent).toContain('#202');
    expect(dialog.textContent).toContain('#303');
    expect(dialog.textContent).toContain('已跳过：会话忙碌或等待输入');

    // Default template is triple_fix.
    const promptArea = dialog.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-pr-batch-prompt]',
    )!;
    expect(promptArea.value).toContain('处理评论和CI报错和冲突');

    // Switch template to conflict, then customize.
    const conflictBtn = dialog.querySelector<HTMLButtonElement>(
      '[data-web-shell-pr-batch-template="conflict"]',
    )!;
    act(() => conflictBtn.click());
    expect(promptArea.value).toContain('origin/main');
    setInputValue(promptArea, 'Custom PR fix prompt');

    // Pick transient target model.
    const modelSelect = dialog.querySelector<HTMLSelectElement>(
      '[data-web-shell-pr-batch-model]',
    )!;
    setInputValue(modelSelect, TARGET_KEY);

    // Confirm dispatches 2 eligible sessions (303 skipped).
    const confirmBtn = dialog.querySelector<HTMLButtonElement>(
      '[data-web-shell-pr-batch-confirm]',
    )!;
    expect(confirmBtn.textContent).toContain('2');
    await act(async () => {
      confirmBtn.click();
      await Promise.resolve();
    });

    // 101 succeeded, 202 failed on model_switch (fail-closed: prompt not sent for 202).
    expect(promptNonBlocking).toHaveBeenCalledTimes(1);
    expect(promptNonBlocking).toHaveBeenCalledWith(
      '101',
      { prompt: [{ type: 'text', text: 'Custom PR fix prompt' }] },
      expect.any(AbortSignal),
    );
    expect(dialog.textContent).toContain('切模失败，已跳过发送指令');
    expect(
      dialog.querySelector('[data-web-shell-pr-batch-summary]')?.textContent,
    ).toContain('已派发 1/2，失败 1');

    // Retry failed only retries 202.
    switchedIds.add('retry');
    const retryBtn = dialog.querySelector<HTMLButtonElement>(
      '[data-web-shell-pr-batch-retry]',
    )!;
    expect(retryBtn.textContent).toContain('1');
    await act(async () => {
      retryBtn.click();
      await Promise.resolve();
    });

    expect(promptNonBlocking).toHaveBeenCalledTimes(2);
    expect(promptNonBlocking).toHaveBeenLastCalledWith(
      '202',
      { prompt: [{ type: 'text', text: 'Custom PR fix prompt' }] },
      expect.any(AbortSignal),
    );
    expect(setSessionModel).toHaveBeenLastCalledWith(
      '202',
      'target-202',
      undefined,
      { persistDefault: false, modelSwitchGuard: 'next-202' },
    );
    expect(
      dialog.querySelector('[data-web-shell-pr-batch-summary]')?.textContent,
    ).toContain('已派发 2/2，失败 0');
    expect(dialog.querySelector('[data-web-shell-pr-batch-retry]')).toBeNull();
  });

  it('disables confirmation on empty prompt and aborts remaining items while in flight', async () => {
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const promptNonBlocking = vi
      .fn()
      .mockImplementationOnce(
        () => new Promise<void>((resolve) => (releaseFirst = resolve)),
      )
      .mockImplementationOnce(
        () => new Promise<void>((resolve) => (releaseSecond = resolve)),
      )
      .mockResolvedValue({ promptId: 'p3', lastEventId: 3 });
    const client: OverviewPrBatchDispatchClient = {
      promptNonBlocking:
        promptNonBlocking as unknown as OverviewPrBatchDispatchClient['promptNonBlocking'],
    };

    act(() => {
      root.render(
        <I18nProvider language="en">
          <OverviewPrBatchDispatchDialog
            selectedRows={[
              makeModelRow('101'),
              makeModelRow('202'),
              makeModelRow('303'),
            ]}
            client={client}
          />
        </I18nProvider>,
      );
    });

    act(() => {
      document
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-overview-pr-batch-trigger]',
        )!
        .click();
    });

    const dialog = document.querySelector<HTMLElement>(
      '[data-web-shell-overview-pr-batch-dialog]',
    )!;
    const promptArea = dialog.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-pr-batch-prompt]',
    )!;
    const confirmBtn = dialog.querySelector<HTMLButtonElement>(
      '[data-web-shell-pr-batch-confirm]',
    )!;

    setInputValue(promptArea, '   ');
    expect(confirmBtn.disabled).toBe(true);

    setInputValue(promptArea, 'Run checks');
    expect(confirmBtn.disabled).toBe(false);

    await act(async () => {
      confirmBtn.click();
      await Promise.resolve();
    });

    const abortBtn = dialog.querySelector<HTMLButtonElement>(
      '[data-web-shell-pr-batch-abort]',
    )!;
    expect(abortBtn).not.toBeNull();

    await act(async () => {
      abortBtn.click();
      releaseFirst();
      releaseSecond();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(promptNonBlocking).toHaveBeenCalledTimes(2);
    expect(dialog.textContent).toContain('Stopped');
  });

  it('hides the trigger in managed-only mode or when selection is empty', () => {
    const client: OverviewPrBatchDispatchClient = {};
    act(() => {
      root.render(
        <I18nProvider language="en">
          <OverviewPrBatchDispatchDialog
            selectedRows={[makeModelRow('101')]}
            client={client}
            isManagedOnly
          />
        </I18nProvider>,
      );
    });
    expect(
      document.querySelector('[data-web-shell-overview-pr-batch-trigger]'),
    ).toBeNull();
  });

  it('dispatches through promptNonBlocking and renders unconfirmed outcomes without retry', async () => {
    const promptNonBlocking = vi.fn(async (sessionId: string) => {
      if (sessionId === '202') {
        throw Object.assign(new Error('gateway timeout'), { status: 504 });
      }
      return { promptId: 'p1', lastEventId: 1 };
    });
    const client: OverviewPrBatchDispatchClient = {
      promptNonBlocking:
        promptNonBlocking as unknown as OverviewPrBatchDispatchClient['promptNonBlocking'],
    };

    const dialog = renderOpenDialog(client, [
      makeModelRow('101'),
      makeModelRow('202'),
    ]);
    const promptArea = dialog.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-pr-batch-prompt]',
    )!;
    setInputValue(promptArea, 'Run checks');

    const confirmBtn = dialog.querySelector<HTMLButtonElement>(
      '[data-web-shell-pr-batch-confirm]',
    )!;
    await act(async () => {
      confirmBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(promptNonBlocking).toHaveBeenCalledTimes(2);
    expect(promptNonBlocking).toHaveBeenCalledWith(
      '101',
      { prompt: [{ type: 'text', text: 'Run checks' }] },
      expect.any(AbortSignal),
    );
    expect(promptNonBlocking).toHaveBeenCalledWith(
      '202',
      { prompt: [{ type: 'text', text: 'Run checks' }] },
      expect.any(AbortSignal),
    );
    expect(dialog.textContent).toContain('Unconfirmed');
    expect(dialog.textContent).toContain(
      'Prompt delivery unconfirmed; the session may already be running this prompt',
    );
    expect(
      dialog.querySelector('[data-web-shell-pr-batch-summary]')?.textContent,
    ).toBe('1 of 2 dispatched, 0 failed, 1 unconfirmed');
    expect(dialog.querySelector('[data-web-shell-pr-batch-retry]')).toBeNull();
  });

  it('tailors the conflict template per PR with preflight details and output language', async () => {
    const observedAt = new Date().toISOString();
    const makePr = (id: number) => ({
      number: id,
      url: `https://github.com/acme/tools/pull/${id}`,
      state: 'open' as const,
      headRefName: `feat/pr-${id}`,
      baseRefName: 'main',
      activity: { observedAt, headSha: `${id}`.padEnd(40, 'a') },
    });
    const rows = [
      makeModelRow('101', { prs: [makePr(101)] }),
      makeModelRow('202', { prs: [makePr(202)] }),
    ];
    const promptNonBlocking = vi.fn(async () => ({
      promptId: 'p1',
      lastEventId: 1,
    }));
    const getGitConflictPreflight = vi.fn(
      async (options?: { sessionId?: string; baseRef?: string }) => {
        const id = options?.sessionId === '101' ? 101 : 202;
        return {
          status: 'conflicting' as const,
          headSha: `${id}`.padEnd(40, 'a'),
          headRef: `feat/pr-${id}`,
          baseRef: options?.baseRef,
          baseRefRemoteName: 'origin',
          behindCount: id === 101 ? 404 : 12,
          conflictedFiles: [`src/${id}.ts`],
        };
      },
    );
    const workspaceByCwd = vi.fn(() => ({
      workspaceSettings: async () => ({
        settings: [
          { key: 'general.outputLanguage', values: { effective: '中文' } },
        ],
      }),
      workspaceGitRemotes: async () => ({
        available: true,
        remotes: [
          { name: 'origin', fetchUrl: 'https://github.com/acme/tools.git' },
        ],
      }),
      getGitConflictPreflight,
    }));
    const client: OverviewPrBatchDispatchClient = {
      promptNonBlocking:
        promptNonBlocking as unknown as OverviewPrBatchDispatchClient['promptNonBlocking'],
      workspaceByCwd,
    };

    const dialog = renderOpenDialog(client, rows);
    const conflictBtn = dialog.querySelector<HTMLButtonElement>(
      '[data-web-shell-pr-batch-template="conflict"]',
    )!;
    act(() => conflictBtn.click());
    const confirmBtn = dialog.querySelector<HTMLButtonElement>(
      '[data-web-shell-pr-batch-confirm]',
    )!;
    await act(async () => {
      confirmBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(promptNonBlocking).toHaveBeenCalledTimes(2);
    const calls = promptNonBlocking.mock.calls.map(
      ([id, req]) => [id, req.prompt[0].text] as [string, string],
    );
    const prompt101 = calls.find(([id]) => id === '101')![1];
    const prompt202 = calls.find(([id]) => id === '202')![1];
    expect(prompt101).toContain('#101');
    expect(prompt101).toContain('feat/pr-101');
    expect(prompt101).toContain('src/101.ts');
    expect(prompt101).toContain('404');
    expect(prompt101).toContain('本地预检冲突文件清单');
    expect(prompt202).toContain('#202');
    expect(prompt202).toContain('feat/pr-202');
    expect(prompt202).toContain('src/202.ts');
    expect(prompt202).toContain('落后基线 12 个提交');
    expect(prompt101).not.toContain('src/202.ts');
  });

  it('applies the no-owned-PR gate only while the conflict template is selected', () => {
    const rows = [
      makeModelRow('101', {
        prs: [
          {
            number: 988,
            url: 'https://github.com/acme/tools/pull/988',
            state: 'open',
            role: 'verify',
          },
        ],
      }),
    ];
    const dialog = renderOpenDialog({}, rows);
    const confirmBtn = dialog.querySelector<HTMLButtonElement>(
      '[data-web-shell-pr-batch-confirm]',
    )!;
    expect(confirmBtn.disabled).toBe(false);
    expect(confirmBtn.textContent).toContain('1');

    act(() =>
      dialog
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-pr-batch-template="conflict"]',
        )!
        .click(),
    );
    expect(dialog.textContent).toContain(
      'Skipped: no PR owned by this session',
    );
    expect(confirmBtn.disabled).toBe(true);
    expect(confirmBtn.textContent).toContain('0');

    act(() =>
      dialog
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-pr-batch-template="triple_fix"]',
        )!
        .click(),
    );
    expect(dialog.textContent).not.toContain(
      'Skipped: no PR owned by this session',
    );
    expect(confirmBtn.disabled).toBe(false);
    expect(confirmBtn.textContent).toContain('1');
  });
});

describe('OverviewDesktopFilterBar PR sub-filter integration', () => {
  let root: Root;

  beforeEach(() => {
    root = createRoot(document.body.appendChild(document.createElement('div')));
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
  });

  it('shows PR sub-filter bar automatically on prAttention and on demand when PR sessions exist', () => {
    const headSha = 'abcdef1234567890abcdef1234567890abcdef12';
    const observedAt = '2026-12-22T10:00:00.000Z';
    const cards = deriveSessionCards(
      [
        {
          sessionId: 's1',
          workspaceCwd: '/ws',
          prs: [
            {
              number: 1,
              url: 'https://github.com/QwenLM/qwen-code/pull/1',
              state: 'open',
              activity: {
                observedAt,
                headSha,
                mergeable: 'conflicting',
                verification: {
                  status: 'failed',
                  headSha,
                  updatedAt: observedAt,
                },
              },
            },
          ],
        },
      ],
      undefined,
    );

    function Harness() {
      const [statusFilter, setStatusFilter] =
        useState<SessionOverviewFilter>('all');
      const prSub = useOverviewPrSubFilter(cards, statusFilter);
      return (
        <OverviewDesktopFilterBar
          statusFilter={statusFilter}
          onStatusFilterChange={(next) => {
            setStatusFilter(next);
            prSub.reset();
          }}
          filterCounts={{
            all: 1,
            attention: 0,
            error: 0,
            running: 0,
            background: 0,
            prAttention: 1,
            prMerged: 0,
            idle: 1,
          }}
          prSub={prSub}
          groupByParent={false}
          onGroupByParentChange={() => {}}
          groupByStack={false}
          onGroupByStackChange={() => {}}
          stackOnly={false}
          onStackOnlyChange={() => {}}
          isManagedOnly={false}
        />
      );
    }

    act(() => {
      root.render(
        <I18nProvider language="en">
          <Harness />
        </I18nProvider>,
      );
    });

    // Hidden by default on 'all' filter to avoid visual noise.
    expect(
      document.querySelector('[data-web-shell-overview-pr-subfilter-bar]'),
    ).toBeNull();

    // Clicking the PR filters toggle opens the sub-filter bar.
    const toggle = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-pr-subfilter-toggle]',
    )!;
    act(() => toggle.click());
    expect(
      document.querySelector('[data-web-shell-overview-pr-subfilter-bar]'),
    ).not.toBeNull();

    // Both conflict and failingVerification have count 1 and are enabled; failingCi is 0 and disabled.
    const verifyChip = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-pr-subfilter="failingVerification"]',
    )!;
    const ciChip = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-pr-subfilter="failingCi"]',
    )!;
    expect(verifyChip.disabled).toBe(false);
    expect(ciChip.disabled).toBe(true);
    act(() => verifyChip.click());
    expect(verifyChip.getAttribute('aria-pressed')).toBe('true');

    // Switching to prAttention keeps sub-filter bar visible and resets selection to 'all'.
    const prAttentionBtn = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-filter="prAttention"]',
    )!;
    act(() => prAttentionBtn.click());
    expect(
      document.querySelector('[data-web-shell-overview-pr-subfilter-bar]'),
    ).not.toBeNull();
    expect(
      document
        .querySelector('[data-web-shell-overview-pr-subfilter="all"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
  });

  it('keeps the active PR sub-filter bar visible after the last open PR disappears so it can be reset', () => {
    const headSha = 'abcdef1234567890abcdef1234567890abcdef12';
    const observedAt = '2026-12-22T10:00:00.000Z';
    const openCards = [
      makeModelRow('101', {
        prs: [
          {
            number: 1,
            url: 'https://github.com/QwenLM/qwen-code/pull/1',
            state: 'open',
            activity: {
              observedAt,
              headSha,
              mergeable: 'conflicting',
              verification: {
                status: 'failed',
                headSha,
                updatedAt: observedAt,
              },
            },
          },
        ],
      }).card,
    ];
    const closedCards = [
      makeModelRow('101', {
        prs: [
          {
            number: 1,
            url: 'https://github.com/QwenLM/qwen-code/pull/1',
            state: 'merged',
          },
        ],
      }).card,
    ];

    function Harness({ cards }: { cards: typeof openCards }) {
      const [statusFilter, setStatusFilter] =
        useState<SessionOverviewFilter>('all');
      const prSub = useOverviewPrSubFilter(cards, statusFilter);
      return (
        <OverviewDesktopFilterBar
          statusFilter={statusFilter}
          onStatusFilterChange={setStatusFilter}
          filterCounts={{
            all: cards.length,
            attention: 0,
            error: 0,
            running: 0,
            background: 0,
            prAttention: 0,
            prMerged: 0,
            idle: 0,
          }}
          prSub={prSub}
          groupByParent={false}
          onGroupByParentChange={() => {}}
          groupByStack={false}
          onGroupByStackChange={() => {}}
          stackOnly={false}
          onStackOnlyChange={() => {}}
          isManagedOnly={false}
        />
      );
    }

    act(() => {
      root.render(
        <I18nProvider language="en">
          <Harness cards={openCards} />
        </I18nProvider>,
      );
    });
    const toggle = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-pr-subfilter-toggle]',
    )!;
    expect(toggle).not.toBeNull();
    act(() => toggle.click());
    const verifyChip = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-pr-subfilter="failingVerification"]',
    )!;
    act(() => verifyChip.click());
    expect(verifyChip.getAttribute('aria-pressed')).toBe('true');

    act(() => {
      root.render(
        <I18nProvider language="en">
          <Harness cards={closedCards} />
        </I18nProvider>,
      );
    });
    expect(
      document.querySelector('[data-web-shell-overview-pr-subfilter-bar]'),
    ).not.toBeNull();
    const allChip = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-pr-subfilter="all"]',
    )!;
    expect(allChip.disabled).toBe(false);
    act(() => allChip.click());
    expect(
      document.querySelector('[data-web-shell-overview-pr-subfilter-bar]'),
    ).toBeNull();
  });

  it('narrows PR sub-filter counts to cards matching an active triage filter', () => {
    const headSha = 'abcdef1234567890abcdef1234567890abcdef12';
    const observedAt = '2026-12-22T10:00:00.000Z';
    const pr = {
      number: 1,
      url: 'https://github.com/QwenLM/qwen-code/pull/1',
      state: 'open' as const,
      activity: {
        observedAt,
        headSha,
        mergeable: 'conflicting' as const,
        verification: {
          status: 'failed' as const,
          headSha,
          updatedAt: observedAt,
        },
      },
    };
    const prAttentionCard = makeModelRow('101', { prs: [pr] }).card;
    const errorCard = makeModelRow('102', { status: 'error', prs: [pr] }).card;
    const cards = [prAttentionCard, errorCard];

    function Harness({
      triageFilter,
    }: {
      triageFilter: OverviewTriageFilter | null;
    }) {
      const prSub = useOverviewPrSubFilter(cards, 'all', triageFilter);
      return <OverviewPrSubFilterBar state={prSub} />;
    }

    const renderWith = (triageFilter: OverviewTriageFilter | null) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <Harness triageFilter={triageFilter} />
          </I18nProvider>,
        );
      });
      return document.querySelector<HTMLButtonElement>(
        '[data-web-shell-overview-pr-subfilter="conflict"]',
      )!;
    };

    expect(renderWith(null).textContent).toContain('2');
    expect(renderWith('error').textContent).toContain('1');
  });
});
