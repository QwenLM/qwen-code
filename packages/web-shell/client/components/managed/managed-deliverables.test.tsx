// @vitest-environment jsdom
import {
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
  it('renders managed non-byte and oversized notices without download buttons', () => {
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
    await waitFor(() => expect(onDownload).toHaveBeenCalledWith(downloadable));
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
        get: vi.fn(),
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
      get: vi.fn(),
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
      get: vi.fn(),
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
      get: vi.fn(),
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
    expect(await blob.text()).toBe('file-bytes');
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://ma.example.com/v1/agents/sessions/sess-1/deliverables/deliv-1/content?revision=2',
      expect.objectContaining({ method: 'GET', redirect: 'error' }),
    );
  });
});
