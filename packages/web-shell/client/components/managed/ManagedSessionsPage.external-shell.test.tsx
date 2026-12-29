// @vitest-environment jsdom
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ExternalWorkspaceExecutionBadge } from './ExternalWorkspaceExecutionBadge';
import { ManagedSessionsPage } from './ManagedSessionsPage';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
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

vi.mock('../MessageList', () => ({ MessageList: () => null }));
vi.mock('../ChatEditor', async () => {
  const { forwardRef } = await import('react');
  return { ChatEditor: forwardRef(() => null) };
});

function makeProvider(
  summary: ManagedAgentSessionSummary,
): ManagedAgentProvider {
  return {
    storageKey: 'managed-external-shell',
    canCancel: false,
    listSessions: vi.fn().mockResolvedValue({ sessions: [summary] }),
    getSession: vi.fn().mockResolvedValue(summary),
    getTranscript: vi.fn().mockResolvedValue(makeManagedSessionTranscript()),
    subscribeEvents: vi.fn().mockImplementation(emptyManagedEventStream),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
  };
}

describe('ManagedSessionsPage external workspace execution mode indicator', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    stubMatchMedia(true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    window.localStorage?.clear();
    vi.unstubAllGlobals();
  });

  async function renderSession(
    summary: ManagedAgentSessionSummary,
    hostSessionOnly: boolean,
  ) {
    const provider = makeProvider(summary);
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId={summary.sessionId}
            managedAgentProvider={provider}
            hostSessionOnly={hostSessionOnly}
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });
  }

  it.each([
    {
      label: 'files-only external session',
      foregroundShell: undefined,
      expectedMode: 'external-files',
      expectedText: 'External · Files only',
    },
    {
      label: 'external-shell enabled session',
      foregroundShell: true,
      expectedMode: 'external-shell',
      expectedText: 'External · Files + Shell',
    },
    {
      label: 'external-shell disabled session',
      foregroundShell: false,
      expectedMode: 'external-shell-disabled',
      expectedText: 'External · Shell unavailable',
    },
  ])(
    'displays $label in both home and standalone headers',
    async ({ foregroundShell, expectedMode, expectedText }) => {
      const summary = makeManagedSessionSummary('s-ext', {
        workspace: {
          workspaceId: 'pw_ws_1',
          cwdRelative: '.',
          contextRevision: 1,
          filesSupported: false,
        },
        capabilities: {
          canSend: foregroundShell !== false,
          canCancel: false,
          workspaceTurns: true,
          ...(foregroundShell !== undefined ? { foregroundShell } : {}),
        },
      });

      await renderSession(summary, true);
      await vi.waitFor(() => {
        const badge = container.querySelector(
          `[data-managed-session-execution-mode="${expectedMode}"]`,
        );
        expect(badge).not.toBeNull();
        expect(badge?.textContent).toBe(expectedText);
      });

      const blockedMessage = 'cannot start a new turn';
      expect(container.textContent?.includes(blockedMessage)).toBe(
        foregroundShell === false,
      );
      await renderSession(summary, false);
      await vi.waitFor(() => {
        const badge = container.querySelector(
          `[data-managed-session-execution-mode="${expectedMode}"]`,
        );
        expect(badge).not.toBeNull();
        expect(badge?.textContent).toBe(expectedText);
        expect(container.textContent?.includes(blockedMessage)).toBe(
          foregroundShell === false,
        );
      });
    },
  );

  it('does not render an external-workspace execution badge on local workspace sessions', async () => {
    const localSummary = makeManagedSessionSummary('s-local', {
      workspace: {
        workspaceId: 'local_ws_1',
        cwdRelative: '.',
        contextRevision: 1,
        filesSupported: true,
      },
      capabilities: {
        canSend: true,
        canCancel: false,
        workspaceTurns: true,
        foregroundShell: true,
      },
    });

    await renderSession(localSummary, true);
    await vi.waitFor(() => {
      expect(container.textContent).toContain('s-local');
    });
    expect(
      container.querySelector('[data-managed-session-execution-mode]'),
    ).toBeNull();
  });

  it('preserves capabilities.foregroundShell in createJavaManagedAgentProvider.getSession', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body =
          typeof init?.body === 'string'
            ? (JSON.parse(init.body) as { sessionId?: string })
            : {};
        if (body.sessionId === 's-shell') {
          return new Response(
            JSON.stringify({
              sessionId: 's-shell',
              status: 'ACTIVE',
              createdAt: 1,
              updatedAt: 2,
              lastSequence: 5,
              workspace: {
                workspaceId: 'pw_ws_1',
                cwdRelative: '.',
                contextRevision: 1,
                state: 'ready',
                filesSupported: false,
              },
              capabilities: {
                workspaceTurns: true,
                foregroundShell: true,
                tasks: true,
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            sessionId: 's-files',
            status: 'ACTIVE',
            createdAt: 1,
            updatedAt: 2,
            lastSequence: 5,
            workspace: {
              workspaceId: 'pw_ws_1',
              cwdRelative: '.',
              contextRevision: 1,
              state: 'ready',
              filesSupported: false,
            },
            capabilities: {
              workspaceTurns: true,
              tasks: true,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    );

    const provider = createJavaManagedAgentProvider({
      baseUrl: 'http://127.0.0.1:4181',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const shellSession = await provider.getSession('s-shell', {
      clientId: 'test',
    });
    expect(shellSession.workspace?.filesSupported).toBe(false);
    expect(shellSession.capabilities.foregroundShell).toBe(true);

    const filesSession = await provider.getSession('s-files', {
      clientId: 'test',
    });
    expect(filesSession.workspace?.filesSupported).toBe(false);
    expect(filesSession.capabilities.foregroundShell).toBeUndefined();
  });

  it.each([
    ['en', 'worker’s Shell capability', 'server policy'],
    ['zh-CN', '节点的 Shell 能力', '服务端策略'],
  ] as const)(
    'explains both possible causes of unavailable Shell in %s',
    async (language, node, policy) => {
      const summary = makeManagedSessionSummary('unavailable', {
        workspace: {
          workspaceId: 'pw_existing',
          cwdRelative: '.',
          contextRevision: 1,
          filesSupported: false,
        },
        capabilities: {
          canSend: false,
          canCancel: false,
          workspaceTurns: true,
          foregroundShell: false,
        },
      });
      await act(async () =>
        root.render(
          <ExternalWorkspaceExecutionBadge
            summary={summary}
            language={language}
          />,
        ),
      );
      const title = container
        .querySelector('[data-managed-session-execution-mode]')
        ?.getAttribute('title');
      expect(title).toContain(node);
      expect(title).toContain(policy);
    },
  );

  it('forwards ref directly to a native DOM span without React function-component ref warnings', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ref = createRef<HTMLSpanElement>();
    const summary = makeManagedSessionSummary('s-ref', {
      workspace: {
        workspaceId: 'pw_ws_1',
        cwdRelative: '.',
        contextRevision: 1,
        filesSupported: false,
      },
      capabilities: {
        canSend: true,
        canCancel: false,
        workspaceTurns: true,
        foregroundShell: true,
      },
    });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ExternalWorkspaceExecutionBadge
            ref={ref}
            summary={summary}
            language="en"
          />
        </I18nProvider>,
      );
    });

    expect(ref.current).toBeInstanceOf(HTMLSpanElement);
    expect(
      ref.current?.getAttribute('data-managed-session-execution-mode'),
    ).toBe('external-shell');
    const refWarnings = errorSpy.mock.calls.filter((args) =>
      args.some((arg) =>
        String(arg).includes('Function components cannot be given refs'),
      ),
    );
    expect(refWarnings).toHaveLength(0);
    errorSpy.mockRestore();
  });
});
