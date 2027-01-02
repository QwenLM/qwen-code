// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionPrInfo,
  DaemonSessionPrMergeInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { MergePrDialog } from './MergePrDialog';
import { SessionDetailsContent } from './SessionDetailsTooltip';
import type { SessionPrMergeHandlers } from './session-pr-actions';

const headSha = 'a'.repeat(40);

function makePr(
  overrides: Partial<DaemonSessionPrInfo> = {},
): DaemonSessionPrInfo {
  const now = new Date().toISOString();
  return {
    number: 42,
    url: 'https://github.com/QwenLM/qwen-code/pull/42',
    state: 'open',
    activity: {
      observedAt: now,
      commentsObservedAt: now,
      headSha,
      mergeable: 'mergeable',
      mergeStateStatus: 'clean',
      checks: 'passing',
      reviewDecision: 'approved',
    },
    ...overrides,
  };
}

function makeMergeInfo(
  overrides: Partial<DaemonSessionPrMergeInfo> = {},
): DaemonSessionPrMergeInfo {
  return {
    state: 'open',
    isDraft: false,
    title: 'feat(web-shell): add PR merge dialog',
    headSha,
    headRefName: 'feat/pr-merge',
    baseRefName: 'main',
    mergeable: 'mergeable',
    mergeStateStatus: 'clean',
    allowedMergeMethods: ['squash', 'merge', 'rebase'],
    autoMergeAllowed: true,
    autoMergeRequest: null,
    viewerLogin: 'wenshao',
    ...overrides,
  };
}

function setInputValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('MergePrDialog', () => {
  const roots: Root[] = [];

  beforeEach(() => {
    (
      globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    while (roots.length > 0) {
      const root = roots.pop()!;
      act(() => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  function renderDialog(options?: {
    pr?: DaemonSessionPrInfo;
    mergeInfo?: DaemonSessionPrMergeInfo;
    handlers?: Partial<SessionPrMergeHandlers>;
    onOpenChange?: (open: boolean) => void;
    onActionCompleted?: (outcome: {
      action: 'merged' | 'auto_merge_enabled' | 'auto_merge_disabled';
      method?: 'merge' | 'squash' | 'rebase';
      pr?: DaemonSessionPrInfo;
    }) => void;
    language?: 'en' | 'zh-CN';
  }) {
    const container = document.createElement('div');
    const portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
    const root = createRoot(container);
    roots.push(root);
    const pr = options?.pr ?? makePr();
    const handlers: SessionPrMergeHandlers = {
      getMergeInfo: vi.fn(async () => options?.mergeInfo ?? makeMergeInfo()),
      merge: vi.fn(async () => ({
        merged: true,
        method: 'squash',
        sha: 'b'.repeat(40),
        message: 'Merged.',
        pr: { ...pr, state: 'merged' },
      })),
      enableAutoMerge: vi.fn(async () => ({
        autoMergeEnabled: true,
        method: 'squash',
        enabledAt: '2026-12-15T12:10:00Z',
        pr,
      })),
      disableAutoMerge: vi.fn(async () => ({
        autoMergeDisabled: true,
        pr,
      })),
      ...options?.handlers,
    };
    const onOpenChange = options?.onOpenChange ?? vi.fn();
    const onActionCompleted = options?.onActionCompleted ?? vi.fn();
    const render = (nextPr = pr) => {
      act(() => {
        root.render(
          <I18nProvider language={options?.language ?? 'en'}>
            <WebShellPortalRootContext.Provider value={portalRoot}>
              <MergePrDialog
                open
                onOpenChange={onOpenChange}
                pr={nextPr}
                mergeActions={handlers}
                onActionCompleted={onActionCompleted}
              />
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        );
      });
    };
    render();
    return { portalRoot, handlers, onOpenChange, onActionCompleted, render };
  }

  it.each(['feat/\u200bchild', 'feat/\u3164child'])(
    'still identifies a safe merge destination when the head is unsafe: %j',
    async (headRefName) => {
      const { portalRoot } = renderDialog({
        mergeInfo: makeMergeInfo({
          headRefName,
          baseRefName: 'main',
        }),
      });
      await act(async () => {
        await Promise.resolve();
      });
      const summary = portalRoot.querySelector(
        '[data-web-shell-merge-pr-summary]',
      )?.textContent;
      expect(summary).toContain('→ main');
      expect(summary).not.toContain('child');
    },
  );

  it.each(['feat/\u200fparent', 'feat/\u3164parent'])(
    'does not render a misleading ref summary with invisible refs: %j',
    async (baseRefName) => {
      const { portalRoot } = renderDialog({
        mergeInfo: makeMergeInfo({ baseRefName }),
      });
      await act(async () => {
        await Promise.resolve();
      });
      const summary = portalRoot.querySelector(
        '[data-web-shell-merge-pr-summary]',
      );
      expect(summary?.textContent).toContain(
        'feat(web-shell): add PR merge dialog',
      );
      expect(summary?.textContent).not.toContain(baseRefName);
    },
  );

  it('loads merge info, defaults to squash, hides commit fields for rebase, and submits immediate merge', async () => {
    const { portalRoot, handlers, onOpenChange, onActionCompleted } =
      renderDialog();
    await act(async () => {
      await Promise.resolve();
    });

    const dialog = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-merge-pr-dialog="42"]',
    )!;
    expect(dialog).not.toBeNull();
    expect(dialog.className).toContain(
      'z-[calc(var(--web-shell-popover-z-index,1000)+1)]',
    );
    expect(dialog.textContent).toContain(
      'feat(web-shell): add PR merge dialog',
    );
    expect(dialog.textContent).toContain('feat/pr-merge → main');
    expect(dialog.textContent).toContain('wenshao');

    const squashBtn = dialog.querySelector<HTMLButtonElement>(
      '[data-web-shell-merge-method="squash"]',
    )!;
    const rebaseBtn = dialog.querySelector<HTMLButtonElement>(
      '[data-web-shell-merge-method="rebase"]',
    )!;
    expect(squashBtn.getAttribute('aria-checked')).toBe('true');

    // Switching to rebase hides custom commit fields.
    act(() => {
      rebaseBtn.click();
    });
    expect(
      dialog.querySelector('[data-web-shell-merge-commit-title]'),
    ).toBeNull();

    // Switch back to squash and supply custom commit title.
    act(() => {
      squashBtn.click();
    });
    const titleInput = dialog.querySelector<HTMLInputElement>(
      '[data-web-shell-merge-commit-title]',
    )!;
    act(() => {
      setInputValue(titleInput, 'Ship PR #42');
    });

    const submit = dialog.querySelector<HTMLButtonElement>(
      '[data-web-shell-merge-pr-submit]',
    )!;
    await act(async () => {
      submit.click();
      await Promise.resolve();
    });

    expect(handlers.merge).toHaveBeenCalledWith(
      expect.objectContaining({ number: 42 }),
      {
        method: 'squash',
        expectedHeadSha: headSha,
        commitTitle: 'Ship PR #42',
      },
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onActionCompleted).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'merged',
        method: 'squash',
      }),
    );
  });

  it('enables and disables auto-merge cleanly and respects repository autoMergeAllowed', async () => {
    const blocked = renderDialog({
      mergeInfo: makeMergeInfo({
        mergeStateStatus: 'blocked',
        allowedMergeMethods: ['merge'],
      }),
    });
    await act(async () => {
      await Promise.resolve();
    });
    const enableBtn = blocked.portalRoot.querySelector<HTMLButtonElement>(
      '[data-web-shell-merge-pr-enable-auto]',
    )!;
    expect(enableBtn).not.toBeNull();
    expect(enableBtn.disabled).toBe(false);
    expect(
      blocked.portalRoot.querySelector(
        '[data-web-shell-merge-pr-blocked-hint]',
      ),
    ).not.toBeNull();

    await act(async () => {
      enableBtn.click();
      await Promise.resolve();
    });
    expect(blocked.handlers.enableAutoMerge).toHaveBeenCalledWith(
      expect.objectContaining({ number: 42 }),
      { method: 'merge', expectedHeadSha: headSha },
    );
    expect(blocked.onActionCompleted).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'auto_merge_enabled' }),
    );

    const activeAuto = renderDialog({
      mergeInfo: makeMergeInfo({
        autoMergeRequest: {
          enabledAt: '2026-12-15T12:00:00Z',
          mergeMethod: 'squash',
          enabledBy: 'wenshao',
        },
      }),
    });
    await act(async () => {
      await Promise.resolve();
    });
    const disableBtn = activeAuto.portalRoot.querySelector<HTMLButtonElement>(
      '[data-web-shell-merge-pr-disable-auto]',
    )!;
    expect(disableBtn).not.toBeNull();
    expect(
      activeAuto.portalRoot.querySelector(
        '[data-web-shell-merge-pr-enable-auto]',
      ),
    ).toBeNull();
    await act(async () => {
      disableBtn.click();
      await Promise.resolve();
    });
    expect(activeAuto.handlers.disableAutoMerge).toHaveBeenCalledTimes(1);
    expect(activeAuto.onActionCompleted).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'auto_merge_disabled' }),
    );
  });

  it('shows dedicated unstable hint and hides Enable auto-merge on unstable, clean, and has_hooks PRs while keeping it for behind and unknown', async () => {
    const unstable = renderDialog({
      mergeInfo: makeMergeInfo({ mergeStateStatus: 'unstable' }),
    });
    await act(async () => {
      await Promise.resolve();
    });
    const unstableHint = unstable.portalRoot.querySelector(
      '[data-web-shell-merge-pr-unstable-hint]',
    );
    expect(unstableHint).not.toBeNull();
    expect(unstableHint?.textContent).toContain('non-required checks');
    expect(
      unstable.portalRoot.querySelector(
        '[data-web-shell-merge-pr-blocked-hint]',
      ),
    ).toBeNull();
    expect(
      unstable.portalRoot.querySelector(
        '[data-web-shell-merge-pr-enable-auto]',
      ),
    ).toBeNull();
    expect(
      unstable.portalRoot.querySelector<HTMLButtonElement>(
        '[data-web-shell-merge-pr-submit]',
      )?.disabled,
    ).toBe(false);

    for (const status of ['clean', 'has_hooks'] as const) {
      const ready = renderDialog({
        mergeInfo: makeMergeInfo({ mergeStateStatus: status }),
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(
        ready.portalRoot.querySelector('[data-web-shell-merge-pr-enable-auto]'),
      ).toBeNull();
      expect(
        ready.portalRoot.querySelector(
          '[data-web-shell-merge-pr-unstable-hint]',
        ),
      ).toBeNull();
      expect(
        ready.portalRoot.querySelector(
          '[data-web-shell-merge-pr-blocked-hint]',
        ),
      ).toBeNull();
      expect(
        ready.portalRoot.querySelector<HTMLButtonElement>(
          '[data-web-shell-merge-pr-submit]',
        )?.disabled,
      ).toBe(false);
    }

    const behind = renderDialog({
      mergeInfo: makeMergeInfo({ mergeStateStatus: 'behind' }),
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      behind.portalRoot.querySelector('[data-web-shell-merge-pr-blocked-hint]'),
    ).not.toBeNull();
    expect(
      behind.portalRoot.querySelector<HTMLButtonElement>(
        '[data-web-shell-merge-pr-enable-auto]',
      )?.disabled,
    ).toBe(false);

    const unknown = renderDialog({
      mergeInfo: makeMergeInfo({ mergeStateStatus: 'unknown' }),
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      unknown.portalRoot.querySelector<HTMLButtonElement>(
        '[data-web-shell-merge-pr-enable-auto]',
      )?.disabled,
    ).toBe(false);

    const unstableZh = renderDialog({
      language: 'zh-CN',
      mergeInfo: makeMergeInfo({ mergeStateStatus: 'unstable' }),
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      unstableZh.portalRoot.querySelector(
        '[data-web-shell-merge-pr-unstable-hint]',
      )?.textContent,
    ).toContain('非必需检查');

    const draftByStatus = renderDialog({
      mergeInfo: makeMergeInfo({
        isDraft: false,
        mergeStateStatus: 'draft',
      }),
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      draftByStatus.portalRoot.querySelector(
        '[data-web-shell-merge-pr-draft-hint]',
      ),
    ).not.toBeNull();
    expect(
      draftByStatus.portalRoot.querySelector<HTMLButtonElement>(
        '[data-web-shell-merge-pr-submit]',
      )?.disabled,
    ).toBe(true);
    expect(
      draftByStatus.portalRoot.querySelector<HTMLButtonElement>(
        '[data-web-shell-merge-pr-enable-auto]',
      )?.disabled,
    ).toBe(true);
  });

  it('keeps Enable auto-merge available on merge queue branches and suppresses unstable hint when auto-merge is already enabled', async () => {
    for (const status of ['clean', 'has_hooks'] as const) {
      const queueReady = renderDialog({
        mergeInfo: makeMergeInfo({
          mergeStateStatus: status,
          isMergeQueueEnabled: true,
        }),
      });
      await act(async () => {
        await Promise.resolve();
      });
      const enableAuto = queueReady.portalRoot.querySelector<HTMLButtonElement>(
        '[data-web-shell-merge-pr-enable-auto]',
      );
      expect(enableAuto).not.toBeNull();
      expect(enableAuto?.disabled).toBe(false);
      expect(
        queueReady.portalRoot.querySelector(
          '[data-web-shell-merge-pr-unstable-hint]',
        ),
      ).toBeNull();
    }

    const queueClean = renderDialog({
      mergeInfo: makeMergeInfo({
        mergeStateStatus: 'clean',
        isMergeQueueEnabled: true,
      }),
    });
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      queueClean.portalRoot
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-merge-pr-enable-auto]',
        )!
        .click();
      await Promise.resolve();
    });
    expect(queueClean.handlers.enableAutoMerge).toHaveBeenCalledWith(
      expect.objectContaining({ number: 42 }),
      { method: 'squash', expectedHeadSha: headSha },
    );

    const queueUnstable = renderDialog({
      mergeInfo: makeMergeInfo({
        mergeStateStatus: 'unstable',
        isMergeQueueEnabled: true,
      }),
    });
    await act(async () => {
      await Promise.resolve();
    });
    const queueUnstableBtn =
      queueUnstable.portalRoot.querySelector<HTMLButtonElement>(
        '[data-web-shell-merge-pr-enable-auto]',
      );
    expect(queueUnstableBtn).not.toBeNull();
    expect(queueUnstableBtn?.disabled).toBe(false);
    const queueUnstableHint = queueUnstable.portalRoot.querySelector(
      '[data-web-shell-merge-pr-unstable-hint]',
    );
    expect(queueUnstableHint?.textContent).toContain('merge queue');
    expect(
      queueUnstable.portalRoot.querySelector(
        '[data-web-shell-merge-pr-blocked-hint]',
      ),
    ).toBeNull();

    const queueUnstableZh = renderDialog({
      language: 'zh-CN',
      mergeInfo: makeMergeInfo({
        mergeStateStatus: 'unstable',
        isMergeQueueEnabled: true,
      }),
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      queueUnstableZh.portalRoot.querySelector(
        '[data-web-shell-merge-pr-unstable-hint]',
      )?.textContent,
    ).toContain('合并队列');

    // Repository-level auto-merge disabled: no button; repo-disabled notice
    // renders instead of queue/state hints recommending enabling auto-merge.
    for (const status of ['clean', 'unstable'] as const) {
      const repoDisabled = renderDialog({
        mergeInfo: makeMergeInfo({
          mergeStateStatus: status,
          isMergeQueueEnabled: true,
          autoMergeAllowed: false,
        }),
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(
        repoDisabled.portalRoot.querySelector(
          '[data-web-shell-merge-pr-enable-auto]',
        ),
      ).toBeNull();
      expect(
        repoDisabled.portalRoot.querySelector(
          '[data-web-shell-merge-pr-auto-unavailable]',
        ),
      ).not.toBeNull();
      expect(
        repoDisabled.portalRoot.querySelector(
          '[data-web-shell-merge-pr-unstable-hint]',
        ),
      ).toBeNull();
    }

    // P3: With auto-merge already enabled, the unstable hint must not say
    // "Auto-merge is unavailable in this state".
    const alreadyEnabled = renderDialog({
      mergeInfo: makeMergeInfo({
        mergeStateStatus: 'unstable',
        autoMergeRequest: {
          enabledAt: '2026-12-20T00:00:00Z',
          mergeMethod: 'squash',
        },
      }),
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      alreadyEnabled.portalRoot.querySelector(
        '[data-web-shell-merge-pr-auto-active]',
      ),
    ).not.toBeNull();
    expect(
      alreadyEnabled.portalRoot.querySelector(
        '[data-web-shell-merge-pr-unstable-hint]',
      ),
    ).toBeNull();

    const queueAlreadyEnabled = renderDialog({
      mergeInfo: makeMergeInfo({
        mergeStateStatus: 'unstable',
        isMergeQueueEnabled: true,
        autoMergeRequest: {
          enabledAt: '2026-12-20T00:00:00Z',
          mergeMethod: 'squash',
        },
      }),
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      queueAlreadyEnabled.portalRoot.querySelector(
        '[data-web-shell-merge-pr-unstable-hint]',
      ),
    ).toBeNull();
  });

  it('pre-fills GitHub default commit title and description, switches on method change until edited, omits untouched defaults, and sends empty commitMessage when cleared', async () => {
    const defaultCommitMessages = {
      squash: {
        title: 'feat(web-shell): add PR merge dialog (#42)',
        message:
          '* feat: initial commit\n\nCo-authored-by: Qwen-Coder <qwen@example.com>',
      },
      merge: {
        title: 'Merge pull request #42 from wenshao/feat/pr-merge',
        message: 'feat(web-shell): add PR merge dialog',
      },
    };

    // 1) Pre-filled on load; switching methods updates unedited fields; untouched submit omits overrides.
    const untouched = renderDialog({
      mergeInfo: makeMergeInfo({ defaultCommitMessages }),
    });
    await act(async () => {
      await Promise.resolve();
    });
    const titleEl = untouched.portalRoot.querySelector<HTMLInputElement>(
      '[data-web-shell-merge-commit-title]',
    )!;
    const msgEl = untouched.portalRoot.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-merge-commit-message]',
    )!;
    expect(titleEl.value).toBe('feat(web-shell): add PR merge dialog (#42)');
    expect(msgEl.value).toBe(
      '* feat: initial commit\n\nCo-authored-by: Qwen-Coder <qwen@example.com>',
    );
    expect(msgEl.rows).toBe(4);

    // Editing title and reverting back to the default restores auto-sync on method switch.
    act(() => {
      setInputValue(titleEl, 'Temporary edit');
      setInputValue(titleEl, 'feat(web-shell): add PR merge dialog (#42)');
    });

    // Switch to merge commit -> defaults switch automatically.
    const mergeMethodBtn =
      untouched.portalRoot.querySelector<HTMLButtonElement>(
        '[data-web-shell-merge-method="merge"]',
      )!;
    act(() => {
      mergeMethodBtn.click();
    });
    expect(titleEl.value).toBe(
      'Merge pull request #42 from wenshao/feat/pr-merge',
    );
    expect(msgEl.value).toBe('feat(web-shell): add PR merge dialog');
    expect(msgEl.rows).toBe(2);

    // Submitting without edits omits commitTitle and commitMessage.
    const submitBtn = untouched.portalRoot.querySelector<HTMLButtonElement>(
      '[data-web-shell-merge-pr-submit]',
    )!;
    await act(async () => {
      submitBtn.click();
      await Promise.resolve();
    });
    expect(untouched.handlers.merge).toHaveBeenCalledWith(
      expect.objectContaining({ number: 42 }),
      { method: 'merge', expectedHeadSha: headSha },
    );

    // 2) Manual title edit is preserved across method switch while untouched message updates;
    //    clearing a non-empty pre-filled description explicitly sends commitMessage: ''.
    const edited = renderDialog({
      mergeInfo: makeMergeInfo({ defaultCommitMessages }),
    });
    await act(async () => {
      await Promise.resolve();
    });
    const editedTitle = edited.portalRoot.querySelector<HTMLInputElement>(
      '[data-web-shell-merge-commit-title]',
    )!;
    const editedMsg = edited.portalRoot.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-merge-commit-message]',
    )!;
    act(() => {
      setInputValue(editedTitle, 'Custom headline');
    });
    act(() => {
      edited.portalRoot
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-merge-method="merge"]',
        )!
        .click();
    });
    expect(editedTitle.value).toBe('Custom headline');
    expect(editedMsg.value).toBe('feat(web-shell): add PR merge dialog');

    act(() => {
      setInputValue(editedMsg, '');
    });
    await act(async () => {
      edited.portalRoot
        .querySelector<HTMLButtonElement>('[data-web-shell-merge-pr-submit]')!
        .click();
      await Promise.resolve();
    });
    expect(edited.handlers.merge).toHaveBeenCalledWith(
      expect.objectContaining({ number: 42 }),
      {
        method: 'merge',
        expectedHeadSha: headSha,
        commitTitle: 'Custom headline',
        commitMessage: '',
      },
    );

    // 3) Truncated preview shows hint, omits commitMessage when untouched, and hides hint once edited.
    const truncated = renderDialog({
      mergeInfo: makeMergeInfo({
        defaultCommitMessages: {
          squash: {
            title: 'feat: huge PR (#42)',
            message: 'x'.repeat(4000),
            messageTruncated: true,
          },
        },
      }),
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      truncated.portalRoot.querySelector(
        '[data-web-shell-merge-commit-message-truncated]',
      ),
    ).not.toBeNull();
    await act(async () => {
      truncated.portalRoot
        .querySelector<HTMLButtonElement>('[data-web-shell-merge-pr-submit]')!
        .click();
      await Promise.resolve();
    });
    expect(truncated.handlers.merge).toHaveBeenCalledWith(
      expect.objectContaining({ number: 42 }),
      { method: 'squash', expectedHeadSha: headSha },
    );

    const truncatedEdit = renderDialog({
      mergeInfo: makeMergeInfo({
        defaultCommitMessages: {
          squash: {
            title: 'feat: huge PR (#42)',
            message: 'x'.repeat(4000),
            messageTruncated: true,
          },
        },
      }),
    });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      setInputValue(
        truncatedEdit.portalRoot.querySelector<HTMLTextAreaElement>(
          '[data-web-shell-merge-commit-message]',
        )!,
        'Short clean summary',
      );
    });
    expect(
      truncatedEdit.portalRoot.querySelector(
        '[data-web-shell-merge-commit-message-truncated]',
      ),
    ).toBeNull();
    await act(async () => {
      truncatedEdit.portalRoot
        .querySelector<HTMLButtonElement>('[data-web-shell-merge-pr-submit]')!
        .click();
      await Promise.resolve();
    });
    expect(truncatedEdit.handlers.merge).toHaveBeenCalledWith(
      expect.objectContaining({ number: 42 }),
      {
        method: 'squash',
        expectedHeadSha: headSha,
        commitMessage: 'Short clean summary',
      },
    );

    // 4) Reverting an edit on a truncated preview restores the hint, omits commitMessage,
    //    and restores method-switch sync for both Merge now and Enable auto-merge, while
    //    explicitly clearing the truncated preview still sends commitMessage: ''.
    const truncatedPreview = 'x'.repeat(4000);
    const truncatedWithMergeDefault = {
      squash: {
        title: 'feat: huge PR (#42)',
        message: truncatedPreview,
        messageTruncated: true,
      },
      merge: {
        title: 'Merge pull request #42 from wenshao/feat/pr-merge',
        message: 'Short merge commit description',
      },
    };

    for (const actionKind of ['merge', 'auto_merge'] as const) {
      const submitSelector =
        actionKind === 'merge'
          ? '[data-web-shell-merge-pr-submit]'
          : '[data-web-shell-merge-pr-enable-auto]';

      // Direct submit after edit -> revert to truncated preview.
      const revertDirect = renderDialog({
        mergeInfo: makeMergeInfo({
          mergeStateStatus: actionKind === 'merge' ? 'clean' : 'blocked',
          defaultCommitMessages: truncatedWithMergeDefault,
        }),
      });
      await act(async () => {
        await Promise.resolve();
      });
      const msgDirect =
        revertDirect.portalRoot.querySelector<HTMLTextAreaElement>(
          '[data-web-shell-merge-commit-message]',
        )!;
      act(() => {
        setInputValue(msgDirect, truncatedPreview.slice(0, -1));
      });
      expect(
        revertDirect.portalRoot.querySelector(
          '[data-web-shell-merge-commit-message-truncated]',
        ),
      ).toBeNull();
      act(() => {
        setInputValue(msgDirect, truncatedPreview);
      });
      expect(
        revertDirect.portalRoot.querySelector(
          '[data-web-shell-merge-commit-message-truncated]',
        ),
      ).not.toBeNull();
      await act(async () => {
        revertDirect.portalRoot
          .querySelector<HTMLButtonElement>(submitSelector)!
          .click();
        await Promise.resolve();
      });
      const directSpy =
        actionKind === 'merge'
          ? revertDirect.handlers.merge
          : revertDirect.handlers.enableAutoMerge;
      expect(directSpy).toHaveBeenCalledWith(
        expect.objectContaining({ number: 42 }),
        { method: 'squash', expectedHeadSha: headSha },
      );

      // Switch to Merge commit after edit -> revert to truncated Squash preview.
      const revertSwitch = renderDialog({
        mergeInfo: makeMergeInfo({
          mergeStateStatus: actionKind === 'merge' ? 'clean' : 'blocked',
          defaultCommitMessages: truncatedWithMergeDefault,
        }),
      });
      await act(async () => {
        await Promise.resolve();
      });
      const titleSwitch =
        revertSwitch.portalRoot.querySelector<HTMLInputElement>(
          '[data-web-shell-merge-commit-title]',
        )!;
      const msgSwitch =
        revertSwitch.portalRoot.querySelector<HTMLTextAreaElement>(
          '[data-web-shell-merge-commit-message]',
        )!;
      act(() => {
        setInputValue(msgSwitch, truncatedPreview.slice(0, -1));
        setInputValue(msgSwitch, truncatedPreview);
      });
      act(() => {
        revertSwitch.portalRoot
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-merge-method="merge"]',
          )!
          .click();
      });
      expect(titleSwitch.value).toBe(
        'Merge pull request #42 from wenshao/feat/pr-merge',
      );
      expect(msgSwitch.value).toBe('Short merge commit description');
      expect(
        revertSwitch.portalRoot.querySelector(
          '[data-web-shell-merge-commit-message-truncated]',
        ),
      ).toBeNull();
      await act(async () => {
        revertSwitch.portalRoot
          .querySelector<HTMLButtonElement>(submitSelector)!
          .click();
        await Promise.resolve();
      });
      const switchSpy =
        actionKind === 'merge'
          ? revertSwitch.handlers.merge
          : revertSwitch.handlers.enableAutoMerge;
      expect(switchSpy).toHaveBeenCalledWith(
        expect.objectContaining({ number: 42 }),
        { method: 'merge', expectedHeadSha: headSha },
      );
    }

    // Explicitly clearing a truncated preview still sends commitMessage: ''.
    const truncatedClear = renderDialog({
      mergeInfo: makeMergeInfo({
        defaultCommitMessages: truncatedWithMergeDefault,
      }),
    });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      setInputValue(
        truncatedClear.portalRoot.querySelector<HTMLTextAreaElement>(
          '[data-web-shell-merge-commit-message]',
        )!,
        '',
      );
    });
    expect(
      truncatedClear.portalRoot.querySelector(
        '[data-web-shell-merge-commit-message-truncated]',
      ),
    ).toBeNull();
    await act(async () => {
      truncatedClear.portalRoot
        .querySelector<HTMLButtonElement>('[data-web-shell-merge-pr-submit]')!
        .click();
      await Promise.resolve();
    });
    expect(truncatedClear.handlers.merge).toHaveBeenCalledWith(
      expect.objectContaining({ number: 42 }),
      {
        method: 'squash',
        expectedHeadSha: headSha,
        commitMessage: '',
      },
    );
  });

  it('disables merge and auto-merge on draft or conflicting PRs and preserves input across parent re-renders', async () => {
    const draft = renderDialog({
      mergeInfo: makeMergeInfo({ isDraft: true }),
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      draft.portalRoot.querySelector<HTMLButtonElement>(
        '[data-web-shell-merge-pr-submit]',
      )?.disabled,
    ).toBe(true);
    expect(
      draft.portalRoot.querySelector<HTMLButtonElement>(
        '[data-web-shell-merge-pr-enable-auto]',
      )?.disabled,
    ).toBe(true);

    const conflicting = renderDialog({
      mergeInfo: makeMergeInfo({
        mergeable: 'conflicting',
        mergeStateStatus: 'dirty',
      }),
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      conflicting.portalRoot.querySelector(
        '[data-web-shell-merge-pr-conflict-hint]',
      ),
    ).not.toBeNull();
    expect(
      conflicting.portalRoot.querySelector<HTMLButtonElement>(
        '[data-web-shell-merge-pr-submit]',
      )?.disabled,
    ).toBe(true);
    expect(
      conflicting.portalRoot.querySelector<HTMLButtonElement>(
        '[data-web-shell-merge-pr-enable-auto]',
      )?.disabled,
    ).toBe(true);

    const open = renderDialog({
      mergeInfo: makeMergeInfo({ autoMergeAllowed: false }),
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      open.portalRoot.querySelector(
        '[data-web-shell-merge-pr-auto-unavailable]',
      ),
    ).not.toBeNull();
    const titleInput = open.portalRoot.querySelector<HTMLInputElement>(
      '[data-web-shell-merge-commit-title]',
    )!;
    act(() => {
      setInputValue(titleInput, 'Keep me across refresh');
    });
    open.render(
      makePr({ activity: { observedAt: '2026-12-15T12:05:00Z', headSha } }),
    );
    expect(open.handlers.getMergeInfo).toHaveBeenCalledTimes(1);
    expect(
      open.portalRoot.querySelector<HTMLInputElement>(
        '[data-web-shell-merge-commit-title]',
      )?.value,
    ).toBe('Keep me across refresh');
  });

  it('renders localized Chinese copy and retry flow on load error', async () => {
    const getMergeInfo = vi
      .fn<SessionPrMergeHandlers['getMergeInfo']>()
      .mockRejectedValueOnce(new Error('HTTP 503'))
      .mockResolvedValueOnce(makeMergeInfo({ state: 'merged' }));
    const { portalRoot } = renderDialog({
      language: 'zh-CN',
      handlers: { getMergeInfo },
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      portalRoot.querySelector('[data-web-shell-merge-pr-load-error]')
        ?.textContent,
    ).toContain('无法加载合并状态');
    const retryBtn = portalRoot.querySelector<HTMLButtonElement>(
      '[data-web-shell-merge-pr-load-error] button',
    )!;
    await act(async () => {
      retryBtn.click();
      await Promise.resolve();
    });
    expect(
      portalRoot.querySelector('[data-web-shell-merge-pr-terminal]')
        ?.textContent,
    ).toContain('已合并或已关闭');
  });

  it('shows inline Merge button in SessionDetailsContent only when PR is ready and merge capability is wired', async () => {
    const container = document.createElement('div');
    const portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
    const root = createRoot(container);
    roots.push(root);

    const readyPr = makePr();
    const blockedPr = makePr({
      number: 43,
      url: 'https://github.com/QwenLM/qwen-code/pull/43',
      activity: {
        observedAt: '2026-12-15T12:00:00Z',
        headSha,
        mergeable: 'mergeable',
        mergeStateStatus: 'blocked',
        checks: 'pending',
        reviewDecision: 'review_required',
      },
    });
    const session: DaemonSessionSummary = {
      sessionId: 'sess-merge-inline',
      displayName: 'Merge Inline Session',
      workspaceCwd: '/work/primary',
      prs: [readyPr, blockedPr],
    };
    const mergeHandlers: SessionPrMergeHandlers = {
      getMergeInfo: vi.fn(async () => makeMergeInfo()),
      merge: vi.fn(async () => ({
        merged: true,
        method: 'squash',
        message: 'Merged.',
        pr: { ...readyPr, state: 'merged' },
      })),
      enableAutoMerge: vi.fn(async () => ({
        autoMergeEnabled: true,
        method: 'squash',
      })),
      disableAutoMerge: vi.fn(async () => ({
        autoMergeDisabled: true,
      })),
    };

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <SessionDetailsContent
              session={session}
              label="Merge Inline Session"
              time="now"
              prActions={{ merge: mergeHandlers }}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    const readyMergeBtn = container.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-merge="${readyPr.url}"]`,
    );
    const blockedMergeBtn = container.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-merge="${blockedPr.url}"]`,
    );
    expect(readyMergeBtn).not.toBeNull();
    expect(readyMergeBtn?.getAttribute('data-variant')).toBe('default');
    expect(blockedMergeBtn).not.toBeNull();
    expect(blockedMergeBtn?.getAttribute('data-variant')).toBe('outline');
    expect(blockedMergeBtn?.getAttribute('title')).toBe('Merge / Auto-merge…');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          `[data-web-shell-session-pr-merge="${readyPr.url}"]`,
        )!
        .click();
      await Promise.resolve();
    });
    expect(
      portalRoot.querySelector('[data-web-shell-merge-pr-dialog="42"]'),
    ).not.toBeNull();

    await act(async () => {
      await Promise.resolve();
    });
    const submitBtn = portalRoot.querySelector<HTMLButtonElement>(
      '[data-web-shell-merge-pr-submit]',
    )!;
    await act(async () => {
      submitBtn.click();
      await Promise.resolve();
    });
    // Even after the returned PR transitions to state='merged' (hiding buttons),
    // the success feedback remains visible on the card.
    expect(
      container.querySelector(
        `[data-web-shell-session-pr-merge="${readyPr.url}"]`,
      ),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-web-shell-session-pr-action-feedback="success"]',
      )?.textContent,
    ).toContain('Pull request merged');
  });
});
