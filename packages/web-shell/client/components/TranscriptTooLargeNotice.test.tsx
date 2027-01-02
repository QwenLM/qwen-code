// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Blob as NodeBlob } from 'node:buffer';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, loadLanguage, type WebShellLanguage } from '../i18n';
import type { DaemonConnectionState } from '../daemon/session/types';
import { installBridge } from '../test/download-bridge';
import { TranscriptTooLargeNotice } from './TranscriptTooLargeNotice';

const state = vi.hoisted(() => ({
  connection: {} as Record<string, unknown>,
  loadSession: vi.fn(),
  compactMock: vi.fn(),
  exportMock: vi.fn(),
  workspace: {
    baseUrl: 'https://daemon.example',
    token: 'tok',
    workspaceCwd: '/ws',
    client: {},
  } as Record<string, unknown> | undefined,
}));

vi.mock('../daemon/session/DaemonSessionProvider', () => ({
  useOptionalDaemonActions: () => ({ loadSession: state.loadSession }),
}));

vi.mock('../daemon/workspace/DaemonWorkspaceProvider', () => ({
  useOptionalDaemonWorkspace: () => state.workspace,
}));

vi.mock('../daemon/session/transcript-too-large', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../daemon/session/transcript-too-large')
    >();
  return { ...actual, compactAndReloadSession: state.compactMock };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const INFO = {
  sessionId: 'big-1',
  snapshotSize: 1358873327,
  maxBytes: 1073741824,
  dimension: 'snapshot',
  message: 'Transcript snapshot ... too large to index',
};

const COMPACTED = {
  v: 1,
  sessionId: 'big-1',
  status: 'compacted',
  beforeBytes: 1358873327,
  afterBytes: 160563200,
  savedBytes: 1198310127,
  removedRecords: { attributionSnapshots: 1, redundantReanchors: 1 },
  rewiredParentUuids: 1,
  migratedAttributionSidecar: false,
};

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let anchorClickSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  state.connection = {
    transcriptTooLarge: { ...INFO },
    capabilities: { features: ['session_transcript_compact'] },
    workspaceCwd: '/ws',
    sessionContext: { kind: 'workspace', cwd: '/ws' },
  };
  state.exportMock.mockReset().mockResolvedValue({
    content: '<html></html>',
    mimeType: 'text/html',
    filename: 'big-1.html',
  });
  state.workspace = {
    baseUrl: 'https://daemon.example',
    token: 'tok',
    workspaceCwd: '/ws',
    client: {},
    actions: { exportSession: state.exportMock },
  };
  state.loadSession.mockReset().mockResolvedValue(undefined);
  state.compactMock.mockReset();
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn(() => 'blob:mock'),
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: vi.fn(),
  });
  anchorClickSpy = vi
    .spyOn(HTMLAnchorElement.prototype, 'click')
    .mockImplementation(() => {});
});

afterEach(() => {
  act(() => root?.unmount());
  anchorClickSpy.mockRestore();
  vi.unstubAllGlobals();
  container?.remove();
  container = null;
  root = null;
  vi.clearAllMocks();
});

async function mount(
  language: WebShellLanguage = 'en',
  readOnly = false,
): Promise<HTMLDivElement> {
  await loadLanguage(language);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider language={language}>
        <TranscriptTooLargeNotice
          connection={state.connection as unknown as DaemonConnectionState}
          readOnly={readOnly}
        />
      </I18nProvider>,
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  return container;
}

function query(testId: string): HTMLElement | null {
  return container!.querySelector(`[data-testid="${testId}"]`);
}

