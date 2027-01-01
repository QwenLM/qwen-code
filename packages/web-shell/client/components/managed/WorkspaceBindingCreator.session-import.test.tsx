// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import type { EditorHandle } from '../../hooks/useComposerCore';
import { I18nProvider } from '../../i18n';
import { WebShellCustomizationProvider } from '../../customization';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { WorkspaceBindingCreator } from './WorkspaceBindingCreator';

const editorMocks = vi.hoisted(() => ({
  props: undefined as
    | ComponentProps<(typeof import('../ChatEditor'))['ChatEditor']>
    | undefined,
}));

vi.mock('../ChatEditor', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return {
    ChatEditor: forwardRef<
      EditorHandle,
      ComponentProps<(typeof import('../ChatEditor'))['ChatEditor']>
    >((props, ref) => {
      editorMocks.props = props;
      useImperativeHandle(
        ref,
        () =>
          ({
            clear: vi.fn(),
            setText: vi.fn(),
            getText: vi.fn(() => ''),
          }) as EditorHandle,
      );
      return <div data-testid="shared-editor" />;
    }),
  };
});

const workspace = {
  workspaceId: 'ws-a',
  displayName: 'Alpha',
  state: 'active',
  canCreateSession: true,
};

function makeProvider(options: {
  sessionImportSupported?: boolean;
  includeSessionImportsProvider?: boolean;
}): ManagedAgentProvider {
  return {
    storageKey: 'host:scope:qwen-code:workspace-v1',
    canCancel: false,
    sessionImports:
      options.includeSessionImportsProvider === false
        ? undefined
        : {
            create: vi.fn(),
            refreshUploadUrls: vi.fn(),
            start: vi.fn(),
            get: vi.fn(),
            cancel: vi.fn(),
          },
    workspaceBinding: {
      agentId: 'qwen-code',
      modelPresets: [],
      list: vi.fn().mockResolvedValue({
        data: [workspace],
        defaultWorkspace: workspace,
        supported: true,
        supportsApprovalModeSelection: true,
      }),
      get: vi.fn().mockResolvedValue(workspace),
      getSessionOptions: vi.fn().mockResolvedValue({
        approvalMode: 'default',
        availableApprovalModes: ['default', 'yolo'],
        modelSelectionSupported: true,
        sessionImportSupported: options.sessionImportSupported,
        models: [{ modelId: 'qwen3-coder-plus', label: 'Qwen3 Coder Plus' }],
      }),
      createEmpty: vi.fn(),
      createSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
    },
    listSessions: vi.fn(),
    getSession: vi.fn(),
    getTranscript: vi.fn(),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
    async *subscribeEvents() {
      yield* [];
    },
  };
}

describe('WorkspaceBindingCreator JSONL session import entry gating', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    editorMocks.props = undefined;
    sessionStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function flush() {
    for (let i = 0; i < 12; i++) await Promise.resolve();
  }

  async function renderCreator(
    provider: ManagedAgentProvider,
    onSessionImported?: () => void,
  ) {
    const onCreated = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={{}}>
            <WorkspaceBindingCreator
              provider={provider}
              clientId="client-a"
              onCreated={onCreated}
              onSessionImported={onSessionImported}
            />
          </WebShellCustomizationProvider>
        </I18nProvider>,
      );
      await flush();
    });
    await act(flush);
    return onCreated;
  }

  it('hides the import trigger when sessionImportSupported is false or omitted', async () => {
    await renderCreator(makeProvider({ sessionImportSupported: false }));
    expect(
      container.querySelector('[data-testid="managed-import-jsonl-trigger"]'),
    ).toBeNull();

    await renderCreator(makeProvider({}));
    expect(
      container.querySelector('[data-testid="managed-import-jsonl-trigger"]'),
    ).toBeNull();
  });

  it('hides the import trigger when provider.sessionImports is unavailable', async () => {
    await renderCreator(
      makeProvider({
        sessionImportSupported: true,
        includeSessionImportsProvider: false,
      }),
    );
    expect(
      container.querySelector('[data-testid="managed-import-jsonl-trigger"]'),
    ).toBeNull();
  });

  it('shows the import trigger and opens the dialog when sessionImportSupported is true', async () => {
    await renderCreator(makeProvider({ sessionImportSupported: true }));

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="managed-import-jsonl-trigger"]',
    );
    expect(trigger).not.toBeNull();
    expect(editorMocks.props?.dialogOpen).toBe(false);

    await act(async () => {
      trigger!.click();
      await flush();
    });

    expect(editorMocks.props?.dialogOpen).toBe(true);
    expect(
      document.body.querySelector(
        '[data-testid="import-jsonl-session-dialog"]',
      ),
    ).not.toBeNull();
  });

  it('notifies onSessionImported on success even when closing without navigating to the session', async () => {
    const onSessionImported = vi.fn();
    const provider = makeProvider({ sessionImportSupported: true });
    provider.sessionImports!.create = vi.fn().mockResolvedValue({
      importId: 'imp_close_refresh',
      state: 'pending',
      phase: 'awaiting_upload',
      upload: {
        mode: 'single_put',
        partSizeBytes: 64,
        partCount: 1,
        urls: [
          {
            partNumber: 1,
            url: 'https://oss.example.test/close-refresh',
            method: 'PUT',
            headers: { 'Content-Type': 'application/octet-stream' },
            expiresAt: Date.now() + 600_000,
          },
        ],
      },
    });
    provider.sessionImports!.start = vi.fn().mockResolvedValue({
      importId: 'imp_close_refresh',
      state: 'succeeded',
      phase: 'completed',
      sessionId: '66666666-6666-4666-8666-666666666666',
      progress: {
        processedBytes: 24,
        totalBytes: 24,
        importedTurns: 2,
        totalTurns: 2,
      },
      report: {
        hotTurns: 2,
        coldTurns: 0,
        hotBoundaryKind: 'full_history',
        skippedMalformedLines: 0,
        skippedOversizedLines: 0,
        skippedUnsupportedRecords: 0,
        truncatedDisplayItems: 0,
        closedDanglingToolCalls: 0,
        diagnostics: [],
      },
    });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 200 }));

    try {
      const onCreated = await renderCreator(provider, onSessionImported);
      const trigger = container.querySelector<HTMLButtonElement>(
        '[data-testid="managed-import-jsonl-trigger"]',
      );
      await act(async () => {
        trigger!.click();
        await flush();
      });

      const fileInput = document.body.querySelector<HTMLInputElement>(
        '[data-testid="import-jsonl-file-input"]',
      )!;
      Object.defineProperty(fileInput, 'files', {
        configurable: true,
        value: [new File(['{"type":"user"}\n'], 'chat.jsonl')],
      });
      await act(async () => {
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        await flush();
      });

      const submit = document.body.querySelector<HTMLButtonElement>(
        '[data-testid="import-jsonl-submit"]',
      )!;
      await act(async () => {
        submit.click();
        await flush();
      });
      await act(flush);

      expect(
        document.body.querySelector('[data-testid="import-jsonl-succeeded"]'),
      ).not.toBeNull();
      expect(onSessionImported).toHaveBeenCalledTimes(1);

      const closeButton = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>(
          '[data-testid="import-jsonl-session-dialog"] button',
        ),
      ).find((button) => button.textContent?.trim() === 'Close');
      expect(closeButton).toBeDefined();
      await act(async () => {
        closeButton!.click();
        await flush();
      });

      expect(onCreated).not.toHaveBeenCalled();
      expect(
        document.body.querySelector(
          '[data-testid="import-jsonl-session-dialog"]',
        ),
      ).toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
