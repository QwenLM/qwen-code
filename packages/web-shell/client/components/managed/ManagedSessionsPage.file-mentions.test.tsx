// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EditorView } from '@codemirror/view';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManagedAgentWebShell } from '../../ManagedAgentWebShell';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import { stubMatchMedia } from './managed-right-panel.test-helpers';
import {
  emptyManagedEventStream,
  makeManagedSessionSummary,
  makeManagedSessionTranscript,
} from './managed-sessions-page.test-helpers';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class ResizeObserverMock {
  observe = vi.fn();
  disconnect = vi.fn();
}

globalThis.ResizeObserver =
  ResizeObserverMock as unknown as typeof ResizeObserver;

function makeExternalSummary(sessionId: string): ManagedAgentSessionSummary {
  return makeManagedSessionSummary(sessionId, {
    workspace: {
      workspaceId: 'pw_ws_1',
      cwdRelative: '.',
      contextRevision: 1,
      state: 'ready',
      filesSupported: false,
    },
    capabilities: {
      canSend: true,
      canCancel: false,
      workspaceTurns: true,
      foregroundShell: true,
      inputAttachments: false,
      terminal: false,
      userShell: false,
    },
  });
}

function makeLocalSummary(sessionId: string): ManagedAgentSessionSummary {
  return makeManagedSessionSummary(sessionId, {
    workspace: {
      workspaceId: 'local_ws_1',
      cwdRelative: '.',
      contextRevision: 1,
      state: 'ready',
      filesSupported: true,
    },
    capabilities: {
      canSend: true,
      canCancel: false,
      workspaceTurns: true,
      foregroundShell: true,
      inputAttachments: true,
      terminal: true,
      userShell: true,
    },
  });
}

