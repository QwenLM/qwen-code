// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { getComposerDraftStorageKey } from '../../hooks/useComposerCore';
import { WebShellPortalRootContext } from '../../portalRoot';
import { ForkToManagedDialog } from './ForkToManagedDialog';
import {
  ManagedLocalForkRequestError,
  type ManagedForkPreviewResponse,
  type ManagedForkSubmitResponse,
  type ManagedLocalForkClient,
} from './managed-local-fork-client';

function makePreview(
  overrides?: Partial<ManagedForkPreviewResponse>,
): ManagedForkPreviewResponse {
  return {
    source: {
      sessionId: 'local-sess-123456',
      workspaceId: 'local-ws-1',
      workspaceCwd: '/work/demo-project',
      workspaceName: 'demo-project',
      archiveState: 'active',
      gitBranch: 'feat/payments',
      readOnly: true,
    },
    suggestedTitle: 'Payments Webhook Fix',
    handoffPrompt:
      '[Context handoff]\n### User\nInvestigate retry bug [REDACTED].',
    stats: {
      sourceFileBytes: 420_000,
      scannedBytes: 120_000,
      sourceWindowed: true,
      totalMessages: 18,
      includedMessages: 8,
      omittedMessages: 10,
      omittedToolResults: 5,
      omittedBinaryParts: 1,
      skippedOversizedLines: 1,
      skippedMalformedLines: 0,
      redactedCount: 2,
      truncated: true,
      handoffBytes: 64,
      handoffSerializedBytes: 68,
      maxBytes: 16 * 1024,
      maxAllowedBytes: 32 * 1024,
    },
    target: {
      matchedWorkspaceId: 'ws-managed-1',
      recommendedWorkspaceId: 'ws-managed-1',
      matchReason: 'exact_path',
      defaultWorkspaceId: 'ws-managed-2',
      workspaces: [
        {
          workspaceId: 'ws-managed-1',
          displayName: 'demo-project',
          state: 'active',
          canCreateSession: true,
          defaultCwdRelative: '.',
          canSelectDirectory: true,
        },
        {
          workspaceId: 'ws-managed-2',
          displayName: 'sandbox',
          state: 'active',
          canCreateSession: true,
          defaultCwdRelative: '.',
          canSelectDirectory: true,
        },
      ],
    },
    ...overrides,
  };
}

