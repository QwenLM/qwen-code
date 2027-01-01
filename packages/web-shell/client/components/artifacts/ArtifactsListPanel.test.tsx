// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  WebShellCustomizationProvider,
  type WebShellCustomization,
} from '../../customization';
import { ARTIFACT_ICON_URLS } from './ArtifactIcon';
import {
  ArtifactsListPanel,
  useArtifactsListFilter,
  type ArtifactsListFilterState,
} from './ArtifactsListPanel';
import type { WebShellSessionArtifact } from './session-artifact-contract';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
});

function artifact(
  overrides: Partial<WebShellSessionArtifact> & { id: string },
): WebShellSessionArtifact {
  return {
    kind: 'document',
    storage: 'workspace',
    source: 'tool',
    status: 'available',
    title: 'Quarterly report',
    workspacePath: 'reports/report.md',
    retention: 'restorable',
    clientRetained: false,
    createdAt: '2026-08-26T00:00:00.000Z',
    updatedAt: '2026-08-26T00:00:00.000Z',
    ...overrides,
  } as WebShellSessionArtifact;
}

function mount(
  props: Partial<Parameters<typeof ArtifactsListPanel>[0]> = {},
  customization: WebShellCustomization = {},
): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  renderPanel(props, customization);
  return container;
}

function renderPanel(
  props: Partial<Parameters<typeof ArtifactsListPanel>[0]>,
  customization: WebShellCustomization = {},
) {
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <WebShellCustomizationProvider value={customization}>
          <ArtifactsListPanel artifacts={[]} {...props} />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );
  });
}

