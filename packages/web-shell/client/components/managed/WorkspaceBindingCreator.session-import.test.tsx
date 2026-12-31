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

  async function renderCreator(provider: ManagedAgentProvider) {
    const onCreated = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={{}}>
            <WorkspaceBindingCreator
              provider={provider}
              clientId="client-a"
              onCreated={onCreated}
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
});