function setNativeInputValue(
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const proto =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('ForkToManagedDialog', () => {
  let container: HTMLDivElement;
  let portalRoot: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement('div');
    portalRoot = document.createElement('div');
    portalRoot.setAttribute('data-web-shell-portal-root', '');
    document.body.appendChild(container);
    document.body.appendChild(portalRoot);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    portalRoot.remove();
    localStorage.clear();
  });

  async function renderDialog(
    props: Partial<React.ComponentProps<typeof ForkToManagedDialog>> & {
      client: ManagedLocalForkClient;
      language?: WebShellLanguage;
      dialogRef?: React.RefObject<HTMLDivElement | null>;
    },
  ) {
    const { language = 'en', dialogRef, ...dialogProps } = props;
    await act(async () => {
      root.render(
        <I18nProvider language={language}>
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <ForkToManagedDialog
              ref={dialogRef}
              open
              target={{
                sessionId: 'local-sess-123456',
                workspaceCwd: '/work/demo-project',
                displayName: 'Payments Webhook Fix',
              }}
              providerStorageKey="local-managed"
              onForked={vi.fn()}
              onClose={vi.fn()}
              {...dialogProps}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
  }

  it('renders preview inside WebShell portal root, forwards ref, displays stats badges, and seeds composer draft in draft mode', async () => {
    const preview = makePreview();
    const onForked = vi.fn();
    const forkResult: ManagedForkSubmitResponse = {
      sessionId: 'managed-new-001',
      workspaceId: 'ws-managed-1',
      cwdRelative: '.',
      title: 'Payments Webhook Fix',
      deliveryMode: 'draft',
      handoffPrompt: preview.handoffPrompt,
      handoffBytes: 64,
      handoffSerializedBytes: 68,
      replayed: false,
      sourceSessionId: 'local-sess-123456',
      sourceArchiveState: 'active',
      sourceReadOnly: true,
    };
    const client: ManagedLocalForkClient = {
      preview: vi.fn().mockResolvedValue(preview),
      forkToManaged: vi.fn().mockResolvedValue(forkResult),
    };
    const dialogRef = React.createRef<HTMLDivElement | null>();

    await renderDialog({
      client,
      onForked,
      dialogRef,
      target: {
        sessionId: 'local-sess-123456',
        workspaceCwd: '/work/demo-project',
        displayName: 'Raw unredacted sk-proj-SHOULD_NOT_LEAK_IN_HEADER',
      },
    });

    // Dialog mounts into the scoped portal root, and ref forwards to body div.
    expect(
      portalRoot.querySelector('[data-web-shell-fork-dialog]'),
    ).not.toBeNull();
    expect(dialogRef.current).toBeInstanceOf(HTMLDivElement);
    expect(portalRoot.textContent).toContain(
      'Original Local session stays unchanged',
    );
    // Unredacted displayName from Local list must not leak into header.
    expect(portalRoot.textContent).not.toContain('SHOULD_NOT_LEAK_IN_HEADER');
    expect(
      portalRoot.querySelector('[data-testid="fork-source-summary"]')
        ?.textContent,
    ).toContain('Payments Webhook Fix');
    expect(
      portalRoot.querySelector('[data-testid="fork-truncated-badge"]'),
    ).not.toBeNull();
    expect(
      portalRoot.querySelector('[data-testid="fork-redacted-badge"]')
        ?.textContent,
    ).toContain('2');

    const confirmBtn = portalRoot.querySelector<HTMLButtonElement>(
      '[data-testid="fork-to-managed-confirm"]',
    );
    expect(confirmBtn).not.toBeNull();
    expect(confirmBtn!.disabled).toBe(false);

    await act(async () => {
      confirmBtn!.click();
    });

    expect(client.forkToManaged).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceSessionId: 'local-sess-123456',
        sourceWorkspace: '/work/demo-project',
        targetWorkspaceId: 'ws-managed-1',
        title: 'Payments Webhook Fix',
        deliveryMode: 'draft',
        idempotencyKey: expect.stringMatching(/^fork-/),
      }),
    );
    expect(onForked).toHaveBeenCalledWith(forkResult);

    const draftKey = getComposerDraftStorageKey(
      undefined,
      'managed:local-managed:managed-new-001',
    );
    expect(draftKey).toBeTruthy();
    expect(localStorage.getItem(draftKey!)).toBe(preview.handoffPrompt);
  });

  it('switches to submit mode, reuses Idempotency-Key on retry, and rotates key when edited', async () => {
    const preview = makePreview();
    const onForked = vi.fn();
    const forkToManaged = vi
      .fn()
      .mockRejectedValueOnce(
        new ManagedLocalForkRequestError(
          502,
          'managed_service_unavailable',
          'down',
        ),
      )
      .mockRejectedValueOnce(
        new ManagedLocalForkRequestError(
          502,
          'managed_service_unavailable',
          'still down',
        ),
      )
      .mockResolvedValueOnce({
        sessionId: 'managed-submit-002',
        workspaceId: 'ws-managed-1',
        cwdRelative: '.',
        title: 'Updated Title',
        deliveryMode: 'submit',
        handoffPrompt: preview.handoffPrompt,
        handoffBytes: 64,
        handoffSerializedBytes: 68,
        replayed: false,
        turnId: 'turn-submit-1',
        sourceSessionId: 'local-sess-123456',
        sourceArchiveState: 'active',
        sourceReadOnly: true,
      } satisfies ManagedForkSubmitResponse);

    const client: ManagedLocalForkClient = {
      preview: vi.fn().mockResolvedValue(preview),
      forkToManaged,
    };

    await renderDialog({ client, onForked });

    const submitRadio = portalRoot.querySelector<HTMLButtonElement>(
      '[data-testid="fork-mode-submit"]',
    )!;
    await act(async () => {
      submitRadio.click();
    });

    const confirmBtn = portalRoot.querySelector<HTMLButtonElement>(
      '[data-testid="fork-to-managed-confirm"]',
    )!;
    // First attempt fails -> second attempt with identical inputs reuses key.
    await act(async () => {
      confirmBtn.click();
    });
    expect(
      portalRoot.querySelector('[data-testid="fork-submit-error"]'),
    ).not.toBeNull();
    await act(async () => {
      confirmBtn.click();
    });

    const firstKey = forkToManaged.mock.calls[0]?.[0]?.idempotencyKey;
    const secondKey = forkToManaged.mock.calls[1]?.[0]?.idempotencyKey;
    expect(firstKey).toBeTruthy();
    expect(secondKey).toBe(firstKey);

    // Edit title -> third attempt rotates to a fresh Idempotency-Key.
    const titleInput = portalRoot.querySelector<HTMLInputElement>(
      '[data-testid="fork-title-input"]',
    )!;
    await act(async () => {
      setNativeInputValue(titleInput, 'Updated Title');
    });
    await act(async () => {
      confirmBtn.click();
    });

    const thirdKey = forkToManaged.mock.calls[2]?.[0]?.idempotencyKey;
    expect(thirdKey).toBeTruthy();
    expect(thirdKey).not.toBe(firstKey);
    expect(forkToManaged.mock.calls[2]?.[0]?.deliveryMode).toBe('submit');
    expect(onForked).toHaveBeenCalledTimes(1);

    // Submit mode does not pollute composer draft storage.
    const draftKey = getComposerDraftStorageKey(
      undefined,
      'managed:local-managed:managed-submit-002',
    );
    expect(localStorage.getItem(draftKey!)).toBeNull();
  });

  it('rotates the Idempotency-Key after an idempotency_conflict and succeeds on retry', async () => {
    const preview = makePreview();
    const onForked = vi.fn();
    const forkResult: ManagedForkSubmitResponse = {
      sessionId: 'managed-conflict-001',
      workspaceId: 'ws-managed-1',
      cwdRelative: '.',
      title: 'Payments Webhook Fix',
      deliveryMode: 'draft',
      handoffPrompt: preview.handoffPrompt,
      handoffBytes: 64,
      handoffSerializedBytes: 68,
      replayed: false,
      sourceSessionId: 'local-sess-123456',
      sourceArchiveState: 'active',
      sourceReadOnly: true,
    };
    const forkToManaged = vi
      .fn()
      .mockRejectedValueOnce(
        new ManagedLocalForkRequestError(
          409,
          'idempotency_conflict',
          'conflict',
        ),
      )
      .mockResolvedValueOnce(forkResult);
    const client: ManagedLocalForkClient = {
      preview: vi.fn().mockResolvedValue(preview),
      forkToManaged,
    };

    await renderDialog({ client, onForked });

    const confirmBtn = portalRoot.querySelector<HTMLButtonElement>(
      '[data-testid="fork-to-managed-confirm"]',
    )!;
    await act(async () => {
      confirmBtn.click();
    });
    expect(
      portalRoot.querySelector('[data-testid="fork-submit-error"]')
        ?.textContent,
    ).toContain('already used this submission key');

    await act(async () => {
      confirmBtn.click();
    });

    const firstKey = forkToManaged.mock.calls[0]?.[0]?.idempotencyKey;
    const secondKey = forkToManaged.mock.calls[1]?.[0]?.idempotencyKey;
    expect(firstKey).toBeTruthy();
    expect(secondKey).toBeTruthy();
    expect(secondKey).not.toBe(firstKey);
    expect(onForked).toHaveBeenCalledTimes(1);
  });

  it('uses the preview maxAllowedBytes in the localized byte-limit error', async () => {
    const preview = makePreview({
      stats: { ...makePreview().stats, maxAllowedBytes: 120 },
    });
    const client: ManagedLocalForkClient = {
      preview: vi.fn().mockResolvedValue(preview),
      forkToManaged: vi
        .fn()
        .mockRejectedValue(
          new ManagedLocalForkRequestError(
            413,
            'handoff_too_large',
            'too large',
          ),
        ),
    };

    await renderDialog({ client });

    const confirmBtn = portalRoot.querySelector<HTMLButtonElement>(
      '[data-testid="fork-to-managed-confirm"]',
    )!;
    expect(confirmBtn.disabled).toBe(false);
    await act(async () => {
      confirmBtn.click();
    });

    const errorText = portalRoot.querySelector(
      '[data-testid="fork-submit-error"]',
    )?.textContent;
    expect(errorText).toContain('120 B');
    expect(errorText).not.toContain('32 KiB');
  });

  it('disables confirmation when no creatable workspace exists', async () => {
    const preview = makePreview({
      target: {
        matchedWorkspaceId: null,
        recommendedWorkspaceId: null,
        matchReason: 'none',
        defaultWorkspaceId: null,
        workspaces: [],
      },
    });
    const client: ManagedLocalForkClient = {
      preview: vi.fn().mockResolvedValue(preview),
      forkToManaged: vi.fn(),
    };

    await renderDialog({ client });

    expect(
      portalRoot.querySelector('[data-testid="fork-no-workspaces"]'),
    ).not.toBeNull();
    const confirmBtn = portalRoot.querySelector<HTMLButtonElement>(
      '[data-testid="fork-to-managed-confirm"]',
    )!;
    expect(confirmBtn.disabled).toBe(true);
  });

  it('disables confirmation above the serialized byte limit and re-enables after shortening', async () => {
    const preview = makePreview({
      stats: { ...makePreview().stats, maxAllowedBytes: 120 },
    });
    const client: ManagedLocalForkClient = {
      preview: vi.fn().mockResolvedValue(preview),
      forkToManaged: vi.fn(),
    };

    await renderDialog({ client });

    const confirmBtn = portalRoot.querySelector<HTMLButtonElement>(
      '[data-testid="fork-to-managed-confirm"]',
    )!;
    const textarea = portalRoot.querySelector<HTMLTextAreaElement>(
      '[data-testid="fork-handoff-textarea"]',
    )!;
    expect(confirmBtn.disabled).toBe(false);

    await act(async () => {
      setNativeInputValue(textarea, 'X'.repeat(200));
    });
    expect(textarea.getAttribute('aria-invalid')).toBe('true');
    expect(confirmBtn.disabled).toBe(true);

    await act(async () => {
      setNativeInputValue(textarea, 'short');
    });
    expect(textarea.getAttribute('aria-invalid')).not.toBe('true');
    expect(confirmBtn.disabled).toBe(false);
  });

  it('renders localized zh-CN and ar copy cleanly', async () => {
    const preview = makePreview();
    const client: ManagedLocalForkClient = {
      preview: vi.fn().mockResolvedValue(preview),
      forkToManaged: vi.fn(),
    };

    await renderDialog({ client, language: 'zh-CN' });
    expect(portalRoot.textContent).toContain('原本地会话保持只读不变');
    expect(portalRoot.textContent).toContain('已脱敏 2 处凭据');
    expect(portalRoot.textContent).toContain('已按预算截断');

    await renderDialog({ client, language: 'ar' });
    expect(portalRoot.textContent).toContain(
      'تبقى الجلسة المحلية الأصلية دون تغيير',
    );
    expect(portalRoot.textContent).toContain('تم الاقتطاع ضمن الميزانية');
  });

  it('shows a localized preview error and retries when Retry is clicked', async () => {
    const preview = makePreview();
    const previewMock = vi
      .fn()
      .mockRejectedValueOnce(
        new ManagedLocalForkRequestError(
          403,
          'workspace_untrusted',
          'untrusted',
        ),
      )
      .mockResolvedValueOnce(preview);
    const client: ManagedLocalForkClient = {
      preview: previewMock,
      forkToManaged: vi.fn(),
    };

    await renderDialog({ client });

    expect(
      portalRoot.querySelector('[data-testid="fork-preview-error"]'),
    ).not.toBeNull();
    expect(portalRoot.textContent).toContain(
      'This Local workspace is untrusted and cannot be forked to Managed.',
    );

    const retry = Array.from(portalRoot.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Retry'),
    );
    expect(retry).toBeDefined();
    await act(async () => {
      retry!.click();
    });
    expect(previewMock).toHaveBeenCalledTimes(2);
    expect(
      portalRoot.querySelector('[data-testid="fork-handoff-textarea"]'),
    ).not.toBeNull();
  });
});
