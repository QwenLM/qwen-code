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
import type { Message } from '../../adapters/types';
import { WebShellCustomizationProvider } from '../../customization';
import { I18nProvider } from '../../i18n';
import {
  WEB_SHELL_CAPABILITIES,
  getDeliverableDetailFields,
  isHttpArtifactUrl,
  type WebShellArtifactsProvider,
  type WebShellSessionArtifact,
} from './session-artifact-contract';
import { ARTIFACT_ICON_URLS } from './ArtifactIcon';
import { getArtifactsByTurn } from './turnOutputSelectors';
import { TurnOutputs } from './TurnOutputs';
import { useSessionArtifacts } from '../../hooks/useSessionArtifacts';
import {
  applyTurnCollapse,
  attachTurnOutputs,
  type DisplayItem,
} from '../MessageList';

const sdkMock = vi.hoisted(() => ({
  actions: {
    loadArtifacts: vi.fn(),
  },
  connection: {
    status: 'connected',
    sessionId: 'sess-1',
    workspaceCwd: '/workspace',
    capabilities: { features: ['session_artifacts'] },
    catchingUp: false,
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => sdkMock.actions,
  useConnection: () => sdkMock.connection,
  useDaemonSessionOwnerGuard: () => ({
    capture: () => ({ isCurrent: () => true }),
  }),
  useWorkspaceEventSignals: () => ({ artifactsVersion: 0 }),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function makeArtifact(
  overrides: Partial<WebShellSessionArtifact> = {},
): WebShellSessionArtifact {
  return {
    id: 'art-1',
    kind: 'file',
    storage: 'workspace',
    source: 'tool',
    status: 'available',
    title: 'summary.md',
    workspacePath: 'out/summary.md',
    retention: 'session',
    clientRetained: false,
    createdAt: '2026-12-11T00:00:00.000Z',
    updatedAt: '2026-12-11T00:00:00.000Z',
    ...overrides,
  };
}

describe('authoritative turnId & turnAttributions mapping', () => {
  it('attributes multi-turn edits to every non-removed turn via turnAttributions[]', () => {
    const messages: Message[] = [
      { id: 'ui-u1', role: 'user', content: 'Turn 1', promptId: 'prompt-1' },
      {
        id: 'ui-a1',
        role: 'assistant',
        content: 'Created',
        promptId: 'prompt-1',
      },
      { id: 'ui-u2', role: 'user', content: 'Turn 2', promptId: 'prompt-2' },
      {
        id: 'ui-a2',
        role: 'assistant',
        content: 'Edited',
        promptId: 'prompt-2',
      },
      { id: 'ui-u3', role: 'user', content: 'Turn 3', promptId: 'prompt-3' },
    ];
    const artifact = makeArtifact({
      turnId: 'prompt-2',
      revision: 2,
      toolCallId: 'call-turn-2',
      turnAttributions: [
        {
          turnId: 'prompt-1',
          action: 'created',
          revision: 1,
          updatedAt: '2026-12-11T00:00:01.000Z',
          source: 'tool',
          toolCallId: 'call-turn-1',
        },
        {
          turnId: 'prompt-2',
          action: 'updated',
          revision: 2,
          updatedAt: '2026-12-11T00:00:02.000Z',
          source: 'tool',
          toolCallId: 'call-turn-2',
        },
        {
          turnId: 'prompt-3',
          action: 'removed',
          revision: 3,
          updatedAt: '2026-12-11T00:00:03.000Z',
          source: 'client',
        },
      ],
    });

    const byTurn = getArtifactsByTurn(messages, [artifact]);
    expect(byTurn.get('ui-u1')?.map((a) => a.id)).toEqual(['art-1']);
    expect(byTurn.get('ui-u2')?.map((a) => a.id)).toEqual(['art-1']);
    expect(byTurn.get('ui-u3')).toBeUndefined();
  });

  it('attributes hook/API artifacts without toolCallId onto tool-only turns via turnId', () => {
    const messages: Message[] = [
      {
        id: 'ui-u1',
        role: 'user',
        content: 'Run hook',
        promptId: 'prompt-hook',
      },
      {
        id: 'ui-t1',
        role: 'tool_group',
        promptId: 'prompt-hook',
        tools: [
          { callId: 'call-1', toolName: 'run_shell', status: 'completed' },
        ],
      },
    ];
    const hookArtifact = makeArtifact({
      id: 'hook-art',
      source: 'hook',
      storage: 'managed',
      managedId: 'issue:42',
      workspacePath: undefined,
      turnId: 'prompt-hook',
      toolCallId: undefined,
    });

    const byTurn = getArtifactsByTurn(messages, [hookArtifact]);
    expect(byTurn.get('ui-u1')?.map((a) => a.id)).toEqual(['hook-art']);
  });

  it('keeps turn_outputs visible on tool-only / empty-prose turns even when collapsed', () => {
    const messages: Message[] = [
      {
        id: 'ui-u1',
        role: 'user',
        content: 'Generate report',
        promptId: 'p-1',
      },
      {
        id: 'ui-t1',
        role: 'tool_group',
        promptId: 'p-1',
        tools: [{ callId: 'c-1', toolName: 'run_shell', status: 'completed' }],
      },
    ];
    const artifact = makeArtifact({
      id: 'tool-only-art',
      turnId: 'p-1',
      toolCallId: undefined,
    });
    const byTurn = getArtifactsByTurn(messages, [artifact]);
    const items: DisplayItem[] = messages.map((message) => ({
      type: 'message',
      key: message.id,
      message,
    }));

    const withOutputs = attachTurnOutputs(items, false, undefined, byTurn);
    expect(withOutputs.some((item) => item.type === 'turn_outputs')).toBe(true);

    const collapsed = applyTurnCollapse(withOutputs, {
      overrides: new Map(),
      isResponding: false,
    });
    const outputsItem = collapsed.find((item) => item.type === 'turn_outputs');
    expect(outputsItem).toBeDefined();
    if (outputsItem?.type === 'turn_outputs') {
      expect(outputsItem.artifacts.map((a) => a.id)).toEqual(['tool-only-art']);
    }
  });

  it('preserves legacy toolCallId inference when turnId and turnAttributions are absent', () => {
    const messages: Message[] = [
      { id: 'ui-u1', role: 'user', content: 'Legacy turn' },
      {
        id: 'ui-t1',
        role: 'tool_group',
        tools: [
          {
            callId: 'legacy-call',
            toolName: 'write_file',
            status: 'completed',
          },
        ],
      },
    ];
    const legacy = makeArtifact({
      id: 'legacy-art',
      toolCallId: 'legacy-call',
    });

    const byTurn = getArtifactsByTurn(messages, [legacy]);
    expect(byTurn.get('ui-u1')?.map((a) => a.id)).toEqual(['legacy-art']);
  });
});

describe('TurnOutputs pure-data host hooks & non-byte degradation', () => {
  it('applies resolveMeta overrides and intercepts clicks when onClick returns true', () => {
    const onOpenRequest = vi.fn();
    const onClick = vi.fn().mockReturnValue(true);
    const artifact = makeArtifact({
      id: 'managed-1',
      storage: 'managed',
      managedId: 'doc:99',
      workspacePath: undefined,
      canReadContent: false,
      contentStatus: 'none',
    });

    render(
      <I18nProvider language="en">
        <WebShellCustomizationProvider
          value={{
            artifact: {
              resolveMeta: () => ({
                title: 'Custom Doc Title',
                badge: 'Doc',
                subtitle: 'Synced',
              }),
              onClick,
            },
          }}
        >
          <TurnOutputs
            turnId="ui-u1"
            changes={[]}
            artifacts={[artifact]}
            scheduledTasks={[]}
            onOpenRequest={onOpenRequest}
            onReviewChanges={vi.fn()}
            onOpenScheduledTask={vi.fn()}
          />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );

    expect(screen.getByText('Custom Doc Title')).toBeTruthy();
    expect(screen.getByText(/Doc · Synced/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /download/i })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /open/i }));
    expect(onClick).toHaveBeenCalledWith(artifact, {
      turnId: 'ui-u1',
      sourceSessionId: undefined,
    });
    expect(onOpenRequest).not.toHaveBeenCalled();
  });

  it('falls back to built-in open when onClick returns false and hides open when clickable is false', () => {
    const onOpenRequest = vi.fn();
    const clickableArtifact = makeArtifact({ id: 'art-open' });
    const nonClickableArtifact = makeArtifact({
      id: 'art-static',
      title: 'Static Card',
      contentStatus: 'oversized',
      canReadContent: false,
    });

    render(
      <I18nProvider language="en">
        <WebShellCustomizationProvider
          value={{
            artifact: {
              resolveMeta: (item) =>
                item.id === 'art-static' ? { clickable: false } : undefined,
              onClick: () => false,
            },
          }}
        >
          <TurnOutputs
            turnId="ui-u1"
            changes={[]}
            artifacts={[clickableArtifact, nonClickableArtifact]}
            scheduledTasks={[]}
            onOpenRequest={onOpenRequest}
            onDownloadArtifact={vi.fn()}
            onReviewChanges={vi.fn()}
            onOpenScheduledTask={vi.fn()}
          />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );

    expect(screen.getByText(/oversized/i)).toBeTruthy();
    const openButtons = screen.getAllByRole('button', {
      name: /preview|open/i,
    });
    expect(openButtons).toHaveLength(1);
    fireEvent.click(openButtons[0]!);
    expect(onOpenRequest).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'artifact', artifactId: 'art-open' }),
    );
  });

  it('exports discoverable session_artifacts capability flag', () => {
    expect(WEB_SHELL_CAPABILITIES.supportsSessionArtifacts).toBe(true);
    expect(WEB_SHELL_CAPABILITIES.features).toContain('session_artifacts');
  });

  it('extracts deliverable detail fields only for populated turnId, revision, and degraded contentStatus', () => {
    expect(getDeliverableDetailFields(makeArtifact())).toEqual([]);
    expect(
      getDeliverableDetailFields(
        makeArtifact({
          turnId: 'turn-3',
          revision: 4,
          contentStatus: 'available',
        }),
      ),
    ).toEqual([
      { key: 'turn', label: 'Turn', value: 'turn-3' },
      { key: 'revision', label: 'Revision', value: 'v4' },
    ]);
    expect(
      getDeliverableDetailFields(
        makeArtifact({
          turnId: '',
          contentStatus: 'oversized',
        }),
      ),
    ).toEqual([{ key: 'content', label: 'Content', value: 'Oversized' }]);
    expect(
      getDeliverableDetailFields(
        makeArtifact({
          contentStatus: 'unavailable',
        }),
      ),
    ).toEqual([{ key: 'content', label: 'Content', value: 'Unavailable' }]);

    const zhTranslator = (key: string) =>
      ({
        'artifact.field.turn': '轮次',
        'artifact.field.revision': '版本',
        'artifact.field.content': '内容',
        'turnOutputs.artifactOversized': '文件过大',
        'turnOutputs.artifactContentUnavailable': '内容不可用',
      })[key] ?? key;

    expect(
      getDeliverableDetailFields(
        makeArtifact({
          turnId: 'turn-5',
          revision: 2,
          contentStatus: 'oversized',
        }),
        zhTranslator,
      ),
    ).toEqual([
      { key: 'turn', label: '轮次', value: 'turn-5' },
      { key: 'revision', label: '版本', value: 'v2' },
      { key: 'content', label: '内容', value: '文件过大' },
    ]);
    expect(
      getDeliverableDetailFields(
        makeArtifact({
          contentStatus: 'unavailable',
        }),
        zhTranslator,
      ),
    ).toEqual([{ key: 'content', label: '内容', value: '内容不可用' }]);
  });

  it('accepts only http and https artifact URLs', () => {
    expect(isHttpArtifactUrl('https://example.com/report.pdf')).toBe(true);
    expect(isHttpArtifactUrl('http://example.com/report.pdf')).toBe(true);
    expect(isHttpArtifactUrl('mailto:host@example.com')).toBe(false);
    expect(isHttpArtifactUrl('javascript:alert(1)')).toBe(false);
    expect(isHttpArtifactUrl('data:text/html,<script>alert(1)</script>')).toBe(
      false,
    );
    expect(isHttpArtifactUrl('file:///etc/passwd')).toBe(false);
    expect(isHttpArtifactUrl('   ')).toBe(false);
    expect(isHttpArtifactUrl(undefined)).toBe(false);
    expect(isHttpArtifactUrl('not a url')).toBe(false);
  });

  it('applies resolveMeta iconKey override and renders role=reference indicator', () => {
    const refArtifact = makeArtifact({
      id: 'ref-1',
      title: 'Context Spec',
      role: 'reference',
    });

    const { container } = render(
      <I18nProvider language="en">
        <WebShellCustomizationProvider
          value={{
            artifact: {
              resolveMeta: () => ({ iconKey: 'pdf' }),
            },
          }}
        >
          <TurnOutputs
            turnId="ui-u1"
            changes={[]}
            artifacts={[refArtifact]}
            scheduledTasks={[]}
            onReviewChanges={vi.fn()}
            onOpenScheduledTask={vi.fn()}
          />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );

    expect(screen.getByText(/Reference/)).toBeTruthy();
    // No opener and no blockedReason: omit the dead Open button and actions container.
    expect(screen.queryByRole('button', { name: /preview|open/i })).toBeNull();
    const img = container.querySelector('img');
    expect(img).toBeTruthy();
    expect(img?.getAttribute('src')).toBe(ARTIFACT_ICON_URLS.pdf);
  });

  it('localizes reference and contentStatus metadata labels in zh-CN and omits empty action containers', async () => {
    const oversizedRef = makeArtifact({
      id: 'ref-zh-1',
      title: '超限参考文档',
      storage: 'managed',
      workspacePath: undefined,
      role: 'reference',
      canReadContent: false,
      contentStatus: 'oversized',
    });
    const unavailableRef = makeArtifact({
      id: 'ref-zh-2',
      title: '不可用实体',
      storage: 'managed',
      workspacePath: undefined,
      role: 'reference',
      canReadContent: false,
      contentStatus: 'unavailable',
    });

    const { container } = render(
      <I18nProvider language="zh-CN">
        <WebShellCustomizationProvider
          value={{
            artifact: {
              resolveMeta: () => ({ clickable: false }),
            },
          }}
        >
          <TurnOutputs
            turnId="ui-u1"
            changes={[]}
            artifacts={[oversizedRef, unavailableRef]}
            scheduledTasks={[]}
            onOpenRequest={vi.fn()}
            onReviewChanges={vi.fn()}
            onOpenScheduledTask={vi.fn()}
          />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );

    expect(await screen.findByText(/参考 · 文件过大/)).toBeTruthy();
    expect(screen.getByText(/参考 · 内容不可用/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /打开|预览/ })).toBeNull();
    expect(
      container.querySelector('[class*="artifactSummaryNoActions"]'),
    ).toBeTruthy();
  });
});

