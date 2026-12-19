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
import { isHttpArtifactUrl } from '../artifacts/session-artifact-contract';
import { getArtifactsByTurn } from '../artifacts/turnOutputSelectors';
import {
  JavaManagedAgentClient,
  JavaManagedAgentHttpError,
} from './java-managed-agent-client';
import { projectJavaAgentEvent } from './java-managed-agent-event-projector';
import { createManagedMessageProjector } from './managed-session-messages';
import {
  createManagedDeliverablesArtifactsProvider,
  toWebShellDeliverableArtifact,
} from './managed-deliverables-adapter';
import { ManagedDeliverablePanel } from './ManagedDeliverablePanel';
import { ManagedAgentWebShell } from '../../ManagedAgentWebShell';
import { WebShellCustomizationProvider } from '../../customization';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { useManagedDeliverables } from './use-managed-deliverables';
import { useManagedSession } from './use-managed-session';
import type {
  ManagedDeliverableArtifact,
  ManagedDeliverablesProvider,
} from './managed-deliverables-types';

afterEach(cleanup);

function makeRawDeliverable(
  overrides: Partial<ManagedDeliverableArtifact> = {},
): ManagedDeliverableArtifact {
  return {
    id: 'deliv-1',
    object: 'agent.deliverable',
    session_id: 'sess-1',
    kind: 'file',
    storage: 'workspace',
    source: 'hook',
    status: 'available',
    content_status: 'available',
    title: 'report.md',
    workspace_path: 'reports/report.md',
    mime_type: 'text/markdown',
    size_bytes: 2048,
    revision: 2,
    turn_id: 'turn-2',
    tool_name: 'write_file',
    tool_call_id: 'call-2',
    turn_attributions: [
      {
        turn_id: 'turn-1',
        action: 'created',
        revision: 1,
        occurred_at: 1700000001000,
        source: 'hook',
        tool_name: 'write_file',
        tool_call_id: 'call-1',
      },
      {
        turn_id: 'turn-2',
        action: 'updated',
        revision: 2,
        occurred_at: 1700000002000,
        source: 'hook',
        tool_name: 'edit',
        tool_call_id: 'call-2',
      },
    ],
    can_read_content: true,
    created_at: 1700000001000,
    updated_at: 1700000002000,
    ...overrides,
  };
}

