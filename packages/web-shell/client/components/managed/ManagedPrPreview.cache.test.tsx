// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { JavaManagedAgentClient } from './java-managed-agent-client';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import { ManagedPrPreview } from './ManagedPrPreview';
import { ManagedWorkspaceNavigation } from './ManagedWorkspaceNavigation';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type { components } from './generated/managed-agent-api';

type Preview = components['schemas']['WebShellPrPreview'];
type PreviewApi = NonNullable<
  NonNullable<ManagedAgentProvider['githubPrs']>['preview']
>;

const row: components['schemas']['WebShellPrPreviewRow'] = {
  number: 42,
  headSha: 'a'.repeat(40),
  title: 'Cached preview row',
  author: 'alice',
  url: 'https://github.com/o/r/pull/42',
  isDraft: false,
  updatedAt: 1_710_000_000_000,
  ci: { state: 'unconfirmed' },
};

const checks: components['schemas']['WebShellPrPreviewChecks'] = {
  kind: 'previewChecks',
  version: 1,
  previewId: 'preview-hit',
  remainingMs: 15_000,
  observedAt: 1_710_000_050_000,
  number: 42,
  headSha: row.headSha,
  ci: { state: 'confirmed', value: 'passing' },
};

function renderPreview(
  api: PreviewApi,
  props: {
    workspaceId?: string;
    cwdRelative?: string;
    clientId?: string;
    summaryCacheEnabled?: boolean;
  } = {},
) {
  return render(
    <I18nProvider>
      <ManagedPrPreview
        api={api}
        workspaceId={props.workspaceId ?? 'ws-1'}
        cwdRelative={props.cwdRelative ?? '.'}
        clientId={props.clientId ?? 'client-1'}
        summaryCacheEnabled={props.summaryCacheEnabled}
        onClose={vi.fn()}
        onOpenFull={vi.fn()}
      />
    </I18nProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ManagedPrPreview summary cache (PR 2D)', () => {
  it('negotiates prefer on open, displays cached observation time, uses refresh on click, and omits summaryCacheMode on checks', async () => {
    const now = 1_710_000_060_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);

    let resolveRefresh!: (value: Preview) => void;
    const list = vi
      .fn<PreviewApi['list']>()
      .mockResolvedValueOnce({
        kind: 'preview',
        version: 1,
        previewId: 'preview-hit',
        remainingMs: 20_000,
        observedAt: now - 40_000,
        fromCache: true,
        cachedAt: now - 39_000,
        hasMore: false,
        rows: [row],
      })
      .mockImplementationOnce(
        () =>
          new Promise<Preview>((resolve) => {
            resolveRefresh = resolve;
          }),
      );
    const checksApi = vi.fn<PreviewApi['checks']>().mockResolvedValue(checks);

    renderPreview({ list, checks: checksApi }, { summaryCacheEnabled: true });

    await screen.findByText('#42 Cached preview row');
    expect(list).toHaveBeenNthCalledWith(
      1,
      {
        version: 1,
        workspaceId: 'ws-1',
        cwdRelative: '.',
        clientId: 'client-1',
        summaryCacheMode: 'prefer',
      },
      expect.any(AbortSignal),
    );

    const badge = document.querySelector('[data-preview-cache="hit"]');
    expect(badge?.getAttribute('role')).toBe('note');
    expect(badge?.textContent).toBe('Cached summary');
    expect(badge?.getAttribute('title')).toBeNull();
    expect(badge?.getAttribute('aria-label')).toBeNull();
    const cachedAtNode = document.querySelector(
      '[data-preview-cached-at="true"]',
    );
    expect(cachedAtNode?.textContent).toBe(
      `Cached at ${new Date(now - 39_000).toLocaleTimeString()}`,
    );
    expect(cachedAtNode?.querySelector('time')?.getAttribute('dateTime')).toBe(
      new Date(now - 39_000).toISOString(),
    );
    const observed = document.querySelector('[data-preview-observed="cached"]');
    expect(observed?.textContent).toContain(
      'Cache window age 40s (from cache)',
    );

    fireEvent.click(screen.getByRole('button', { name: 'Load CI #42' }));
    await screen.findByRole('button', { name: 'Checks passing #42' });
    expect(checksApi).toHaveBeenCalledWith(
      {
        version: 1,
        workspaceId: 'ws-1',
        cwdRelative: '.',
        clientId: 'client-1',
        previewId: 'preview-hit',
        number: 42,
        headSha: row.headSha,
      },
      expect.any(AbortSignal),
    );
    expect('summaryCacheMode' in checksApi.mock.calls[0][0]).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(screen.queryByText('#42 Cached preview row')).toBeNull();
    expect(list).toHaveBeenNthCalledWith(
      2,
      {
        version: 1,
        workspaceId: 'ws-1',
        cwdRelative: '.',
        clientId: 'client-1',
        summaryCacheMode: 'refresh',
      },
      expect.any(AbortSignal),
    );

    await act(async () => {
      resolveRefresh({
        kind: 'preview',
        version: 1,
        previewId: 'preview-fresh',
        remainingMs: 58_000,
        observedAt: now,
        fromCache: false,
        hasMore: false,
        rows: [row],
      });
    });

    await screen.findByText('#42 Cached preview row');
    expect(document.querySelector('[data-preview-cache="hit"]')).toBeNull();
  });

  it('omits summaryCacheMode when capability is off and rejects leaked cache metadata', async () => {
    const list = vi.fn<PreviewApi['list']>().mockResolvedValue({
      kind: 'preview',
      version: 1,
      previewId: 'preview-legacy',
      remainingMs: 55_000,
      observedAt: 1_710_000_000_000,
      fromCache: false,
      hasMore: false,
      rows: [row],
    });

    renderPreview({ list, checks: vi.fn() }, { summaryCacheEnabled: false });

    await screen.findByRole('alert');
    expect(list).toHaveBeenCalledWith(
      {
        version: 1,
        workspaceId: 'ws-1',
        cwdRelative: '.',
        clientId: 'client-1',
      },
      expect.any(AbortSignal),
    );
    expect('summaryCacheMode' in list.mock.calls[0][0]).toBe(false);
  });

  it.each([
    {
      label: 'missing fromCache',
      body: {
        kind: 'preview',
        version: 1,
        previewId: 'p1',
        remainingMs: 50_000,
        observedAt: 1_710_000_000_000,
        hasMore: false,
        rows: [row],
      },
    },
    {
      label: 'fromCache true without cachedAt',
      body: {
        kind: 'preview',
        version: 1,
        previewId: 'p2',
        remainingMs: 50_000,
        observedAt: 1_710_000_000_000,
        fromCache: true,
        hasMore: false,
        rows: [row],
      },
    },
    {
      label: 'fromCache true with non-positive cachedAt',
      body: {
        kind: 'preview',
        version: 1,
        previewId: 'p3',
        remainingMs: 50_000,
        observedAt: 1_710_000_000_000,
        fromCache: true,
        cachedAt: 0,
        hasMore: false,
        rows: [row],
      },
    },
    {
      label: 'fromCache false with unexpected cachedAt',
      body: {
        kind: 'preview',
        version: 1,
        previewId: 'p4',
        remainingMs: 50_000,
        observedAt: 1_710_000_000_000,
        fromCache: false,
        cachedAt: 1_710_000_001_000,
        hasMore: false,
        rows: [row],
      },
    },
    {
      label: 'out-of-range observedAt above max ECMAScript Date',
      body: {
        kind: 'preview',
        version: 1,
        previewId: 'p5',
        remainingMs: 50_000,
        observedAt: 8_640_000_000_000_001,
        fromCache: false,
        hasMore: false,
        rows: [row],
      },
    },
    {
      label: 'out-of-range cachedAt above max ECMAScript Date',
      body: {
        kind: 'preview',
        version: 1,
        previewId: 'p6',
        remainingMs: 50_000,
        observedAt: 1_710_000_000_000,
        fromCache: true,
        cachedAt: 8_640_000_000_000_001,
        hasMore: false,
        rows: [row],
      },
    },
    {
      label: 'null entry inside rows array',
      body: {
        kind: 'preview',
        version: 1,
        previewId: 'p7',
        remainingMs: 50_000,
        observedAt: 1_710_000_000_000,
        fromCache: false,
        hasMore: false,
        rows: [null],
      },
    },
    {
      label: 'null ci object inside row',
      body: {
        kind: 'preview',
        version: 1,
        previewId: 'p8',
        remainingMs: 50_000,
        observedAt: 1_710_000_000_000,
        fromCache: false,
        hasMore: false,
        rows: [{ ...row, ci: null }],
      },
    },
    {
      label: 'whitespace-only previewId',
      body: {
        kind: 'preview',
        version: 1,
        previewId: '   ',
        remainingMs: 50_000,
        observedAt: 1_710_000_000_000,
        fromCache: false,
        hasMore: false,
        rows: [row],
      },
    },
    {
      label: 'null summary payload',
      body: null,
    },
  ])('rejects malformed negotiated summary ($label)', async ({ body }) => {
    const list = vi.fn<PreviewApi['list']>().mockResolvedValue(body as Preview);
    renderPreview({ list, checks: vi.fn() }, { summaryCacheEnabled: true });

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('CI temporarily unavailable');
    expect(screen.queryByText('#42 Cached preview row')).toBeNull();
  });

  it('clears preview on mid-session capability loss without auto-replay and falls back on explicit refresh', async () => {
    const list = vi
      .fn<PreviewApi['list']>()
      .mockResolvedValueOnce({
        kind: 'preview',
        version: 1,
        previewId: 'p-hit',
        remainingMs: 45_000,
        observedAt: 1_710_000_000_000,
        fromCache: true,
        cachedAt: 1_710_000_001_000,
        hasMore: false,
        rows: [row],
      })
      .mockResolvedValueOnce({
        kind: 'preview',
        version: 1,
        previewId: 'p-legacy',
        remainingMs: 55_000,
        observedAt: 1_710_000_010_000,
        hasMore: false,
        rows: [row],
      });
    const api: PreviewApi = { list, checks: vi.fn() };
    const { rerender } = renderPreview(api, { summaryCacheEnabled: true });

    await screen.findByText('#42 Cached preview row');
    expect(list).toHaveBeenCalledTimes(1);

    rerender(
      <I18nProvider>
        <ManagedPrPreview
          api={api}
          workspaceId="ws-1"
          cwdRelative="."
          clientId="client-1"
          summaryCacheEnabled={false}
          onClose={vi.fn()}
          onOpenFull={vi.fn()}
        />
      </I18nProvider>,
    );

    await screen.findByRole('alert');
    expect(screen.getByRole('alert').textContent).toBe(
      'CI temporarily unavailable',
    );
    expect(screen.queryByText('#42 Cached preview row')).toBeNull();
    expect(list).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText('#42 Cached preview row');
    expect(list).toHaveBeenCalledTimes(2);
    expect('summaryCacheMode' in list.mock.calls[1][0]).toBe(false);
    expect(list.mock.calls[1][0]).toEqual({
      version: 1,
      workspaceId: 'ws-1',
      cwdRelative: '.',
      clientId: 'client-1',
    });
  });

  it('expires cached summary strictly at remainingMs and advances cached age without focus events', async () => {
    vi.useFakeTimers();
    const startWall = 1_710_000_050_000;
    vi.setSystemTime(startWall);
    const list = vi.fn<PreviewApi['list']>().mockResolvedValue({
      kind: 'preview',
      version: 1,
      previewId: 'p-short',
      remainingMs: 20_000,
      observedAt: startWall - 40_000,
      fromCache: true,
      cachedAt: startWall - 39_000,
      hasMore: false,
      rows: [row],
    });

    renderPreview({ list, checks: vi.fn() }, { summaryCacheEnabled: true });

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText('#42 Cached preview row')).toBeTruthy();
    expect(
      document.querySelector('[data-preview-observed="cached"]')?.textContent,
    ).toContain('Cache window age 40s (from cache)');

    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(
      document.querySelector('[data-preview-observed="cached"]')?.textContent,
    ).toContain('Cache window age 45s (from cache)');

    await act(async () => {
      vi.advanceTimersByTime(20_000 - 5_000 - 1);
    });
    expect(screen.getByText('#42 Cached preview row')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByText('#42 Cached preview row')).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe(
      'Preview expired. Refresh to try again.',
    );
  });

  it('resets manual refresh back to prefer when switching workspaces', async () => {
    const list = vi.fn<PreviewApi['list']>().mockResolvedValue({
      kind: 'preview',
      version: 1,
      previewId: 'p1',
      remainingMs: 50_000,
      observedAt: 1_710_000_000_000,
      fromCache: false,
      hasMore: false,
      rows: [row],
    });
    const api: PreviewApi = { list, checks: vi.fn() };
    const { rerender } = renderPreview(api, {
      workspaceId: 'ws-1',
      summaryCacheEnabled: true,
    });

    await screen.findByText('#42 Cached preview row');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(list.mock.calls[1][0].summaryCacheMode).toBe('refresh');

    rerender(
      <I18nProvider>
        <ManagedPrPreview
          api={api}
          workspaceId="ws-2"
          cwdRelative="."
          clientId="client-1"
          summaryCacheEnabled={true}
          onClose={vi.fn()}
          onOpenFull={vi.fn()}
        />
      </I18nProvider>,
    );
    await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    expect(list.mock.calls[2][0]).toMatchObject({
      workspaceId: 'ws-2',
      summaryCacheMode: 'prefer',
    });

    rerender(
      <I18nProvider>
        <ManagedPrPreview
          api={api}
          workspaceId="ws-1"
          cwdRelative="."
          clientId="client-1"
          summaryCacheEnabled={true}
          onClose={vi.fn()}
          onOpenFull={vi.fn()}
        />
      </I18nProvider>,
    );
    await waitFor(() => expect(list).toHaveBeenCalledTimes(4));
    expect(list.mock.calls[3][0]).toMatchObject({
      workspaceId: 'ws-1',
      summaryCacheMode: 'prefer',
    });
  });

  it('enforces negotiated response decoding in JavaManagedAgentClient and capability gating in provider', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            kind: 'preview',
            version: 1,
            previewId: 'p1',
            remainingMs: 40_000,
            observedAt: 1_710_000_000_000,
            hasMore: false,
            rows: [row],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            kind: 'preview',
            version: 1,
            previewId: 'p-bad-date',
            remainingMs: 40_000,
            observedAt: 8_640_000_000_000_001,
            fromCache: false,
            hasMore: false,
            rows: [row],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            kind: 'preview',
            version: 1,
            previewId: 'p-bad-cached-at',
            remainingMs: 40_000,
            observedAt: 1_710_000_000_000,
            fromCache: true,
            cachedAt: 8_640_000_000_000_001,
            hasMore: false,
            rows: [row],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            kind: 'other',
            version: 1,
            previewId: 'p1',
            remainingMs: 40_000,
            observedAt: 1_710_000_000_000,
            fromCache: false,
            hasMore: false,
            rows: [row],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [],
            hasMore: false,
            capabilities: {
              workspaceBinding: true,
              workspaceContext: false,
              workspaceCreation: false,
              approvalModeSelection: true,
              workspaceDirectorySelection: false,
              localDirectoryImport: false,
              workspaceArtifactLibrary: false,
              githubPrCiPreview: 1,
              githubPrPreviewCache: 1,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [],
            hasMore: false,
            capabilities: {
              workspaceBinding: true,
              workspaceContext: false,
              workspaceCreation: false,
              approvalModeSelection: true,
              workspaceDirectorySelection: false,
              localDirectoryImport: false,
              workspaceArtifactLibrary: false,
              githubPrPreviewCache: 1,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    const client = new JavaManagedAgentClient({
      baseUrl: 'http://127.0.0.1:4170',
      fetch: fetchMock,
    });
    await expect(
      client.previewPrs(
        {
          version: 1,
          workspaceId: 'ws-1',
          cwdRelative: '.',
          clientId: 'c1',
          summaryCacheMode: 'prefer',
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow('Invalid PR preview cache metadata');
    await expect(
      client.previewPrs(
        {
          version: 1,
          workspaceId: 'ws-1',
          cwdRelative: '.',
          clientId: 'c1',
          summaryCacheMode: 'prefer',
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow('Invalid PR preview observedAt');
    await expect(
      client.previewPrs(
        {
          version: 1,
          workspaceId: 'ws-1',
          cwdRelative: '.',
          clientId: 'c1',
          summaryCacheMode: 'prefer',
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow('Invalid PR preview cachedAt');
    await expect(
      client.previewPrs(
        {
          version: 1,
          workspaceId: 'ws-1',
          cwdRelative: '.',
          clientId: 'c1',
          summaryCacheMode: 'prefer',
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow('Invalid PR preview response');

    const provider = createJavaManagedAgentProvider({
      baseUrl: 'http://127.0.0.1:4170',
      fetch: fetchMock,
      enableWorkspaceBinding: true,
      productScope: 'managed-local',
    });
    const enabledPage = await provider.workspaceBinding!.list({
      clientId: 'c1',
      limit: 10,
    });
    expect(enabledPage.githubPrCiPreview).toBe(true);
    expect(enabledPage.githubPrPreviewCache).toBe(true);
    expect(enabledPage.githubPrListCache).toBeUndefined();

    const previewOffPage = await provider.workspaceBinding!.list({
      clientId: 'c1',
      limit: 10,
    });
    expect(previewOffPage.githubPrCiPreview).toBeUndefined();
    expect(previewOffPage.githubPrPreviewCache).toBeUndefined();
  });

  it('clears preview when previewChecks returns out-of-range observedAt', async () => {
    const list = vi.fn<PreviewApi['list']>().mockResolvedValue({
      kind: 'preview',
      version: 1,
      previewId: 'preview-hit',
      remainingMs: 30_000,
      observedAt: 1_710_000_000_000,
      fromCache: true,
      cachedAt: 1_710_000_001_000,
      hasMore: false,
      rows: [row],
    });
    const checksApi = vi.fn<PreviewApi['checks']>().mockResolvedValue({
      ...checks,
      observedAt: 8_640_000_000_000_001,
    });

    renderPreview({ list, checks: checksApi }, { summaryCacheEnabled: true });

    await screen.findByText('#42 Cached preview row');
    fireEvent.click(screen.getByRole('button', { name: 'Load CI #42' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('CI temporarily unavailable');
    expect(screen.queryByText('#42 Cached preview row')).toBeNull();
  });

  it('propagates githubPrPreviewCache in ManagedWorkspaceNavigation and invalidates on capability loss', async () => {
    const listWorkspaces = vi
      .fn()
      .mockResolvedValueOnce({
        supported: true,
        githubPrCiPreview: true,
        githubPrPreviewCache: true,
        data: [
          {
            workspaceId: 'ws-a',
            displayName: 'Alpha',
            defaultCwdRelative: 'src',
            state: 'ACTIVE',
            canCreateSession: true,
          },
        ],
        hasMore: false,
      })
      .mockResolvedValueOnce({
        supported: true,
        githubPrCiPreview: true,
        githubPrPreviewCache: undefined,
        data: [
          {
            workspaceId: 'ws-a',
            displayName: 'Alpha',
            defaultCwdRelative: 'src',
            state: 'ACTIVE',
            canCreateSession: true,
          },
        ],
        hasMore: false,
      });

    const provider = {
      storageKey: 'managed:test',
      workspaceBinding: { list: listWorkspaces },
      githubPrs: {
        preview: { list: vi.fn(), checks: vi.fn() },
        listWorkspacePrs: vi.fn(),
        resolveWorkspacePr: vi.fn(),
        listWorkspacePrFiles: vi.fn(),
        bindSessionPr: vi.fn(),
        unbindSessionPr: vi.fn(),
        refreshSessionPrs: vi.fn(),
      },
    } as unknown as ManagedAgentProvider;

    const open = vi.fn();
    const invalidate = vi.fn();
    const { rerender } = render(
      <I18nProvider>
        <ManagedWorkspaceNavigation
          provider={provider}
          clientId="client-1"
          sessions={[]}
          active={true}
          search=""
          revision={0}
          onSelectSession={vi.fn()}
          onOpenGitHubPrs={open}
          onInvalidatePrPreview={invalidate}
        />
      </I18nProvider>,
    );

    const previewButton = await screen.findByRole('button', {
      name: 'PR quick preview: Alpha',
    });
    fireEvent.click(previewButton);
    expect(open).toHaveBeenCalledWith(
      'ws-a',
      'Alpha',
      'src',
      previewButton,
      undefined,
      true,
    );

    rerender(
      <I18nProvider>
        <ManagedWorkspaceNavigation
          provider={provider}
          clientId="client-1"
          sessions={[]}
          active={true}
          search=""
          revision={1}
          onSelectSession={vi.fn()}
          onOpenGitHubPrs={open}
          onInvalidatePrPreview={invalidate}
        />
      </I18nProvider>,
    );
    await waitFor(() => expect(listWorkspaces).toHaveBeenCalledTimes(2));
    expect(invalidate).toHaveBeenCalled();
  });
});