describe('useSessionArtifacts with injected artifactsProvider', () => {
  it('loads and refreshes from injected artifactsProvider without calling daemon actions.loadArtifacts', async () => {
    let triggerChange: (() => void) | undefined;
    let callCount = 0;
    const provider: WebShellArtifactsProvider = {
      listArtifacts: vi.fn(async () => {
        callCount += 1;
        return {
          artifacts: [
            makeArtifact({
              id: `custom-${callCount}`,
              title: `Custom ${callCount}`,
            }),
          ],
        };
      }),
      subscribe: vi.fn((_sessionId, onChange) => {
        triggerChange = onChange;
        return () => {
          triggerChange = undefined;
        };
      }),
    };

    function Harness() {
      const state = useSessionArtifacts();
      return (
        <div data-testid="ids">
          {state.artifacts.map((a) => a.id).join(',')}
        </div>
      );
    }

    render(
      <WebShellCustomizationProvider value={{ artifactsProvider: provider }}>
        <Harness />
      </WebShellCustomizationProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId('ids').textContent).toBe('custom-1'),
    );
    expect(sdkMock.actions.loadArtifacts).not.toHaveBeenCalled();

    act(() => {
      triggerChange?.();
    });
    await waitFor(() =>
      expect(screen.getByTestId('ids').textContent).toBe('custom-2'),
    );
  });
});