describe('Managed Agent deliverables adapter & event projection', () => {
  it('validates only http and https URLs strictly', () => {
    expect(isHttpArtifactUrl('https://example.com/report')).toBe(true);
    expect(isHttpArtifactUrl('http://localhost:3000/preview')).toBe(true);
    expect(isHttpArtifactUrl('mailto:user@example.com')).toBe(false);
    expect(isHttpArtifactUrl('javascript:alert(1)')).toBe(false);
    expect(isHttpArtifactUrl('file:///etc/passwd')).toBe(false);
    expect(isHttpArtifactUrl('')).toBe(false);
  });

  it('maps PublicDeliverableArtifact to WebShellSessionArtifact and strips unsafe URLs', () => {
    const mapped = toWebShellDeliverableArtifact(
      makeRawDeliverable({
        storage: 'external_url',
        kind: 'link',
        url: 'javascript:alert(1)',
        can_read_content: false,
        content_status: 'none',
      }),
    );
    expect(mapped.id).toBe('deliv-1');
    expect(mapped.revision).toBe(2);
    expect(mapped.turnId).toBe('turn-2');
    expect(mapped.url).toBeUndefined();
    expect(mapped.canReadContent).toBe(false);
    expect(mapped.contentStatus).toBe('none');
    expect(mapped.turnAttributions).toHaveLength(2);
    expect(mapped.turnAttributions?.[0]).toMatchObject({
      turnId: 'turn-1',
      action: 'created',
      revision: 1,
    });

    const taggedRef = toWebShellDeliverableArtifact(
      makeRawDeliverable({
        metadata: { role: 'reference' },
      }),
    );
    expect(taggedRef.role).toBe('reference');
  });

  it('projects artifact.created/updated/removed without splitting streaming assistant bubbles and stamps promptId', () => {
    const created = projectJavaAgentEvent({
      sequence: 2,
      type: 'artifact.created',
      sessionId: 'sess-1',
      turnId: 'turn-1',
      createdAt: 1002,
      data: { deliverableId: 'deliv-1' },
    });
    expect(created?.type).toBe('artifact_changed');

    const projector = createManagedMessageProjector();
    const messages = projector(
      [
        {
          id: 1,
          at: 1000,
          type: 'accepted',
          sessionId: 'sess-1',
          turnId: 'turn-1',
          data: { prompt: [{ type: 'text', text: 'Create report' }] },
        },
        {
          id: 2,
          at: 1001,
          type: 'assistant_delta',
          sessionId: 'sess-1',
          turnId: 'turn-1',
          data: { text: 'Hello ' },
        },
        created!,
        {
          id: 4,
          at: 1003,
          type: 'assistant_delta',
          sessionId: 'sess-1',
          turnId: 'turn-1',
          data: { text: 'world' },
        },
        {
          id: 5,
          at: 1004,
          type: 'accepted',
          sessionId: 'sess-1',
          turnId: 'turn-2',
          data: { prompt: [{ type: 'text', text: 'Update report' }] },
        },
      ],
      'truncated',
    );

    const userMessages = messages.filter((m) => m.role === 'user');
    const assistantMessages = messages.filter((m) => m.role === 'assistant');
    expect(userMessages[0]?.promptId).toBe('turn-1');
    expect(userMessages[1]?.promptId).toBe('turn-2');
    // artifact_changed must not split the assistant bubble
    expect(assistantMessages).toHaveLength(1);
    expect(assistantMessages[0]?.content).toBe('Hello world');

    // Authoritative turnAttributions place the deliverable on BOTH turns
    const deliverable = toWebShellDeliverableArtifact(makeRawDeliverable());
    const byTurn = getArtifactsByTurn(messages, [deliverable]);
    expect(byTurn.get(userMessages[0]!.id)?.map((a) => a.id)).toEqual([
      'deliv-1',
    ]);
    expect(byTurn.get(userMessages[1]!.id)?.map((a) => a.id)).toEqual([
      'deliv-1',
    ]);
  });
});