function search(view: HTMLElement, query: string) {
  const input = view.querySelector('input[type=search]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, query);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('ArtifactsListPanel', () => {
  it('sorts stably without mutating props and shows only known metadata', () => {
    const artifacts = Object.freeze([
      artifact({
        id: 'unknown-1',
        workspacePath: 'unknown-1',
        updatedAt: 'invalid',
        contentStatus: 'unavailable',
      }),
      artifact({
        id: 'unknown-2',
        workspacePath: 'unknown-2',
        updatedAt: 'also-invalid',
        sizeBytes: -1,
      }),
      artifact({
        id: 'first',
        workspacePath: 'first',
        sizeBytes: 0,
        status: 'changed',
      }),
      artifact({ id: 'second', workspacePath: 'second', status: 'missing' }),
      artifact({
        id: 'new',
        workspacePath: 'new',
        updatedAt: '2026-08-25T23:30:00-02:00',
        sizeBytes: 2048,
        contentStatus: 'oversized',
      }),
      artifact({
        id: 'unreadable-flag',
        workspacePath: 'unreadable-flag',
        canReadContent: false,
      }),
    ]);
    const view = mount({ artifacts });
    const rows = Array.from(
      view.querySelectorAll<HTMLButtonElement>('li button'),
    );
    expect(rows.map((row) => row.title)).toEqual([
      'new',
      'first',
      'second',
      'unreadable-flag',
      'unknown-1',
      'unknown-2',
    ]);
    expect(rows[0].textContent).toContain('2.0 KB');
    expect(rows[0].textContent).toContain('Oversized');
    expect(rows[0].querySelector('time')?.dateTime).toBe(
      artifacts[4].updatedAt,
    );
    expect(rows[1].textContent).toContain('0 B');
    expect(rows[1].textContent).toContain('changed');
    expect(rows[2].textContent).toContain('missing');
    expect(rows[3].textContent).toContain('Unavailable');
    expect(rows[3].querySelector('time')).not.toBeNull();
    expect(rows[4].querySelector('time')).toBeNull();
    expect(rows[4].textContent).toContain('Unavailable');
    expect(rows[5].querySelector('time')).toBeNull();
    expect(rows[5].textContent).not.toContain('-1 B');
  });

  it('distinguishes links without stored content from unavailable content', () => {
    const link = artifact({
      id: 'external',
      kind: 'link',
      storage: 'external_url',
      workspacePath: undefined,
      url: 'https://example.com/report',
      contentStatus: 'none',
      canReadContent: false,
    });
    const view = mount({
      artifacts: [
        link,
        { ...link, id: 'published', storage: 'published' },
        { ...link, id: 'unreadable', contentStatus: 'unavailable' },
        { ...link, id: 'no-url', url: undefined },
      ],
    });
    const rows = view.querySelectorAll('li');
    expect(rows).toHaveLength(4);
    expect(rows[0].textContent).not.toContain('Unavailable');
    expect(rows[1].textContent).not.toContain('Unavailable');
    expect(rows[2].textContent).toContain('Unavailable');
    expect(rows[3].textContent).toContain('Unavailable');
  });

  it('uses live turn attributions over the top-level ID and never guesses from recency', () => {
    const old = artifact({
      id: 'old',
      workspacePath: 'old.md',
      turnId: 'new',
      turnAttributions: [
        {
          turnId: 'old',
          action: 'created',
          revision: 1,
          updatedAt: '2026-01-01',
        },
        {
          turnId: 'new',
          action: 'removed',
          revision: 2,
          updatedAt: '2026-02-01',
        },
      ],
    });
    const current = artifact({
      id: 'new',
      workspacePath: 'new.md',
      turnId: 'new',
    });
    const artifacts = [old, current];
    const view = mount({ artifacts });
    expect(view.querySelector('h3')).toBeNull();
    renderPanel({ artifacts, currentTurnId: 'new' });
    expect(
      view.querySelector('ul[aria-label="This turn"]')?.textContent,
    ).toContain('new.md');
    expect(
      view.querySelector('ul[aria-label="Earlier"]')?.textContent,
    ).toContain('old.md');
    renderPanel({ artifacts, currentTurnId: 'next' });
    expect(view.querySelector('h3')).toBeNull();
    renderPanel({ artifacts: [current], currentTurnId: 'new' });
    expect(view.querySelector('h3')).toBeNull();
    expect(view.textContent).toContain('new.md');
    renderPanel({
      artifacts: [...artifacts, artifact({ id: 'unknown', turnId: '  ' })],
      currentTurnId: 'new',
    });
    expect(view.querySelector('h3')).toBeNull();
    renderPanel({
      sessionId: 'session-1',
      artifacts: [
        current,
        old,
        artifact({
          id: 'foreign',
          workspacePath: 'foreign.md',
          sessionId: 'other',
          turnId: 'new',
        }),
      ],
      currentTurnId: 'new',
    });
    expect(view.querySelector('h3')).toBeNull();
  });

  it('combines host name, title and path search with role filters and resets on session change', () => {
    const ref = artifact({
      id: 'ref',
      title: 'Raw title',
      workspacePath: 'research/source.md',
      role: 'reference',
    });
    const props = {
      sessionId: 'one',
      artifacts: [artifact({ id: 'legacy' }), ref],
    };
    const host = {
      artifact: {
        resolveMeta: (item: WebShellSessionArtifact) =>
          item.id === 'ref'
            ? { title: 'Host name', badge: 'Custom' }
            : undefined,
      },
    };
    const view = mount(props, host);
    const [, deliverables, references] =
      view.querySelectorAll<HTMLButtonElement>('button[aria-pressed]');
    act(() => deliverables.click());
    expect(view.querySelectorAll('li')).toHaveLength(1);
    expect(view.textContent).toContain('report.md');
    for (const term of [' HOST ', 'raw title', 'Research/', 'SOURCE.MD']) {
      search(view, term);
      expect(view.querySelector('[role=status]')?.textContent).toBe(
        'No matching artifacts',
      );
      act(() => references.click());
      expect(view.querySelector('li')?.textContent).toContain('Custom');
      act(() => deliverables.click());
    }
    renderPanel(
      {
        ...props,
        artifacts: [artifact({ id: 'fresh', workspacePath: 'source.md' })],
      },
      host,
    );
    expect(view.querySelector('li')?.textContent).toContain('source.md');
    expect(view.querySelector('input')?.value).toBe('SOURCE.MD');
    renderPanel({ ...props, sessionId: 'two' }, host);
    expect(view.querySelector('input')?.value).toBe('');
    expect(view.querySelector('[aria-pressed=true]')?.textContent).toBe('All');
    expect(view.querySelectorAll('li')).toHaveLength(2);
  });

  it('defers filtering during IME composition and applies it on compositionend', () => {
    const view = mount({
      artifacts: [
        artifact({ id: 'report', workspacePath: 'reports/季度报告.md' }),
        artifact({ id: 'plan', workspacePath: 'plan.md' }),
      ],
    });
    const input = view.querySelector<HTMLInputElement>('input[type=search]')!;
    const setValue = (value: string, type: 'input' | 'compositionend') => {
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(input, value);
        input.dispatchEvent(
          type === 'compositionend'
            ? new CompositionEvent('compositionend', {
                bubbles: true,
                data: value,
              })
            : new Event('input', { bubbles: true }),
        );
      });
    };
    act(() => {
      input.dispatchEvent(
        new CompositionEvent('compositionstart', { bubbles: true }),
      );
    });
    setValue('jidu', 'input');
    expect(view.querySelectorAll('li')).toHaveLength(2);
    expect(view.querySelector('[role=status]')).toBeNull();
    setValue('季度', 'compositionend');
    expect(view.querySelectorAll('li')).toHaveLength(1);
    expect(view.textContent).toContain('季度报告.md');
  });

  it('lists one row per artifact by display name', () => {
    const view = mount({
      artifacts: [
        artifact({ id: 'a1', workspacePath: 'reports/report.md' }),
        artifact({
          id: 'a2',
          kind: 'link',
          storage: 'external_url',
          title: 'Table details',
          url: 'https://example.com/orders',
          workspacePath: undefined,
        }),
      ],
    });

    const list = view.querySelector('[data-testid="artifacts-list"]');
    expect(list?.querySelectorAll('li')).toHaveLength(2);
    expect(view.textContent).toContain('report.md');
    expect(view.textContent).toContain('Table details');
  });

  it('opens the clicked artifact', () => {
    const onOpenArtifact = vi.fn();
    const view = mount({
      artifacts: [artifact({ id: 'a1' })],
      onOpenArtifact,
    });

    const row = view.querySelector<HTMLButtonElement>(
      '[data-testid="artifacts-list"] button',
    );
    expect(row?.getAttribute('title')).toBe('report.md');
    act(() => row?.click());
    expect(onOpenArtifact).toHaveBeenCalledWith('a1');
  });

  it('describes the empty state', () => {
    const view = mount({ artifacts: [] });
    expect(
      view.querySelector('[data-testid="artifacts-list-empty"]')?.textContent,
    ).toContain('Artifacts generated in this session will appear here.');
  });

  it('shows a skeleton while loading', () => {
    const view = mount({ artifacts: [artifact({ id: 'a1' })], loading: true });
    expect(
      view.querySelector('[data-testid="artifacts-list-skeleton"]'),
    ).not.toBeNull();
    expect(view.querySelector('[data-testid="artifacts-list"]')).toBeNull();
  });

  it('shows the skeleton over the empty state while loading with no artifacts', () => {
    const view = mount({ artifacts: [], loading: true });
    expect(
      view.querySelector('[data-testid="artifacts-list-skeleton"]'),
    ).not.toBeNull();
    expect(
      view.querySelector('[data-testid="artifacts-list-empty"]'),
    ).toBeNull();
  });

  it('applies pure-data resolveMeta overrides and routes clicks through artifact.onClick', () => {
    const onOpenArtifact = vi.fn();
    const onClick = vi.fn((item) => item.id === 'a1');
    const view = mount(
      {
        sessionId: 'sess-1',
        artifacts: [
          artifact({ id: 'a1', title: 'raw-1' }),
          artifact({ id: 'a2', title: 'raw-2' }),
          artifact({ id: 'a3', title: 'raw-3' }),
        ],
        onOpenArtifact,
      },
      {
        artifact: {
          resolveMeta: (item) =>
            item.id === 'a1'
              ? { title: 'Resolved Issue', badge: 'Issue', subtitle: 'iss_1' }
              : item.id === 'a3'
                ? { title: 'Readonly Item', clickable: false }
                : undefined,
          onClick,
        },
      },
    );

    const buttons = Array.from(
      view.querySelectorAll<HTMLButtonElement>(
        '[data-testid="artifacts-list"] button',
      ),
    );
    expect(buttons).toHaveLength(3);
    expect(buttons[0]?.textContent).toContain('Resolved Issue');
    expect(buttons[0]?.textContent).toContain('Issue');
    expect(buttons[0]?.getAttribute('title')).toBe('Resolved Issue — iss_1');
    expect(buttons[2]?.disabled).toBe(true);

    act(() => buttons[0]?.click());
    expect(onClick).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'a1' }),
      expect.objectContaining({ sourceSessionId: 'sess-1' }),
    );
    expect(onOpenArtifact).not.toHaveBeenCalled();

    act(() => buttons[1]?.click());
    expect(onOpenArtifact).toHaveBeenCalledWith('a2');

    act(() => buttons[2]?.click());
    expect(onClick).toHaveBeenCalledTimes(2);
  });

  it('honors the host iconKey override and marks reference artifacts', () => {
    const view = mount(
      {
        artifacts: [
          artifact({ id: 'a1', title: 'Spec' }),
          artifact({ id: 'a2', title: 'Cited source', role: 'reference' }),
        ],
      },
      {
        artifact: {
          resolveMeta: (item) =>
            item.id === 'a1' ? { iconKey: 'pdf' } : undefined,
        },
      },
    );

    const rows = Array.from(
      view.querySelectorAll<HTMLButtonElement>(
        '[data-testid="artifacts-list"] button',
      ),
    );
    expect(rows[0]?.querySelector('img')?.getAttribute('src')).toBe(
      ARTIFACT_ICON_URLS.pdf,
    );
    // No host iconKey: the default extension icon stays, so daemon lists are
    // unchanged.
    expect(rows[1]?.querySelector('img')).toBeNull();
    expect(
      view.querySelector('[data-testid="artifact-list-badge"]')?.textContent,
    ).toBe('Reference');
  });

  it('keeps host-disabled rows out of hover and focus-visible highlight selectors', () => {
    const css = readFileSync(
      resolve(__dirname, 'ArtifactsListPanel.module.css'),
      'utf8',
    );
    expect(css).toContain('.file:hover:not(:disabled)');
    expect(css).toContain('.file:focus-visible:not(:disabled)');
    expect(css).not.toMatch(/\.file:hover\s*,/);
  });

  it('clears stored filters when sessionKey changes even with the same scopeKey', () => {
    let latest: {
      filterState: ArtifactsListFilterState;
      onFilterStateChange: (state: ArtifactsListFilterState) => void;
    } | null = null;
    function FilterHarness({
      scopeKey,
      sessionKey,
    }: {
      scopeKey: string;
      sessionKey: string;
    }) {
      const state = useArtifactsListFilter(scopeKey, sessionKey);
      latest = state;
      return null;
    }
    const renderHarness = (scopeKey: string, sessionKey: string) => {
      act(() => {
        root!.render(
          <FilterHarness scopeKey={scopeKey} sessionKey={sessionKey} />,
        );
      });
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    renderHarness('ws:artifacts:s1', 's1');
    act(() =>
      latest!.onFilterStateChange({ search: 'spec', role: 'reference' }),
    );
    expect(latest!.filterState).toEqual({
      search: 'spec',
      role: 'reference',
    });
    renderHarness('ws:artifacts:s1', 's1');
    expect(latest!.filterState).toEqual({
      search: 'spec',
      role: 'reference',
    });

    renderHarness('ws:artifacts:s1', 's2');
    expect(latest!.filterState).toEqual({ search: '', role: 'all' });
    renderHarness('ws:artifacts:s1', 's1');
    expect(latest!.filterState).toEqual({ search: '', role: 'all' });
  });

  it('renders localized group headings in Arabic without falling back to English', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="ar">
          <WebShellCustomizationProvider value={{}}>
            <ArtifactsListPanel
              sessionId="s1"
              currentTurnId="turn-2"
              artifacts={[
                artifact({
                  id: 'a1',
                  workspacePath: 'old.md',
                  turnId: 'turn-1',
                }),
                artifact({
                  id: 'a2',
                  workspacePath: 'new.md',
                  turnId: 'turn-2',
                }),
              ]}
            />
          </WebShellCustomizationProvider>
        </I18nProvider>,
      );
    });
    expect(
      Array.from(container.querySelectorAll('h3')).map((h) => h.textContent),
    ).toEqual(['هذه الجولة', 'سابقًا']);
  });
});