describe('Managed Web Shell @ mentions and + menu capability agreement', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    stubMatchMedia(true);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    document.body
      .querySelectorAll('[data-at-mention-panel], [data-web-shell-portal-root]')
      .forEach((node) => node.remove());
    window.localStorage?.clear();
    vi.restoreAllMocks();
  });

  async function typeInComposer(text: string) {
    await vi.waitFor(() =>
      expect(container.querySelector('.cm-content')).toBeTruthy(),
    );
    const view = EditorView.findFromDOM(
      container.querySelector<HTMLElement>('.cm-content')!,
    )!;
    await act(async () => {
      view.focus();
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
        selection: { anchor: text.length },
      });
    });
    return view;
  }

  it.each([false, true])('omits @ Files (preview=%s)', async (preview) => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const external = makeExternalSummary('s-ext-no-mcp');
    const summary = {
      ...external,
      workspace: { ...external.workspace!, filePreviewSupported: preview },
    };
    const queryFiles = vi.fn();
    const provider: ManagedAgentProvider = {
      storageKey: 'managed-at-ext-no-mcp',
      canCancel: false,
      listSessions: vi.fn().mockResolvedValue({ sessions: [summary] }),
      getSession: vi.fn().mockResolvedValue(summary),
      getTranscript: vi
        .fn()
        .mockResolvedValue(makeManagedSessionTranscript('s-ext-no-mcp')),
      subscribeEvents: vi.fn().mockImplementation(emptyManagedEventStream),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
      workspaceFiles: {
        query: queryFiles,
        read: vi.fn(),
        save: vi.fn(),
      },
    };

    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          managedAgentProvider={provider}
          hostSessionOnly
          sessionId="s-ext-no-mcp"
          language="en"
        />,
      );
    });

    await vi.waitFor(() => {
      const badge = container.querySelector(
        '[data-managed-session-execution-mode="external-shell"]',
      );
      expect(badge?.textContent).toBe('External · Agent files + Shell');
      expect(badge?.getAttribute('title')).toContain('Agent tools:');
      expect(badge?.getAttribute('title')).toContain(
        preview
          ? 'read-only file preview'
          : 'file browser, interactive terminal, and direct shell commands are unavailable',
      );
    });

    expect(
      container.querySelector('[data-testid="composer-add-menu-trigger"]'),
    ).toBeNull();

    await typeInComposer('@');
    expect(document.querySelector('[data-at-mention-panel]')).toBeNull();

    await typeInComposer('@README');
    expect(document.querySelector('[data-at-mention-panel]')).toBeNull();

    expect(queryFiles).not.toHaveBeenCalled();
    expect(
      warnSpy.mock.calls.filter((args) =>
        args.some((arg) => String(arg).includes('file provider unavailable')),
      ),
    ).toHaveLength(0);
  });

  it('preserves MCP in @ picker while omitting @ Files when file browsing is disabled', async () => {
    const summary = makeExternalSummary('s-ext-mcp');
    const queryFiles = vi.fn();
    const listMcp = vi.fn().mockResolvedValue({
      session_id: 's-ext-mcp',
      servers: [
        {
          server_id: 'docs',
          tools: [],
          resources: [],
          prompts: [],
          discovery: { tools: 'fresh', resources: 'fresh', prompts: 'fresh' },
        },
      ],
    });
    const provider: ManagedAgentProvider = {
      storageKey: 'managed-at-ext-mcp',
      canCancel: false,
      listSessions: vi.fn().mockResolvedValue({ sessions: [summary] }),
      getSession: vi.fn().mockResolvedValue(summary),
      getTranscript: vi
        .fn()
        .mockResolvedValue(makeManagedSessionTranscript('s-ext-mcp')),
      subscribeEvents: vi.fn().mockImplementation(emptyManagedEventStream),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
      workspaceFiles: {
        query: queryFiles,
        read: vi.fn(),
        save: vi.fn(),
      },
      mcp: {
        list: listMcp,
      },
    };

    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          managedAgentProvider={provider}
          hostSessionOnly
          sessionId="s-ext-mcp"
          language="en"
        />,
      );
    });

    await typeInComposer('@');
    const panel = document.querySelector('[data-at-mention-panel]');
    expect(panel).not.toBeNull();
    const options = Array.from(
      panel!.querySelectorAll<HTMLElement>('[role="option"]'),
    ).map((node) => node.textContent);
    expect(options).toHaveLength(1);
    expect(options[0]).toContain('MCP resources');
    expect(panel!.textContent).not.toContain('Files');
    expect(panel!.textContent).not.toContain('Extensions');

    // Typing an unmatched query does not fall back to Files or query files.
    await typeInComposer('@README');
    expect(queryFiles).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-at-mention-panel]')?.textContent,
    ).not.toContain('Files');

    await typeInComposer('@');
    const reopened = document.querySelector('[data-at-mention-panel]')!;
    await act(async () => {
      reopened.querySelector<HTMLButtonElement>('[role="option"]')!.click();
    });
    await vi.waitFor(() => {
      expect(listMcp).toHaveBeenCalledTimes(1);
      expect(
        document.querySelector('[data-at-mention-panel]')?.textContent,
      ).toContain('docs');
    });
    expect(queryFiles).not.toHaveBeenCalled();
  });

  it('offers @ Files for local Managed sessions, distinguishes empty directories from unavailable access, and drops Files when switching back to an external session', async () => {
    const extSummary = makeExternalSummary('s-ext');
    const localSummary = makeLocalSummary('s-local');
    const queryFiles = vi.fn().mockResolvedValue({
      scopeRevision: 'rev-1',
      entries: [],
      truncated: false,
    });
    const provider: ManagedAgentProvider = {
      storageKey: 'managed-at-switch',
      canCancel: false,
      listSessions: vi
        .fn()
        .mockResolvedValue({ sessions: [localSummary, extSummary] }),
      getSession: vi
        .fn()
        .mockImplementation(async (id: string) =>
          id === 's-local' ? localSummary : extSummary,
        ),
      getTranscript: vi
        .fn()
        .mockImplementation(async (id: string) =>
          makeManagedSessionTranscript(id),
        ),
      subscribeEvents: vi.fn().mockImplementation(emptyManagedEventStream),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
      workspaceFiles: {
        query: queryFiles,
        read: vi.fn(),
        save: vi.fn(),
      },
    };

    const renderSession = async (sessionId: string) => {
      await act(async () => {
        root.render(
          <ManagedAgentWebShell
            managedAgentProvider={provider}
            hostSessionOnly
            sessionId={sessionId}
            language="en"
          />,
        );
      });
    };

    await renderSession('s-local');
    await vi.waitFor(() => {
      expect(queryFiles).toHaveBeenCalledTimes(1);
    });
    expect(
      container.querySelector('[data-managed-session-execution-mode]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="composer-add-menu-trigger"]'),
    ).not.toBeNull();

    await typeInComposer('@');
    const panel = document.querySelector('[data-at-mention-panel]');
    expect(panel).not.toBeNull();
    const categories = Array.from(
      panel!.querySelectorAll<HTMLElement>('[role="option"]'),
    ).map((node) => node.textContent);
    expect(categories).toHaveLength(1);
    expect(categories[0]).toContain('Files');

    // Empty directory: search actually runs and shows No results.
    await act(async () => {
      panel!.querySelector<HTMLButtonElement>('[role="option"]')!.click();
    });
    await vi.waitFor(() => {
      expect(queryFiles).toHaveBeenCalledTimes(2);
      expect(
        document.querySelector('[data-at-mention-panel]')?.textContent,
      ).toContain('No results');
    });

    // Switch to external session without file browsing: picker closes and @ no longer offers Files.
    await renderSession('s-ext');
    await vi.waitFor(() => {
      expect(
        container.querySelector(
          '[data-managed-session-execution-mode="external-shell"]',
        ),
      ).not.toBeNull();
    });
    expect(document.querySelector('[data-at-mention-panel]')).toBeNull();
    const callsBeforeExtAt = queryFiles.mock.calls.length;
    await typeInComposer('@');
    expect(document.querySelector('[data-at-mention-panel]')).toBeNull();
    expect(queryFiles).toHaveBeenCalledTimes(callsBeforeExtAt);
  });
});