describe('ManagedDeliverablePanel', () => {
  it('renders the managed metadata-only notice without a download button', () => {
    const managedArtifact = toWebShellDeliverableArtifact(
      makeRawDeliverable({
        id: 'deliv-managed',
        storage: 'managed',
        managed_id: 'table:orders_v2',
        workspace_path: null,
        can_read_content: false,
        content_status: 'none',
      }),
    );

    render(
      <I18nProvider language="en">
        <ManagedDeliverablePanel
          artifacts={[managedArtifact]}
          selectedArtifactId="deliv-managed"
          onSelectArtifact={vi.fn()}
          onDownload={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );

    expect(screen.getByTestId('managed-deliverable-detail')).toBeTruthy();
    expect(
      screen.getByTestId('managed-deliverable-content-notice').textContent,
    ).toContain('metadata only');
    expect(screen.queryByRole('button', { name: /download/i })).toBeNull();
  });

  it.each([
    [
      'oversized',
      'File content exceeds inline download size limit; metadata only.',
    ],
    [
      'unavailable',
      'Artifact content is currently unavailable; metadata only.',
    ],
  ] as const)(
    'renders the %s notice instead of a download button when content is blocked',
    (contentStatus, expected) => {
      // `isArtifactContentReadBlocked` blocks both statuses even though the
      // fixture still advertises `can_read_content`, so the notice must win.
      const blocked = toWebShellDeliverableArtifact(
        makeRawDeliverable({
          id: `deliv-${contentStatus}`,
          content_status: contentStatus,
        }),
      );

      render(
        <I18nProvider language="en">
          <ManagedDeliverablePanel
            artifacts={[blocked]}
            selectedArtifactId={`deliv-${contentStatus}`}
            onSelectArtifact={vi.fn()}
            onDownload={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );

      expect(
        screen.getByTestId('managed-deliverable-content-notice').textContent,
      ).toBe(expected);
      expect(screen.queryByRole('button', { name: /download/i })).toBeNull();
    },
  );

  it('triggers download when canReadContent is true', async () => {
    const downloadable = toWebShellDeliverableArtifact(makeRawDeliverable());
    const onDownload = vi.fn().mockResolvedValue(undefined);

    render(
      <I18nProvider language="en">
        <ManagedDeliverablePanel
          artifacts={[downloadable]}
          selectedArtifactId="deliv-1"
          onSelectArtifact={vi.fn()}
          onDownload={onDownload}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /download/i }));
    await waitFor(() =>
      expect(onDownload).toHaveBeenCalledWith(
        downloadable,
        expect.any(AbortSignal),
      ),
    );
  });

  it('groups deliverables and references when role=reference items exist and supports lazy text preview', async () => {
    const deliverable = toWebShellDeliverableArtifact(makeRawDeliverable());
    const reference = {
      ...toWebShellDeliverableArtifact(
        makeRawDeliverable({
          id: 'ref-1',
          title: 'input-spec.md',
          workspace_path: 'docs/input-spec.md',
        }),
      ),
      role: 'reference' as const,
    };
    const onReadContent = vi
      .fn()
      .mockResolvedValue(
        new Blob(['# Hello Report\nDone.'], { type: 'text/markdown' }),
      );

    const { rerender } = render(
      <I18nProvider language="en">
        <ManagedDeliverablePanel
          artifacts={[deliverable, reference]}
          onSelectArtifact={vi.fn()}
          onReadContent={onReadContent}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );

    expect(screen.getByTestId('managed-deliverables-group')).toBeTruthy();
    expect(screen.getByTestId('managed-references-group')).toBeTruthy();
    expect(onReadContent).not.toHaveBeenCalled();

    rerender(
      <I18nProvider language="en">
        <ManagedDeliverablePanel
          artifacts={[deliverable, reference]}
          selectedArtifactId="deliv-1"
          onSelectArtifact={vi.fn()}
          onReadContent={onReadContent}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /preview/i }));
    await waitFor(() =>
      expect(
        screen.getByTestId('managed-deliverable-preview-text').textContent,
      ).toBe('# Hello Report\nDone.'),
    );
  });

  it('passes turnId to resolveMeta and honors onClick intercept inside ManagedDeliverablePanel', () => {
    const deliverable = toWebShellDeliverableArtifact(makeRawDeliverable());
    const onSelectArtifact = vi.fn();
    const resolveMeta = vi.fn(() => ({ title: 'Panel Override Title' }));
    const onClick = vi.fn().mockReturnValue(true);

    render(
      <I18nProvider language="en">
        <WebShellCustomizationProvider
          value={{ artifact: { resolveMeta, onClick } }}
        >
          <ManagedDeliverablePanel
            artifacts={[deliverable]}
            onSelectArtifact={onSelectArtifact}
            onClose={vi.fn()}
          />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );

    expect(resolveMeta).toHaveBeenCalledWith(deliverable, {
      turnId: 'turn-2',
      sourceSessionId: 'sess-1',
    });
    fireEvent.click(
      screen.getByRole('button', { name: /Panel Override Title/i }),
    );
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onClick).toHaveBeenCalledWith(deliverable, {
      turnId: 'turn-2',
      sourceSessionId: 'sess-1',
    });
    expect(onSelectArtifact).not.toHaveBeenCalled();
  });

  it('renders localized group headers, truncation notice, detail labels, and metadata-only notices', async () => {
    const deliverable = toWebShellDeliverableArtifact(makeRawDeliverable());
    const reference = toWebShellDeliverableArtifact(
      makeRawDeliverable({
        id: 'ref-managed',
        title: 'tracker-item',
        storage: 'managed',
        managed_id: 'issue:42',
        workspace_path: null,
        can_read_content: false,
        content_status: 'none',
        metadata: { role: 'reference' },
      }),
    );

    const { rerender } = render(
      <I18nProvider language="zh-CN">
        <ManagedDeliverablePanel
          artifacts={[deliverable, reference]}
          truncated
          onSelectArtifact={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );

    expect(await screen.findByText('交付产物 (1)')).toBeTruthy();
    expect(screen.getByText('参考 (1)')).toBeTruthy();
    expect(
      screen.getByTestId('managed-deliverable-truncated-notice').textContent,
    ).toBe('仅显示前 2 项产物，更早的条目已省略。');

    rerender(
      <I18nProvider language="zh-CN">
        <ManagedDeliverablePanel
          artifacts={[deliverable, reference]}
          selectedArtifactId="ref-managed"
          truncated
          onSelectArtifact={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );

    expect(
      screen.queryByTestId('managed-deliverable-truncated-notice'),
    ).toBeNull();
    expect(
      screen.getByTestId('managed-deliverable-content-notice').textContent,
    ).toBe('托管逻辑产物（仅含元数据，无可下载二进制内容）。');
    expect(screen.getByText('托管 ID')).toBeTruthy();
    expect(screen.getByText('轮次')).toBeTruthy();
    expect(screen.getByText('轮次历史')).toBeTruthy();
  });
});

