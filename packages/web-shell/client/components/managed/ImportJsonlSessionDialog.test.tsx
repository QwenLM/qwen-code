/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { ImportJsonlSessionDialog } from './ImportJsonlSessionDialog';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type { ManagedAgentWorkspace } from './managed-agent-provider';
import { MANAGED_SESSION_IMPORT_MESSAGES } from './managed-session-import-messages';
import type {
  ManagedSessionImport,
  ManagedSessionImportsProvider,
} from './managed-session-import-types';

const WORKSPACES: ManagedAgentWorkspace[] = [
  {
    workspaceId: 'ws-alpha',
    displayName: 'Alpha',
    state: 'active',
    canCreateSession: true,
    defaultCwdRelative: '.',
    canSelectDirectory: true,
  },
  {
    workspaceId: 'ws-ro',
    displayName: 'Read Only',
    state: 'active',
    canCreateSession: false,
    defaultCwdRelative: '.',
    canSelectDirectory: false,
  },
];

function attachFile(input: HTMLInputElement, file: File): void {
  Object.defineProperty(input, 'files', {
    configurable: true,
    value: [file],
  });
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('ImportJsonlSessionDialog', () => {
  let host: HTMLDivElement;
  let portalContainer: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    portalContainer = document.createElement('div');
    document.body.appendChild(host);
    document.body.appendChild(portalContainer);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    portalContainer.remove();
    vi.restoreAllMocks();
  });

  function renderDialog(
    props: Partial<Parameters<typeof ImportJsonlSessionDialog>[0]> & {
      sessionImports: ManagedSessionImportsProvider;
      language?: WebShellLanguage;
    },
  ) {
    const { language = 'en', ...dialogProps } = props;
    act(() => {
      root.render(
        <I18nProvider language={language}>
          <WebShellPortalRootContext.Provider value={portalContainer}>
            <ImportJsonlSessionDialog
              open
              onOpenChange={vi.fn()}
              clientId="client-test"
              agentId="qwen-code"
              workspaces={WORKSPACES}
              defaultWorkspaceId="ws-alpha"
              defaultCwdRelative="."
              availableApprovalModes={['default', 'auto-edit', 'yolo']}
              defaultApprovalMode="default"
              onImported={vi.fn()}
              pollIntervalMs={1}
              {...dialogProps}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
  }

  it('provides complete localized messages for every supported WebShell language', () => {
    const languages: WebShellLanguage[] = [
      'en',
      'zh-CN',
      'zh-TW',
      'ru',
      'ar',
      'ja',
    ];
    for (const lang of languages) {
      const copy = MANAGED_SESSION_IMPORT_MESSAGES[lang];
      expect(copy.entryButton.length).toBeGreaterThan(0);
      expect(copy.dialogTitle.length).toBeGreaterThan(0);
      expect(copy.uploadPartsProgress(2, 4)).toContain('2');
      expect(copy.turnsProgress(3, 5)).toContain('3');
      expect(copy.boundaryCompaction(10, 90)).toContain('10');
      expect(copy.diagnosticsToggle(2)).toContain('2');
      expect(copy.diagnosticLine(12)).toContain('12');
      for (const phaseLabel of Object.values(copy.phaseLabels)) {
        expect(phaseLabel.length).toBeGreaterThan(0);
      }
      for (const errorText of Object.values(copy.errors)) {
        expect(errorText.length).toBeGreaterThan(0);
      }
    }
  });

  it('validates empty files, uploads via single PUT, renders ImportReport + diagnostics, and opens the imported session', async () => {
    const onImported = vi.fn();
    const onImportCompleted = vi.fn();
    const onOpenChange = vi.fn();
    const sessionImports: ManagedSessionImportsProvider = {
      create: vi.fn().mockResolvedValue({
        importId: 'imp_ui_1',
        state: 'pending',
        phase: 'awaiting_upload',
        upload: {
          mode: 'single_put',
          partSizeBytes: 128,
          partCount: 1,
          urls: [
            {
              partNumber: 1,
              url: 'https://oss.example.test/ui-1',
              method: 'PUT',
              headers: { 'Content-Type': 'application/octet-stream' },
              expiresAt: Date.now() + 600_000,
            },
          ],
        },
      } satisfies ManagedSessionImport),
      refreshUploadUrls: vi.fn(),
      start: vi.fn().mockResolvedValue({
        importId: 'imp_ui_1',
        state: 'pending',
        phase: 'queued',
      } satisfies ManagedSessionImport),
      get: vi.fn().mockResolvedValue({
        importId: 'imp_ui_1',
        state: 'succeeded',
        phase: 'completed',
        sessionId: '33333333-3333-4333-8333-333333333333',
        progress: {
          processedBytes: 28,
          totalBytes: 28,
          importedTurns: 12,
          totalTurns: 12,
        },
        report: {
          sourceSessionId: 'local-ui',
          activeRecords: 24,
          droppedBranchRecords: 0,
          skippedMalformedLines: 1,
          skippedOversizedLines: 0,
          skippedUnsupportedRecords: 1,
          hotTurns: 4,
          coldTurns: 8,
          hotBoundaryKind: 'source_chat_compression',
          truncatedDisplayItems: 0,
          closedDanglingToolCalls: 1,
          diagnostics: [
            {
              code: 'skipped_unsupported_record',
              count: 2,
              subtype: 'debug',
            },
          ],
        },
      } satisfies ManagedSessionImport),
      cancel: vi.fn(),
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 200 }));

    renderDialog({
      sessionImports,
      onImported,
      onImportCompleted,
      onOpenChange,
      fetchImpl,
    });

    // Dialog mounts inside the scoped WebShell portal container.
    expect(
      portalContainer.querySelector(
        '[data-testid="import-jsonl-session-dialog"]',
      ),
    ).not.toBeNull();

    const submitButton = portalContainer.querySelector(
      '[data-testid="import-jsonl-submit"]',
    ) as HTMLButtonElement;
    expect(submitButton.disabled).toBe(true);

    // Empty file shows validation alert and keeps submit disabled.
    const fileInput = portalContainer.querySelector(
      '[data-testid="import-jsonl-file-input"]',
    ) as HTMLInputElement;
    act(() => {
      attachFile(fileInput, new File([], 'empty.jsonl'));
    });
    expect(portalContainer.textContent).toContain('selected file is empty');
    expect(submitButton.disabled).toBe(true);

    // Selecting a valid JSONL file enables submit.
    const validFile = new File(
      ['{"uuid":"u1","type":"user"}\n'],
      'history.jsonl',
      { type: 'application/x-ndjson' },
    );
    act(() => {
      attachFile(fileInput, validFile);
    });
    expect(submitButton.disabled).toBe(false);
    expect(portalContainer.textContent).toContain('history.jsonl');

    // Trigger import and wait for completion.
    await act(async () => {
      submitButton.click();
    });
    await flushMicrotasks(12);

    const succeeded = portalContainer.querySelector(
      '[data-testid="import-jsonl-succeeded"]',
    );
    expect(succeeded).not.toBeNull();
    expect(onImportCompleted).toHaveBeenCalledTimes(1);
    expect(succeeded?.textContent).toContain('12');
    expect(succeeded?.textContent).toContain('Skipped records');
    expect(succeeded?.textContent).toContain('2');
    expect(succeeded?.textContent).toContain('4 active / 8 archived turns');
    expect(succeeded?.textContent).toContain('Import notes (1)');

    // Expand diagnostics and verify code + subtype + count render from report.diagnostics.
    const diagToggle = Array.from(succeeded!.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Import notes'),
    );
    expect(diagToggle).toBeDefined();
    act(() => {
      diagToggle!.click();
    });
    expect(succeeded?.textContent).toContain('skipped_unsupported_record');
    expect(succeeded?.textContent).toContain('debug');
    expect(succeeded?.textContent).toContain('×2');

    // Click Open session -> closes dialog and opens imported session.
    const openButton = portalContainer.querySelector(
      '[data-testid="import-jsonl-open-session"]',
    ) as HTMLButtonElement;
    act(() => {
      openButton.click();
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onImported).toHaveBeenCalledWith(
      '33333333-3333-4333-8333-333333333333',
      'ws-alpha',
    );
  });

  it('shows progress bar and cancels an in-flight upload cleanly, then allows retry', async () => {
    const cancelSpy = vi.fn().mockResolvedValue({
      importId: 'imp_cancel_ui',
      state: 'cancelled',
      phase: 'cancelled',
    });
    const sessionImports: ManagedSessionImportsProvider = {
      create: vi.fn().mockResolvedValue({
        importId: 'imp_cancel_ui',
        state: 'pending',
        phase: 'awaiting_upload',
        upload: {
          mode: 'single_put',
          partSizeBytes: 32,
          partCount: 1,
          urls: [
            {
              partNumber: 1,
              url: 'https://oss.example.test/cancel-ui',
              method: 'PUT',
              headers: {},
              expiresAt: Date.now() + 600_000,
            },
          ],
        },
      } satisfies ManagedSessionImport),
      refreshUploadUrls: vi.fn(),
      start: vi.fn(),
      get: vi.fn(),
      cancel: cancelSpy,
    };

    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );

    renderDialog({ sessionImports, fetchImpl });

    const fileInput = portalContainer.querySelector(
      '[data-testid="import-jsonl-file-input"]',
    ) as HTMLInputElement;
    act(() => {
      attachFile(fileInput, new File(['{"type":"user"}\n'], 'chat.jsonl'));
    });

    const submitButton = portalContainer.querySelector(
      '[data-testid="import-jsonl-submit"]',
    ) as HTMLButtonElement;
    await act(async () => {
      submitButton.click();
    });
    await flushMicrotasks(4);

    // Progress bar is visible while uploading.
    expect(
      portalContainer.querySelector('[role="progressbar"]'),
    ).not.toBeNull();

    // Cancel running import.
    const cancelButton = portalContainer.querySelector(
      '[data-testid="import-jsonl-cancel-running"]',
    ) as HTMLButtonElement;
    await act(async () => {
      cancelButton.click();
    });
    await flushMicrotasks(8);

    expect(
      portalContainer.querySelector('[data-testid="import-jsonl-cancelled"]'),
    ).not.toBeNull();
    expect(cancelSpy).toHaveBeenCalledWith('imp_cancel_ui', expect.anything());

    // Clicking Try again returns to idle with the file still selected.
    const retryButton = portalContainer.querySelector(
      '[data-testid="import-jsonl-retry"]',
    ) as HTMLButtonElement;
    act(() => {
      retryButton.click();
    });
    expect(portalContainer.textContent).toContain('chat.jsonl');
  });

  it('surfaces localized concurrency-limit errors in zh-CN', async () => {
    const sessionImports: ManagedSessionImportsProvider = {
      create: vi
        .fn()
        .mockRejectedValue(
          new JavaManagedAgentHttpError(
            429,
            'session_import_concurrency_limit',
            'Too many imports',
          ),
        ),
      refreshUploadUrls: vi.fn(),
      start: vi.fn(),
      get: vi.fn(),
      cancel: vi.fn(),
    };

    renderDialog({ sessionImports, language: 'zh-CN' });

    const fileInput = portalContainer.querySelector(
      '[data-testid="import-jsonl-file-input"]',
    ) as HTMLInputElement;
    act(() => {
      attachFile(fileInput, new File(['{"type":"user"}\n'], 'chat.jsonl'));
    });

    const submitButton = portalContainer.querySelector(
      '[data-testid="import-jsonl-submit"]',
    ) as HTMLButtonElement;
    await act(async () => {
      submitButton.click();
    });
    await flushMicrotasks(6);

    const failed = portalContainer.querySelector(
      '[data-testid="import-jsonl-failed"]',
    );
    expect(failed).not.toBeNull();
    expect(failed?.textContent).toContain('同时进行的导入任务已达上限');
  });

  it('clears file input value on change so re-selecting the same path fires change again', () => {
    const sessionImports: ManagedSessionImportsProvider = {
      create: vi.fn(),
      refreshUploadUrls: vi.fn(),
      start: vi.fn(),
      get: vi.fn(),
      cancel: vi.fn(),
    };
    renderDialog({ sessionImports });

    const fileInput = portalContainer.querySelector(
      '[data-testid="import-jsonl-file-input"]',
    ) as HTMLInputElement;
    let currentValue = 'C:\\fakepath\\chat.jsonl';
    Object.defineProperty(fileInput, 'value', {
      configurable: true,
      get: () => currentValue,
      set: (next: string) => {
        currentValue = next;
      },
    });

    act(() => {
      attachFile(fileInput, new File(['{"type":"user"}\n'], 'chat.jsonl'));
    });

    expect(currentValue).toBe('');
  });
});