async function click(testId: string): Promise<void> {
  const el = query(testId);
  expect(el).not.toBeNull();
  await act(async () => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

describe('TranscriptTooLargeNotice', () => {
  it('renders nothing without transcript-too-large state', async () => {
    state.connection = {};
    const el = await mount();
    expect(query('transcript-too-large-notice')).toBeNull();
    expect(el.textContent).toBe('');
  });

  it('shows the title, size figure, and compact action when supported', async () => {
    await mount();
    expect(query('transcript-too-large-notice')).not.toBeNull();
    expect(query('transcript-too-large-size')?.textContent).toBe(
      '1.27 GiB / 1.00 GiB',
    );
    expect(query('transcript-too-large-compact')?.textContent).toContain(
      'Compact losslessly & reopen',
    );
    expect(query('transcript-too-large-reopen')).not.toBeNull();
  });

  it('hides the compact action in a read-only pane and keeps the escape actions', async () => {
    await mount('en', true);
    expect(query('transcript-too-large-notice')).not.toBeNull();
    expect(query('transcript-too-large-compact')).toBeNull();
    expect(query('transcript-too-large-download')).not.toBeNull();
    expect(query('transcript-too-large-reopen')).not.toBeNull();
  });

  it('renders the diagnostic and actions in zh-CN', async () => {
    await mount('zh-CN');
    expect(query('transcript-too-large-notice')?.textContent).toContain(
      '会话历史过大，无法打开',
    );
    expect(query('transcript-too-large-compact')?.textContent).toContain(
      '无损压缩并重新打开',
    );
    expect(query('transcript-too-large-reopen')?.textContent).toContain(
      '重新尝试打开',
    );
  });

  it('falls back to the upgrade hint and download action without the capability', async () => {
    state.connection = {
      ...state.connection,
      capabilities: { features: [] },
    };
    await mount();
    expect(query('transcript-too-large-compact')).toBeNull();
    // Assert on the rendered copy, not on a test id the component never emits:
    // the card must not recommend a subcommand the CLI does not register.
    expect(query('transcript-too-large-notice')?.textContent).not.toMatch(
      /qwen\s+sessions?\b|--compact/,
    );
    expect(query('transcript-too-large-notice')?.textContent).toContain(
      'does not support online compaction',
    );
    expect(query('transcript-too-large-download')?.textContent).toContain(
      'Download transcript',
    );
    expect(query('transcript-too-large-reopen')).not.toBeNull();
  });

  it('renders the fallback download action in zh-CN', async () => {
    state.connection = { ...state.connection, capabilities: { features: [] } };
    await mount('zh-CN');
    expect(query('transcript-too-large-notice')?.textContent).toContain(
      '当前 daemon 不支持在线压缩',
    );
    expect(query('transcript-too-large-download')?.textContent).toContain(
      '下载会话记录',
    );
  });

  it('sends the recovery HTML to Android and surfaces a failed save', async () => {
    state.connection = { ...state.connection, capabilities: { features: [] } };
    vi.stubGlobal('Blob', NodeBlob);
    const { bridge, frames, reply } = installBridge(false);
    await mount();
    await click('transcript-too-large-download');
    expect(bridge.postMessage).toHaveBeenCalledWith(
      expect.stringContaining('"name":"big-1.html"'),
    );
    expect(new TextDecoder().decode(frames[0].subarray(36))).toBe(
      '<html></html>',
    );
    expect(anchorClickSpy).not.toHaveBeenCalled();
    await act(async () => reply('error', { error: 'Provider is full' }));
    expect(container?.textContent).toContain('Provider is full');

    await click('transcript-too-large-download');
    await act(async () => reply('cancelled'));
    expect(frames).toHaveLength(2);
    expect(container?.textContent).not.toContain('Provider is full');
    expect(
      query('transcript-too-large-download')?.hasAttribute('disabled'),
    ).toBe(false);
  });

  it('downloads the transcript through the export action', async () => {
    state.connection = { ...state.connection, capabilities: { features: [] } };
    await mount();
    await click('transcript-too-large-download');
    expect(state.exportMock).toHaveBeenCalledWith('big-1', 'html');
    expect(URL.createObjectURL).toHaveBeenCalledOnce();
    expect(anchorClickSpy).toHaveBeenCalledOnce();
    // The shared download helper defers the revoke: revoking synchronously
    // after click() can abort a download the browser resolves asynchronously.
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1100));
    });
    expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
  });

  it('downloads from a non-primary workspace through its own client', async () => {
    const workspaceExport = vi.fn().mockResolvedValue({
      content: '<html></html>',
      mimeType: 'text/html',
      filename: 'big-1.html',
    });
    const workspaceByCwd = vi.fn(() => ({
      exportSession: workspaceExport,
    }));
    state.connection = {
      transcriptTooLarge: { ...INFO },
      capabilities: { features: [] },
      workspaceCwd: '/other',
      sessionContext: { kind: 'workspace', cwd: '/other' },
    };
    state.workspace = {
      baseUrl: 'https://daemon.example',
      token: 'tok',
      workspaceCwd: '/primary',
      client: { workspaceByCwd },
      actions: { exportSession: state.exportMock },
    };
    await mount();
    await click('transcript-too-large-download');
    expect(workspaceByCwd).toHaveBeenCalledWith('/other');
    expect(workspaceExport).toHaveBeenCalledWith('big-1', { format: 'html' });
    expect(state.exportMock).not.toHaveBeenCalled();
  });

  it('downloads a standalone session through the standalone export route', async () => {
    const exportStandaloneSession = vi.fn().mockResolvedValue({
      content: '<html></html>',
      mimeType: 'text/html',
      filename: 'big-1.html',
    });
    state.connection = {
      transcriptTooLarge: { ...INFO },
      capabilities: { features: [] },
      workspaceCwd: undefined,
      sessionContext: { kind: 'standalone' },
      standaloneSession: {
        projectlessOutputDirectory: '/out',
        workingDirectory: '/wd',
      },
    };
    state.workspace = {
      baseUrl: 'https://daemon.example',
      token: 'tok',
      workspaceCwd: '/ws',
      client: { exportStandaloneSession },
      actions: { exportSession: state.exportMock },
    };
    await mount();
    await click('transcript-too-large-download');
    expect(exportStandaloneSession).toHaveBeenCalledWith('big-1', {
      format: 'html',
    });
    expect(state.exportMock).not.toHaveBeenCalled();
  });

  it('surfaces an export failure while keeping reopen available', async () => {
    state.connection = { ...state.connection, capabilities: { features: [] } };
    state.exportMock.mockRejectedValue(new Error('export boom'));
    await mount();
    await click('transcript-too-large-download');
    expect(query('transcript-too-large-export-error')?.textContent).toContain(
      'Download failed: export boom',
    );
    expect(query('transcript-too-large-reopen')).not.toBeNull();
  });

  it('offers reopening instead of compaction for a retryable error', async () => {
    state.connection = {
      transcriptTooLarge: { ...INFO, retryable: true, dimension: 'index' },
      capabilities: { features: ['session_transcript_compact'] },
      sessionContext: { kind: 'workspace', cwd: '/ws' },
    };
    await mount();
    expect(query('transcript-too-large-compact')).toBeNull();
    expect(query('transcript-too-large-transient')).not.toBeNull();
    expect(query('transcript-too-large-download')).not.toBeNull();
    expect(query('transcript-too-large-reopen')).not.toBeNull();
  });

  it('offers reopening instead of compaction for the replay dimension', async () => {
    state.connection = {
      transcriptTooLarge: { ...INFO, dimension: 'replay' },
      capabilities: { features: ['session_transcript_compact'] },
      sessionContext: { kind: 'workspace', cwd: '/ws' },
    };
    await mount();
    expect(query('transcript-too-large-compact')).toBeNull();
    expect(query('transcript-too-large-reopen')).not.toBeNull();
  });

  it('compacts, shows feedback, and reopens the session', async () => {
    state.compactMock.mockImplementation(async (opts) => {
      opts.onCompacted?.(COMPACTED);
      await opts.reload();
      return { kind: 'success', data: COMPACTED };
    });
    await mount();
    await click('transcript-too-large-compact');
    expect(state.compactMock).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'https://daemon.example',
        sessionId: 'big-1',
        workspaceCwd: '/ws',
      }),
    );
    const compactArgs = state.compactMock.mock.calls[0]?.[0] as
      | { signal?: AbortSignal }
      | undefined;
    // Without a caller signal the REST bridge inherits its 30 s default, which
    // a >1 GiB lossless rewrite can exceed.
    expect(compactArgs?.signal).toBeInstanceOf(AbortSignal);
    expect(compactArgs?.signal?.aborted).toBe(false);
    // The before/after feedback renders immediately; the reopen is held briefly
    // so the result is readable before the card unmounts.
    expect(query('transcript-too-large-compacted')?.textContent).toContain(
      '1.27 GiB → 153.1 MiB',
    );
    expect(state.loadSession).not.toHaveBeenCalled();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    });
    expect(state.loadSession).toHaveBeenCalledWith('big-1', {
      workspaceCwd: '/ws',
      sessionContext: { kind: 'workspace', cwd: '/ws' },
    });
  });

  it('surfaces a reopen failure after compaction instead of sticking', async () => {
    state.loadSession.mockRejectedValue(new Error('reopen gone'));
    state.compactMock.mockImplementation(async (opts) => {
      opts.onCompacted?.(COMPACTED);
      await opts.reload();
      return { kind: 'success', data: COMPACTED };
    });
    await mount();
    await click('transcript-too-large-compact');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    });
    expect(query('transcript-too-large-error')?.textContent).toContain(
      'Reopen failed: reopen gone',
    );
    expect(query('transcript-too-large-compact')?.textContent).toContain(
      'Compact losslessly & reopen',
    );
    expect(query('transcript-too-large-reopen')).not.toBeNull();
  });

  it('disables the compact action while compacting', async () => {
    let resolveCompact: (value: unknown) => void = () => {};
    state.compactMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCompact = resolve;
        }),
    );
    await mount();
    await click('transcript-too-large-compact');
    const button = query('transcript-too-large-compact') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.textContent).toContain('Compacting…');
    await act(async () => {
      resolveCompact({ kind: 'busy' });
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  });

  it('explains already_compact and stops offering compaction', async () => {
    state.compactMock.mockResolvedValue({
      kind: 'success',
      data: { ...COMPACTED, status: 'already_compact' },
    });
    await mount();
    await click('transcript-too-large-compact');
    expect(
      query('transcript-too-large-already-compact')?.textContent,
    ).toContain('no automatically reclaimable redundant snapshots');
    expect(query('transcript-too-large-compact')).toBeNull();
    expect(state.loadSession).not.toHaveBeenCalled();
  });

  it('offers the export escape once compaction has nothing left to reclaim', async () => {
    state.compactMock.mockResolvedValue({
      kind: 'success',
      data: { ...COMPACTED, status: 'already_compact' },
    });
    await mount();
    await click('transcript-too-large-compact');
    // Reopening lands on the same 413 forever, so the card must still offer a
    // way out instead of looping between reopen and already_compact.
    expect(query('transcript-too-large-download')).not.toBeNull();
    await click('transcript-too-large-download');
    expect(state.exportMock).toHaveBeenCalledWith('big-1', 'html');
    expect(anchorClickSpy).toHaveBeenCalledOnce();
  });

  it('surfaces session_busy with a retry action', async () => {
    state.compactMock.mockResolvedValue({ kind: 'busy' });
    await mount();
    await click('transcript-too-large-compact');
    expect(query('transcript-too-large-busy')?.textContent).toContain(
      'another client',
    );
    expect(query('transcript-too-large-compact')?.textContent).toContain(
      'Retry',
    );
  });

  it('surfaces a generic failure with the reason and a retry action', async () => {
    state.compactMock.mockResolvedValue({ kind: 'error', message: 'boom' });
    await mount();
    await click('transcript-too-large-compact');
    expect(query('transcript-too-large-error')?.textContent).toContain(
      'Compaction failed: boom',
    );
    expect(query('transcript-too-large-compact')?.textContent).toContain(
      'Retry',
    );
  });

  it('reopens the session from the reopen action', async () => {
    await mount();
    await click('transcript-too-large-reopen');
    expect(state.loadSession).toHaveBeenCalledWith('big-1', {
      workspaceCwd: '/ws',
      sessionContext: { kind: 'workspace', cwd: '/ws' },
    });
  });

  it('surfaces a reopen failure instead of dropping the rejection', async () => {
    state.loadSession.mockRejectedValue(new Error('daemon gone'));
    await mount();
    await click('transcript-too-large-reopen');
    expect(query('transcript-too-large-error')?.textContent).toContain(
      'Reopen failed: daemon gone',
    );
  });

  it('shows the measured axis size for non-snapshot dimensions', async () => {
    state.connection = {
      transcriptTooLarge: {
        ...INFO,
        dimension: 'index',
        snapshotSize: 1358873327,
        measuredBytes: 160563200,
        maxBytes: 326446972,
      },
      capabilities: { features: ['session_transcript_compact'] },
      workspaceCwd: '/ws',
      sessionContext: { kind: 'workspace', cwd: '/ws' },
    };
    await mount();
    expect(query('transcript-too-large-size')?.textContent).toBe(
      '153.1 MiB / 311.3 MiB',
    );
    expect(query('transcript-too-large-notice')?.textContent).toContain(
      'Measured size / limit',
    );
  });

  it('does not borrow the workspace cwd for a standalone session', async () => {
    state.connection = {
      transcriptTooLarge: { ...INFO },
      capabilities: { features: ['session_transcript_compact'] },
      workspaceCwd: undefined,
      sessionContext: { kind: 'standalone' },
      standaloneSession: {
        projectlessOutputDirectory: '/out',
        workingDirectory: '/wd',
      },
    };
    state.compactMock.mockResolvedValue({ kind: 'busy' });
    await mount();
    await click('transcript-too-large-reopen');
    expect(state.loadSession).toHaveBeenCalledWith('big-1', {
      workspaceCwd: undefined,
      sessionContext: { kind: 'standalone' },
    });
    await click('transcript-too-large-compact');
    expect(state.compactMock).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceCwd: undefined }),
    );
  });

  it('treats a standaloneSession without sessionContext as non-workspace', async () => {
    state.connection = {
      transcriptTooLarge: { ...INFO },
      capabilities: { features: ['session_transcript_compact'] },
      workspaceCwd: undefined,
      standaloneSession: {
        projectlessOutputDirectory: '/out',
        workingDirectory: '/wd',
      },
    };
    await mount();
    await click('transcript-too-large-reopen');
    expect(state.loadSession).toHaveBeenCalledWith('big-1', {
      workspaceCwd: undefined,
      sessionContext: undefined,
    });
  });

  it('stops offering compaction once the session is not_found', async () => {
    state.compactMock.mockResolvedValue({ kind: 'not_found' });
    await mount();
    await click('transcript-too-large-compact');
    expect(query('transcript-too-large-not-found')?.textContent).toContain(
      'no longer exists',
    );
    expect(query('transcript-too-large-compact')).toBeNull();
    expect(query('transcript-too-large-reopen')).not.toBeNull();
    expect(state.loadSession).not.toHaveBeenCalled();
  });

  it('re-enables the action if a daemon answers with an unsolicited dry_run', async () => {
    state.compactMock.mockResolvedValue({
      kind: 'success',
      data: { ...COMPACTED, status: 'dry_run' },
    });
    await mount();
    await click('transcript-too-large-compact');
    const button = query('transcript-too-large-compact') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(button.textContent).toContain('Compact losslessly & reopen');
    expect(state.loadSession).not.toHaveBeenCalled();
  });

  it('settles the compact flow when the card unmounts during the feedback hold', async () => {
    let compactSettled = false;
    state.compactMock.mockImplementation(async (opts) => {
      opts.onCompacted?.(COMPACTED);
      await opts.reload();
      compactSettled = true;
      return { kind: 'success', data: COMPACTED };
    });
    await mount();
    await click('transcript-too-large-compact');
    expect(query('transcript-too-large-compacted')).not.toBeNull();
    act(() => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(compactSettled).toBe(true);
    expect(state.loadSession).not.toHaveBeenCalled();
  });

  it('keeps reopen inert when the 413 carries no sessionId', async () => {
    state.connection = {
      transcriptTooLarge: {
        snapshotSize: 1358873327,
        maxBytes: 1073741824,
        message: 'Transcript snapshot ... too large to index',
      },
      capabilities: { features: ['session_transcript_compact'] },
      workspaceCwd: '/ws',
      sessionContext: { kind: 'workspace', cwd: '/ws' },
    };
    await mount();
    expect(query('transcript-too-large-notice')).not.toBeNull();
    expect(query('transcript-too-large-compact')).toBeNull();
    expect(query('transcript-too-large-download')).toBeNull();
    const reopen = query('transcript-too-large-reopen') as HTMLButtonElement;
    expect(reopen).not.toBeNull();
    // A live-looking Reopen that resolves without doing anything would leave
    // the card with no working action at all.
    expect(reopen.disabled).toBe(true);
  });

  it('aborts the compact request at the 120s deadline and offers a retry', async () => {
    await loadLanguage('en');
    let signal: AbortSignal | undefined;
    state.compactMock.mockImplementation(
      (opts: { signal?: AbortSignal }) =>
        new Promise((_, reject) => {
          signal = opts.signal;
          opts.signal?.addEventListener('abort', () => {
            reject(
              new DOMException('This operation was aborted', 'AbortError'),
            );
          });
        }),
    );

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <TranscriptTooLargeNotice
            connection={state.connection as unknown as DaemonConnectionState}
          />
        </I18nProvider>,
      );
    });

    vi.useFakeTimers();
    try {
      await act(async () => {
        query('transcript-too-large-compact')!.dispatchEvent(
          new MouseEvent('click', { bubbles: true }),
        );
      });
      expect(signal?.aborted).toBe(false);
      await act(async () => {
        vi.advanceTimersByTime(119_999);
      });
      expect(signal?.aborted).toBe(false);
      await act(async () => {
        vi.advanceTimersByTime(1);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(signal?.aborted).toBe(true);
      expect(query('transcript-too-large-error')?.textContent).toContain(
        'Compaction failed',
      );
      const button = query('transcript-too-large-compact') as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      expect(button.textContent).toContain('Retry');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not stray-reload when the card unmounts mid-compact', async () => {
    let finishCompact: () => void = () => {};
    state.compactMock.mockImplementation(
      (opts: {
        onCompacted?: (data: typeof COMPACTED) => void;
        reload: () => Promise<void>;
      }) =>
        new Promise((resolve) => {
          finishCompact = () => {
            opts.onCompacted?.(COMPACTED);
            void opts
              .reload()
              .then(() => resolve({ kind: 'success', data: COMPACTED }));
          };
        }),
    );
    await mount();
    await click('transcript-too-large-compact');
    // Unmount while the compact request is still in flight.
    act(() => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    await act(async () => {
      finishCompact();
      await new Promise((resolve) => setTimeout(resolve, 1100));
    });
    expect(state.loadSession).not.toHaveBeenCalled();
  });
});