describe('ManagedAgentWebShell page-level onClick intercept', () => {
  function makeStubProvider(): ManagedAgentProvider {
    const summary = {
      sessionId: 'sess-1',
      title: 'Deliverable Demo',
      createdAt: 1700000000000,
      admittedAt: 1700000000000,
      updatedAt: 1700000002000,
      phase: 'completed' as const,
      runtimeReady: true,
      runtimeState: 'ready' as const,
      capabilities: { canSend: true, canCancel: false },
    };
    return {
      storageKey: 'test-managed-onclick',
      canCancel: false,
      listSessions: vi.fn().mockResolvedValue([summary]),
      getSession: vi.fn().mockResolvedValue(summary),
      getTranscript: vi.fn().mockResolvedValue({
        lastEventId: 2,
        events: [
          {
            id: 1,
            at: 1700000001000,
            type: 'accepted',
            sessionId: 'sess-1',
            turnId: 'turn-1',
            data: { prompt: [{ type: 'text', text: 'Create deliverable' }] },
          },
          {
            id: 2,
            at: 1700000002000,
            type: 'assistant_delta',
            sessionId: 'sess-1',
            turnId: 'turn-1',
            data: { text: 'Report created.' },
          },
        ],
      }),
      createSession: vi.fn(),
      sendMessage: vi.fn(),
      subscribeEvents: vi.fn(async function* () {}),
      deliverables: {
        query: vi.fn().mockResolvedValue({
          data: [
            makeRawDeliverable({
              id: 'deliv-page-1',
              title: 'Quarterly Summary',
              workspace_path: 'reports/q4.md',
              turn_id: 'turn-1',
              turn_attributions: [
                {
                  turn_id: 'turn-1',
                  action: 'created',
                  revision: 1,
                  occurred_at: 1700000002000,
                  source: 'hook',
                },
              ],
            }),
          ],
          nextCursor: null,
          hasMore: false,
        }),
        downloadContent: vi.fn(),
      },
    };
  }

  it('suppresses ManagedDeliverablePanel when artifact.onClick returns true and opens it when returning false', async () => {
    const onClickTrue = vi.fn().mockReturnValue(true);
    const { unmount } = render(
      <ManagedAgentWebShell
        managedAgentProvider={makeStubProvider()}
        sessionId="sess-1"
        hostSessionOnly
        language="en"
        artifact={{ onClick: onClickTrue }}
      />,
    );

    const openBtn = await screen.findByRole('button', {
      name: /preview|open/i,
    });
    fireEvent.click(openBtn);
    expect(onClickTrue).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('managed-deliverable-panel')).toBeNull();
    unmount();

    const onClickFalse = vi.fn().mockReturnValue(false);
    render(
      <ManagedAgentWebShell
        managedAgentProvider={makeStubProvider()}
        sessionId="sess-1"
        hostSessionOnly
        language="en"
        artifact={{ onClick: onClickFalse }}
      />,
    );

    const openBtn2 = await screen.findByRole('button', {
      name: /preview|open/i,
    });
    fireEvent.click(openBtn2);
    expect(onClickFalse).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId('managed-deliverable-panel')).toBeTruthy();
  });
});

