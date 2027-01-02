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
    provider = makeProvider(summary),
    language: 'en' | 'zh-CN' = 'en',
  ) {
    await act(async () => {
      root.render(
        <I18nProvider language={language}>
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
      expectedText: 'External · Agent files only',
    },
    {
      label: 'external-shell enabled session',
      foregroundShell: true,
      expectedMode: 'external-shell',
      expectedText: 'External · Agent files + Shell',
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

  it.each([true, false])(
    'restores wide panel focus to a surviving target (host: %s)',
    async (host) => {
      const bounds = vi
        .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
        .mockReturnValue(new DOMRect(0, 0, 1200, 800));
      try {
        const summary = makeManagedSessionSummary('s1', {
          lastSequence: 1,
          workerEnvironment: { platform: 'linux', arch: 'arm64' },
          capabilities: { canSend: true, canCancel: false },
        });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let released = false;
        await renderSession(summary, host, {
          ...makeProvider(summary),
          getSession: async () =>
            released
              ? { ...summary, lastSequence: 2, workerEnvironment: undefined }
              : summary,
          async *subscribeEvents() {
            await gate;
            yield {
              id: 2,
              at: 2,
              sessionId: 's1',
              turnId: '',
              type: 'runtime_released' as const,
            };
          },
        });
        const trigger = container.querySelector<HTMLButtonElement>(
          '[data-web-shell-environment-toggle]',
        )!;
        const close = () =>
          container
            .querySelector<HTMLButtonElement>(
              '[data-managed-task-panel="side"] button',
            )!
            .click();
        await act(async () => trigger.click());
        await act(async () => close());
        expect(document.activeElement).toBe(trigger);
        await act(async () => trigger.click());
        released = true;
        await act(async () => release());
        expect(
          container.querySelector('[data-managed-task-panel]')?.textContent,
        ).toContain('Unavailable');
        await act(async () => close());
        expect(trigger.isConnected).toBe(false);
        const fallback =
          container.querySelector('nav[aria-label="Managed sessions"]') ??
          container.querySelector('[data-web-shell-focus-region]');
        expect(document.activeElement === fallback).toBe(true);
      } finally {
        bounds.mockRestore();
      }
    },
  );

  it('shows detail-only Worker facts without task access and clears them on switch', async () => {
    const workerEnvironment = {
      platform: 'linux',
      arch: 'riscv64',
      osVersion: '6.10',
      shell: '/bin/fish',
      executionEnvironment: 'container',
      capabilities: { shell: 'approval_required', files: false, git: true },
    };
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'http://localhost',
      fetch: async () =>
        Response.json({
          sessionId: 's-worker',
          status: 'ACTIVE',
          createdAt: 1,
          updatedAt: 2,
          environment: { workerEnvironment },
        }),
    });
    const summary = await provider.getSession('s-worker', { clientId: 'test' });
    expect(summary.workerEnvironment).toEqual(workerEnvironment);
    const tasks = { list: vi.fn(), get: vi.fn(), listEvents: vi.fn() };
    await renderSession(summary, false, { ...makeProvider(summary), tasks });
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-environment-toggle]',
    );
    expect(toggle).not.toBeNull();
    await act(async () => toggle!.click());
    const panel = document.querySelector('[data-managed-task-panel]');
    for (const text of [
      'linux',
      'riscv64',
      '6.10',
      '/bin/fish',
      'container',
      'Model Shell',
      'Approval required',
      'Filesdisabled',
      'Gitenabled',
    ]) {
      expect(panel?.textContent).toContain(text);
    }
    expect(panel?.textContent).not.toContain('Terminal');
    expect(tasks.list).not.toHaveBeenCalled();
    await renderSession(makeManagedSessionSummary('s-other'), false);
    expect(document.body.textContent).not.toContain('riscv64');
  });

  it.each([undefined, null, { state: 'READY' }, { workerEnvironment: null }])(
    'ignores top-level Worker facts when environment is %j',
    async (environment) => {
      const provider = createJavaManagedAgentProvider({
        baseUrl: 'http://localhost',
        fetch: async () =>
          Response.json({
            sessionId: 's-worker',
            status: 'ACTIVE',
            environment,
            workerEnvironment: { platform: 'linux', arch: 'stale' },
          }),
      });
      const summary = await provider.getSession('s-worker', {
        clientId: 'test',
      });
      expect(summary.workerEnvironment).toBeUndefined();
    },
  );

  it('omits incomplete Worker facts and does not infer capabilities from foregroundShell', async () => {
    const summary = makeManagedSessionSummary('partial', {
      workerEnvironment: { platform: 'linux', arch: '  ' },
      capabilities: { canSend: true, canCancel: false, foregroundShell: true },
    });
    await renderSession(summary, true);
    expect(
      container.querySelector('[data-web-shell-environment-toggle]'),
    ).toBeNull();
    await renderSession(
      { ...summary, workerEnvironment: { platform: 'linux', arch: 'arm64' } },
      true,
    );
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-environment-toggle]',
    );
    await act(async () => toggle!.click());
    const panel = document.querySelector('[data-managed-task-panel]');
    expect(panel?.textContent).toContain('arm64');
    expect(panel?.querySelectorAll('dt')).toHaveLength(1);
  });

  it.each([
    {
      language: 'en' as const,
      envToggle: 'Toggle environment information',
      envHeading: 'Environment',
      tasksLabel: 'Session tasks',
    },
    {
      language: 'zh-CN' as const,
      envToggle: '切换环境信息',
      envHeading: '环境信息',
      tasksLabel: '会话任务',
    },
  ])(
    'syncs the header button label with the panel heading across Worker release and session switches ($language)',
    async ({ language, envToggle, envHeading, tasksLabel }) => {
      const boundSummary = makeManagedSessionSummary('s-bound', {
        workerEnvironment: { platform: 'linux', arch: 'x64' },
        capabilities: { canSend: true, canCancel: false, tasks: true },
      });
      const releasedSummary = makeManagedSessionSummary('s-bound', {
        lastSequence: 2,
        workerEnvironment: undefined,
        capabilities: { canSend: true, canCancel: false, tasks: true },
      });
      const tasksOnlySummary = makeManagedSessionSummary('s-tasks-only', {
        workerEnvironment: undefined,
        capabilities: { canSend: true, canCancel: false, tasks: true },
      });
      const tasks = {
        list: vi.fn().mockResolvedValue({ data: [], hasMore: false }),
        get: vi.fn(),
        listEvents: vi.fn(),
      };
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let released = false;
      const provider: ManagedAgentProvider = {
        ...makeProvider(boundSummary),
        tasks,
        getSession: vi.fn(async (id: string) => {
          if (id === 's-tasks-only') return tasksOnlySummary;
          return released ? releasedSummary : boundSummary;
        }),
        async *subscribeEvents(id: string) {
          if (id !== 's-bound') return;
          await gate;
          yield {
            id: 2,
            at: 2,
            sessionId: 's-bound',
            turnId: '',
            type: 'runtime_released' as const,
          };
        },
      };

      await renderSession(boundSummary, true, provider, language);
      const getToggle = () =>
        container.querySelector<HTMLButtonElement>(
          '[data-web-shell-environment-toggle]',
        )!;
      expect(getToggle().getAttribute('aria-label')).toBe(envToggle);
      expect(getToggle().getAttribute('title')).toBe(envToggle);

      await act(async () => getToggle().click());
      expect(
        document.querySelector('[role="dialog"] h2')?.textContent?.trim(),
      ).toBe(envHeading);

      // Switching to a tasks-only session updates tooltip and accessible name together.
      await renderSession(tasksOnlySummary, true, provider, language);
      expect(getToggle().getAttribute('aria-label')).toBe(tasksLabel);
      expect(getToggle().getAttribute('title')).toBe(tasksLabel);

      // Returning to the bound session restores the environment label.
      await renderSession(boundSummary, true, provider, language);
      expect(getToggle().getAttribute('aria-label')).toBe(envToggle);
      expect(getToggle().getAttribute('title')).toBe(envToggle);

      // Releasing the Worker updates the label to match the tasks-only panel heading.
      released = true;
      await act(async () => release());
      expect(getToggle().getAttribute('aria-label')).toBe(tasksLabel);
      expect(getToggle().getAttribute('title')).toBe(tasksLabel);

      await act(async () => getToggle().click());
      expect(
        document.querySelector('[role="dialog"] h2')?.textContent?.trim(),
      ).toBe(tasksLabel);
    },
  );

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

  it.each([undefined, true, false])(
    'keeps preview independent of Agent Shell (%s) and user controls',
    async (foregroundShell) => {
      const mode =
        foregroundShell === undefined
          ? 'external-files'
          : foregroundShell
            ? 'external-shell'
            : 'external-shell-disabled';
      for (const terminal of [false, true]) {
        for (const userShell of [false, true]) {
          const summary = makeManagedSessionSummary('s-preview', {
            workspace: {
              workspaceId: 'pw_ws',
              cwdRelative: '.',
              contextRevision: 1,
              filesSupported: false,
              filePreviewSupported: true,
            },
            capabilities: {
              canSend: true,
              canCancel: false,
              workspaceTurns: true,
              foregroundShell,
              terminal,
              userShell,
            },
          });
          const titles = [];
          for (const filePreview of [false, true]) {
            await act(async () =>
              root.render(
                <ExternalWorkspaceExecutionBadge
                  summary={summary}
                  language="en"
                  filePreview={filePreview}
                />,
              ),
            );
            titles.push(
              container.querySelector<HTMLElement>(
                `[data-managed-session-execution-mode="${mode}"]`,
              )!.title,
            );
          }
          const [off, on] = titles;
          expect(off).toContain('file browser');
          expect(on).toBe(
            `${off.split('Your controls:')[0]}Your controls: read-only file preview. Interactive terminal: ${terminal ? 'available' : 'unavailable'}. Direct shell commands: ${userShell ? 'available' : 'unavailable'}.`,
          );
        }
      }
    },
  );

  it.each([
    {
      language: 'en' as const,
      terminal: false,
      userShell: false,
      expectedLabel: 'External · Agent files + Shell',
      expectedTitle:
        'Agent tools: files and foreground Shell commands. Your controls: file browser, interactive terminal, and direct shell commands are unavailable.',
    },
    {
      language: 'en' as const,
      terminal: true,
      userShell: false,
      expectedLabel: 'External · Agent files + Shell',
      expectedTitle:
        'Agent tools: files and foreground Shell commands. Your controls: interactive terminal available; file browser and direct shell commands are unavailable.',
    },
    {
      language: 'en' as const,
      terminal: false,
      userShell: true,
      expectedLabel: 'External · Agent files + Shell',
      expectedTitle:
        'Agent tools: files and foreground Shell commands. Your controls: direct shell commands available; file browser and interactive terminal are unavailable.',
    },
    {
      language: 'en' as const,
      terminal: true,
      userShell: true,
      expectedLabel: 'External · Agent files + Shell',
      expectedTitle:
        'Agent tools: files and foreground Shell commands. Your controls: interactive terminal and direct shell commands available; file browser is unavailable.',
    },
    {
      language: 'zh-CN' as const,
      terminal: false,
      userShell: false,
      expectedLabel: '外部工作区 · Agent 文件 + Shell',
      expectedTitle:
        'Agent 工具：支持文件操作与前台 Shell 命令。当前界面：不支持文件浏览、交互式终端和直接 Shell 命令。',
    },
  ])(
    'distinguishes agent tools from user controls in $language (terminal=$terminal, userShell=$userShell)',
    async ({ language, terminal, userShell, expectedLabel, expectedTitle }) => {
      const summary = makeManagedSessionSummary('s-cap', {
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
          terminal,
          userShell,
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
      const badge = container.querySelector(
        '[data-managed-session-execution-mode="external-shell"]',
      );
      expect(badge?.textContent).toBe(expectedLabel);
      expect(badge?.getAttribute('title')).toBe(expectedTitle);
    },
  );
});