describe('useManagedDeliverables & JavaManagedAgentClient deliverables API', () => {
  it('wraps ManagedDeliverablesProvider into WebShellArtifactsProvider with working readArtifactContent', async () => {
    const blob = new Blob(['ok'], { type: 'text/plain' });
    const mockProvider: ManagedDeliverablesProvider = {
      query: vi
        .fn()
        .mockResolvedValueOnce({
          data: [makeRawDeliverable({ id: 'd-1' })],
          nextCursor: 'c-2',
          hasMore: true,
        })
        .mockResolvedValueOnce({
          data: [makeRawDeliverable({ id: 'd-2' })],
          nextCursor: null,
          hasMore: false,
        }),
      downloadContent: vi.fn().mockResolvedValue(blob),
    };

    const adapter = createManagedDeliverablesArtifactsProvider(
      mockProvider,
      'client-1',
    );
    const listed = await adapter.listArtifacts({ sessionId: 'sess-1' });
    expect(listed.artifacts.map((a) => a.id)).toEqual(['d-1', 'd-2']);
    expect(listed.artifacts[0]?.sessionId).toBe('sess-1');

    const content = await adapter.readArtifactContent!(listed.artifacts[0]!);
    expect(content).toBe(blob);
    expect(mockProvider.downloadContent).toHaveBeenCalledWith(
      'sess-1',
      'd-1',
      expect.objectContaining({ revision: 2 }),
    );
  });

  it('refreshes on deliverablesVersion bumps and degrades silently on 404 for older servers', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({
        data: [makeRawDeliverable({ id: 'd-v1' })],
        nextCursor: null,
        hasMore: false,
      })
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(404, 'not_found', 'Not found'),
      );
    const mockProvider: ManagedDeliverablesProvider = {
      query,
      downloadContent: vi.fn(),
    };

    function Harness({ version }: { version: number }) {
      const state = useManagedDeliverables({
        sessionId: 'sess-1',
        clientId: 'client-1',
        deliverables: mockProvider,
        version,
      });
      return (
        <div>
          <span data-testid="ids">
            {state.artifacts.map((a) => a.id).join(',')}
          </span>
          <span data-testid="err">{state.error ?? ''}</span>
        </div>
      );
    }

    const { rerender } = render(<Harness version={0} />);
    await waitFor(() =>
      expect(screen.getByTestId('ids').textContent).toBe('d-v1'),
    );

    rerender(<Harness version={1} />);
    await waitFor(() => expect(screen.getByTestId('ids').textContent).toBe(''));
    expect(screen.getByTestId('err').textContent).toBe('');
  });

  it('clears stale deliverables across session switches even on load failure and prefers artifact.sessionId for content reads', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({
        data: [makeRawDeliverable({ id: 'd-sess-1', session_id: 'sess-1' })],
        nextCursor: null,
        hasMore: false,
      })
      .mockRejectedValueOnce(new Error('backend unavailable'));
    const downloadContent = vi
      .fn()
      .mockResolvedValue(new Blob(['ok'], { type: 'text/plain' }));
    const mockProvider: ManagedDeliverablesProvider = {
      query,
      downloadContent,
    };

    let latestRead:
      | ReturnType<typeof useManagedDeliverables>['readArtifactContent']
      | undefined;

    function Harness({ sessionId }: { sessionId: string }) {
      const state = useManagedDeliverables({
        sessionId,
        clientId: 'client-1',
        deliverables: mockProvider,
        version: 0,
      });
      latestRead = state.readArtifactContent;
      return (
        <div>
          <span data-testid="ids">
            {state.artifacts.map((a) => a.id).join(',')}
          </span>
          <span data-testid="err">{state.error ?? ''}</span>
        </div>
      );
    }

    const { rerender } = render(<Harness sessionId="sess-1" />);
    await waitFor(() =>
      expect(screen.getByTestId('ids').textContent).toBe('d-sess-1'),
    );

    rerender(<Harness sessionId="sess-2" />);
    expect(screen.getByTestId('ids').textContent).toBe('');
    await waitFor(() =>
      expect(screen.getByTestId('err').textContent).toBe('backend unavailable'),
    );
    expect(screen.getByTestId('ids').textContent).toBe('');

    const crossSessionArtifact = toWebShellDeliverableArtifact(
      makeRawDeliverable({ id: 'd-origin', session_id: 'sess-origin' }),
    );
    await latestRead!(crossSessionArtifact);
    expect(downloadContent).toHaveBeenCalledWith(
      'sess-origin',
      'd-origin',
      expect.objectContaining({ revision: 2 }),
    );
  });

  it('calls expected deliverables WebShell & content HTTP endpoints', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [makeRawDeliverable()],
            nextCursor: null,
            hasMore: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response('file-bytes', {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        }),
      );
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://ma.example.com',
      fetch: fetchMock,
    });

    const page = await client.queryDeliverables({
      sessionId: 'sess-1',
      turnIds: ['turn-1', 'turn-2'],
    });
    expect(page.data).toHaveLength(1);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://ma.example.com/api/agent/web-shell/v1/deliverables/query',
      expect.objectContaining({ method: 'POST' }),
    );

    const blob = await client.fetchDeliverableContent('sess-1', 'deliv-1', {
      revision: 2,
    });
    const text =
      typeof blob.text === 'function'
        ? await blob.text()
        : await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () =>
              resolve(typeof reader.result === 'string' ? reader.result : '');
            reader.onerror = () =>
              reject(reader.error ?? new Error('Failed to read blob'));
            reader.readAsText(blob);
          });
    expect(text).toBe('file-bytes');
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://ma.example.com/v1/agents/sessions/sess-1/deliverables/deliv-1/content?revision=2',
      expect.objectContaining({ method: 'GET', redirect: 'error' }),
    );

    fetchMock.mockResolvedValueOnce(
      new Response('0123456789', {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      }),
    );
    await expect(
      client.fetchDeliverableContent('sess-1', 'deliv-1', { maxBytes: 4 }),
    ).rejects.toMatchObject({ name: 'DeliverableSizeLimitError' });
  });

  it('enforces clickable:false in ManagedDeliverablePanel list rows and detail external links', () => {
    const onSelectArtifact = vi.fn();
    const onHostClick = vi.fn().mockReturnValue(true);
    const external = toWebShellDeliverableArtifact(
      makeRawDeliverable({
        id: 'd-ext',
        storage: 'external_url',
        url: 'https://example.com/report',
        can_read_content: false,
        content_status: 'none',
      }),
    );

    const { rerender } = render(
      <I18nProvider initialLanguage="en">
        <WebShellCustomizationProvider
          value={{
            artifact: {
              resolveMeta: () => ({ clickable: false }),
              onClick: onHostClick,
            },
          }}
        >
          <ManagedDeliverablePanel
            artifacts={[external]}
            onSelectArtifact={onSelectArtifact}
            onClose={vi.fn()}
          />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );

    const rowButton = screen.getByRole('button', { name: /report\.md/i });
    expect((rowButton as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(rowButton);
    expect(onHostClick).not.toHaveBeenCalled();
    expect(onSelectArtifact).not.toHaveBeenCalled();

    rerender(
      <I18nProvider initialLanguage="en">
        <WebShellCustomizationProvider
          value={{
            artifact: {
              resolveMeta: () => ({ clickable: false }),
              onClick: onHostClick,
            },
          }}
        >
          <ManagedDeliverablePanel
            artifacts={[external]}
            selectedArtifactId={external.id}
            onSelectArtifact={onSelectArtifact}
            onClose={vi.fn()}
          />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );

    expect(screen.queryByRole('link', { name: /open/i })).toBeNull();
  });

  it('rejects oversized blobs at runtime in ManagedDeliverablePanel preview even when sizeBytes is omitted', async () => {
    const artifact = toWebShellDeliverableArtifact(
      makeRawDeliverable({
        id: 'd-unbounded',
        size_bytes: undefined,
      }),
    );
    const oversizedBlob = new Blob(['x'.repeat(256 * 1024 + 1)], {
      type: 'text/markdown',
    });
    const onReadContent = vi.fn().mockResolvedValue(oversizedBlob);

    render(
      <I18nProvider initialLanguage="en">
        <ManagedDeliverablePanel
          artifacts={[artifact]}
          selectedArtifactId={artifact.id}
          onSelectArtifact={vi.fn()}
          onReadContent={onReadContent}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /preview/i }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toMatch(/size limit/i),
    );
    expect(screen.queryByTestId('managed-deliverable-preview-text')).toBeNull();
  });

  it('omits content reader handlers when an injected artifactsProvider lacks readArtifactContent', async () => {
    const downloadContent = vi.fn();
    const deliverables: ManagedDeliverablesProvider = {
      query: vi.fn(),
      downloadContent,
    };
    const hostOnlyProvider = {
      listArtifacts: vi.fn().mockResolvedValue({
        artifacts: [toWebShellDeliverableArtifact(makeRawDeliverable())],
      }),
    };

    let latestState: ReturnType<typeof useManagedDeliverables> | undefined;
    function Harness() {
      latestState = useManagedDeliverables({
        sessionId: 'sess-1',
        clientId: 'client-1',
        deliverables,
        artifactsProvider: hostOnlyProvider,
        version: 0,
      });
      return <span data-testid="count">{latestState.artifacts.length}</span>;
    }

    render(<Harness />);
    await waitFor(() =>
      expect(screen.getByTestId('count').textContent).toBe('1'),
    );
    expect(latestState?.readArtifactContent).toBeUndefined();
    expect(latestState?.downloadArtifact).toBeUndefined();
    expect(downloadContent).not.toHaveBeenCalled();
  });

  it('surfaces truncated:true when deliverable pagination hits the page cap', async () => {
    const mockProvider: ManagedDeliverablesProvider = {
      query: vi.fn().mockImplementation(async (_sessionId, options) => ({
        data: [makeRawDeliverable({ id: `d-${options?.cursor ?? '0'}` })],
        nextCursor: `next-${options?.cursor ?? '0'}`,
        hasMore: true,
      })),
      downloadContent: vi.fn(),
    };

    const adapter = createManagedDeliverablesArtifactsProvider(
      mockProvider,
      'client-1',
    );
    const listed = await adapter.listArtifacts({ sessionId: 'sess-1' });
    expect(listed.artifacts).toHaveLength(10);
    expect(listed.truncated).toBe(true);
  });

  it('bumps deliverablesVersion in useManagedSession on artifact_changed events and gap resyncs', async () => {
    let emitSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      emitSecond = resolve;
    });
    let subscribeCount = 0;
    const provider = {
      storageKey: 'test-producer',
      getSession: vi.fn().mockResolvedValue({
        sessionId: 'sess-1',
        phase: 'idle',
        capabilities: { canSend: true },
      }),
      getTranscript: vi.fn().mockResolvedValue({
        events: [],
        lastEventId: 1,
      }),
      async *subscribeEvents(_id: string, options: { signal: AbortSignal }) {
        subscribeCount += 1;
        if (subscribeCount === 1) {
          yield {
            id: 2,
            at: 2,
            type: 'artifact_changed' as const,
            sessionId: 'sess-1',
            turnId: 'turn-1',
            data: { artifactId: 'deliv-1', action: 'created' },
          };
          await secondGate;
          if (options.signal.aborted) return;
          yield {
            id: 3,
            at: 3,
            type: 'stream_gap' as const,
            sessionId: 'sess-1',
            data: {},
          };
          return;
        }
        await new Promise((resolve) =>
          options.signal.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;

    function ProducerHarness() {
      const state = useManagedSession(provider, 'client-1', 'sess-1');
      return <span data-testid="ver">{state.deliverablesVersion}</span>;
    }

    render(<ProducerHarness />);
    await waitFor(() =>
      expect(Number(screen.getByTestId('ver').textContent)).toBe(1),
    );
    emitSecond();
    await waitFor(() =>
      expect(Number(screen.getByTestId('ver').textContent)).toBe(2),
    );
  });

  it('pauses refreshes and subscriptions when interactive is false and catches up once when reactivated', async () => {
    const listArtifacts = vi
      .fn()
      .mockResolvedValueOnce({
        artifacts: [
          toWebShellDeliverableArtifact(makeRawDeliverable({ id: 'd-1' })),
        ],
      })
      .mockResolvedValueOnce({
        artifacts: [
          toWebShellDeliverableArtifact(makeRawDeliverable({ id: 'd-2' })),
        ],
      });
    const unsubscribe = vi.fn();
    const subscribe = vi.fn(() => unsubscribe);
    const artifactsProvider = { listArtifacts, subscribe };

    function Harness({
      version,
      interactive,
    }: {
      version: number;
      interactive: boolean;
    }) {
      const state = useManagedDeliverables({
        sessionId: 'sess-1',
        clientId: 'client-1',
        artifactsProvider,
        version,
        interactive,
      });
      return (
        <span data-testid="ids">
          {state.artifacts.map((a) => a.id).join(',')}
        </span>
      );
    }

    const { rerender } = render(<Harness version={0} interactive={false} />);
    await Promise.resolve();
    expect(listArtifacts).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();

    // Background SSE version bumps must not trigger fetches while inactive.
    rerender(<Harness version={1} interactive={false} />);
    rerender(<Harness version={2} interactive={false} />);
    await Promise.resolve();
    expect(listArtifacts).not.toHaveBeenCalled();

    // Reactivating catches up once immediately and subscribes.
    rerender(<Harness version={2} interactive={true} />);
    await waitFor(() =>
      expect(screen.getByTestId('ids').textContent).toBe('d-1'),
    );
    expect(listArtifacts).toHaveBeenCalledTimes(1);
    expect(subscribe).toHaveBeenCalledTimes(1);

    // Deactivating unsubscribes and ignores background bumps; reactivating catches up.
    rerender(<Harness version={2} interactive={false} />);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    rerender(<Harness version={5} interactive={false} />);
    await Promise.resolve();
    expect(listArtifacts).toHaveBeenCalledTimes(1);

    rerender(<Harness version={5} interactive={true} />);
    await waitFor(() =>
      expect(screen.getByTestId('ids').textContent).toBe('d-2'),
    );
    expect(listArtifacts).toHaveBeenCalledTimes(2);
  });

  it('coalesces rapid version bumps and subscribe bursts into a single refresh', async () => {
    vi.useFakeTimers();
    try {
      let triggerSubscribe: (() => void) | undefined;
      const listArtifacts = vi
        .fn()
        .mockResolvedValueOnce({
          artifacts: [
            toWebShellDeliverableArtifact(makeRawDeliverable({ id: 'd-init' })),
          ],
        })
        .mockResolvedValueOnce({
          artifacts: [
            toWebShellDeliverableArtifact(
              makeRawDeliverable({ id: 'd-burst' }),
            ),
          ],
        })
        .mockResolvedValueOnce({
          artifacts: [
            toWebShellDeliverableArtifact(makeRawDeliverable({ id: 'd-sub' })),
          ],
        });
      const artifactsProvider = {
        listArtifacts,
        subscribe: vi.fn((_sessionId: string, onChange: () => void) => {
          triggerSubscribe = onChange;
          return () => {
            triggerSubscribe = undefined;
          };
        }),
      };

      function Harness({ version }: { version: number }) {
        const state = useManagedDeliverables({
          sessionId: 'sess-1',
          clientId: 'client-1',
          artifactsProvider,
          version,
        });
        return (
          <span data-testid="ids">
            {state.artifacts.map((a) => a.id).join(',')}
          </span>
        );
      }

      const { rerender } = render(<Harness version={0} />);
      // Initial mount loads immediately without debounce delay.
      expect(listArtifacts).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByTestId('ids').textContent).toBe('d-init');

      // Rapid burst of 4 SSE version bumps coalesces into one refresh.
      rerender(<Harness version={1} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(40);
      });
      rerender(<Harness version={2} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(40);
      });
      rerender(<Harness version={3} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(40);
      });
      rerender(<Harness version={4} />);
      expect(listArtifacts).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(listArtifacts).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('ids').textContent).toBe('d-burst');

      // Rapid burst of subscribe notifications also coalesces into one refresh.
      await act(async () => {
        triggerSubscribe?.();
        await vi.advanceTimersByTimeAsync(40);
        triggerSubscribe?.();
        await vi.advanceTimersByTimeAsync(40);
        triggerSubscribe?.();
      });
      expect(listArtifacts).toHaveBeenCalledTimes(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(listArtifacts).toHaveBeenCalledTimes(3);
      expect(screen.getByTestId('ids').textContent).toBe('d-sub');
    } finally {
      vi.useRealTimers();
    }
  });
});
